import { createClient } from "@redis/client";

// A provider's breaker opens when it keeps failing. Then nobody is sent there, and an outage costs
// no request any time. After a while it is half-open: one request goes there as a test, and the
// breaker closes or opens again.
//
// All gateways share the breakers through Redis. A breaker that isn't closed is a key there. It
// holds the time of the next test, so a breaker is half-open once that time has passed.

const failuresToOpen = 5;
/** A breaker that nobody has asked for ten minutes is forgotten, which closes it. */
const forgetAfter = 600;

const readClock = `
  local time = redis.call("TIME")
  local now = time[1] * 1000 + math.floor(time[2] / 1000)`;

// The keys come in pairs, one pair for each provider: everyone's breaker, and the team's own.
const findFirst = `${readClock}
  for i = 1, #KEYS, 2 do
    local halfOpen, wait = false, false
    for k = i, i + 1 do
      local nextTest = tonumber(redis.call("GET", KEYS[k]) or nil)
      if nextTest then halfOpen = true end
      if nextTest and nextTest > now then wait = true end
    end
    if not wait then
      -- Everyone else waits for the outcome. If we never hear of it, there is another test later.
      for k = i, i + 1 do redis.call("SET", KEYS[k], now + ARGV[1], "XX", "KEEPTTL") end
      return { (i - 1) / 2, halfOpen and 1 or 0 }
    end
  end
  return { #KEYS / 2, 0 }`;

const countCall = `${readClock}
  local calls = redis.call("HINCRBY", KEYS[1], "calls", 1)
  local failures = redis.call("HINCRBY", KEYS[1], "failures", ARGV[1])
  redis.call("EXPIRE", KEYS[1], ARGV[3], "NX")
  if ARGV[1] == "0" then return end
  local tooMany = failures >= ${failuresToOpen} and failures * 2 >= calls
  if tooMany or redis.call("EXISTS", KEYS[2]) == 1 then
    redis.call("SET", KEYS[2], now + ARGV[2], "EX", ${forgetAfter})
    redis.call("DEL", KEYS[1])
  end`;

type Outcome = {
  ok: boolean;
  /** The caller asked for this failure, so it counts for their team alone. */
  chaos?: boolean;
  /** The breaker wasn't closed when we called. */
  halfOpen?: boolean;
};

type Options = {
  url: string;
  /** Another name for each test, so that they don't share breakers. */
  name?: string;
  /** Milliseconds until an open breaker allows a test. */
  coolDown?: number;
  /** Seconds in which failures are added up. */
  window?: number;
};

export type Breakers = ReturnType<typeof openBreakers>;

/** Without Redis, every breaker counts as closed. */
export function openBreakers({ url, name = "breaker", coolDown = 15_000, window = 30 }: Options) {
  const redis = createClient({
    url,
    // No request waits for a Redis that is away, and hardly for one that is stuck.
    disableOfflineQueue: true,
    commandOptions: { timeout: 250, rejectInFlight: true },
  });
  redis.on("error", (error) => console.error("The breakers can't reach Redis:", error.message));
  const ready = redis.connect().then(
    () => {},
    () => {},
  );

  const breaker = (scope: string, provider: string) => `${name}:${scope}:${provider}`;

  return {
    /** Once Redis was reached. Only tests need to wait for it. */
    ready,

    /** Finds the first provider whose breaker lets us through. `place` is past the end if none does. */
    async choose(teamId: string, providers: string[]) {
      const keys = providers.flatMap((one) => [breaker("all", one), breaker(teamId, one)]);
      try {
        const found = await redis.eval(findFirst, { keys, arguments: [String(coolDown)] });
        const [place = 0, halfOpen] = found as number[];
        return { place, halfOpen: halfOpen === 1 };
      } catch {
        return { place: 0, halfOpen: false };
      }
    },

    /** Notes how a call went. Nobody waits for this. */
    report(teamId: string, provider: string, { ok, chaos = false, halfOpen = false }: Outcome) {
      const [everyones, own] = [breaker("all", provider), breaker(teamId, provider)];
      const counted = chaos ? own : everyones;
      const failures = ok ? "0" : "1";
      const jobs: Promise<unknown>[] = [
        redis.eval(countCall, {
          keys: [`${counted}:calls`, counted],
          arguments: [failures, String(coolDown), String(window)],
        }),
      ];
      // Only a call made as a test. An older one may still succeed just after the breaker opened.
      if (ok && halfOpen) jobs.push(redis.del([everyones, own]));
      Promise.all(jobs).catch(() => {});
    },

    close() {
      redis.destroy();
    },
  };
}
