import { setTimeout as sleep } from "node:timers/promises";
import { type Database, saveSpend, sumSpend, type Team, testTeams } from "@tomato/db";
import { toRupees } from "@tomato/shared/money";
import { startOfDay, startOfMonth } from "@tomato/shared/period";
import { type Spend, spendQueue } from "@tomato/shared/spend-queue";
import { ApiError } from "./errors.ts";
import { connectToRedis } from "./redis.ts";

// Looking at a budget and taking from it must be one step. Otherwise fifty requests that arrive
// together all see the last rupee, and all get through. So one script in Redis does both: it lets a
// request in while any money is left, and sets aside what the request may cost. When the request
// ends, what it really cost takes the place of that.
//
// Redis holds the total of each budget. Postgres has every single cost, so a total that is missing
// is added up again from there.

/** Milliseconds in which the calls of a key are counted. */
const minute = 60_000;

/** Seconds. Longer than any month, so that a total is there for as long as it counts. */
const keepTotals = 35 * 24 * 60 * 60;

// The first key holds the calls of the last minute. Then come two for each budget: what was spent,
// and what is set aside for requests that are still running.
const admitScript = `
  local request = cjson.decode(ARGV[1])
  local time = redis.call("TIME")
  local now = time[1] * 1000 + math.floor(time[2] / 1000)

  -- Every check comes before the first change, so a refused request takes nothing from any limit.
  for i, budget in ipairs(request.budgets) do
    local spentKey, heldKey = KEYS[2 * i], KEYS[2 * i + 1]
    if budget.total and redis.call("EXISTS", spentKey) == 0 then
      redis.call("HSET", spentKey, "microInr", budget.total.microInr, "tokens", budget.total.tokens)
      redis.call("EXPIRE", spentKey, ${keepTotals})
    end
    local total = redis.call("HMGET", spentKey, "microInr", "tokens")
    if not total[1] then return { "unknown" } end
    local spent = { microInr = tonumber(total[1]), tokens = tonumber(total[2]) }
    local held = { microInr = 0, tokens = 0 }
    for _, hold in ipairs(redis.call("HVALS", heldKey)) do
      local microInr, tokens = string.match(hold, "(%d+) (%d+)")
      held.microInr = held.microInr + microInr
      held.tokens = held.tokens + tokens
    end
    for unit, limit in pairs(budget.limits) do
      if spent[unit] >= limit then return { "used up", i, unit } end
      if spent[unit] + held[unit] >= limit then return { "set aside", i, unit } end
    end
  end

  if request.rpm then
    redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now - ${minute})
    local calls = redis.call("ZCARD", KEYS[1])
    if calls >= request.rpm then
      -- There is room for one more when this call is too old to count.
      local place = calls - request.rpm
      local call = redis.call("ZRANGE", KEYS[1], place, place, "WITHSCORES")
      return { "too fast", call[2] + ${minute} - now }
    end
    redis.call("ZADD", KEYS[1], now, request.id)
    redis.call("PEXPIRE", KEYS[1], ${minute})
  end

  for i, budget in ipairs(request.budgets) do
    redis.call("HSETEX", KEYS[2 * i + 1], "PX", request.holdFor, "FIELDS", 1, request.id, budget.hold)
  end
  return { "in" }`;

// The first key is the queue for the ledger. The others are as above.
const settleScript = `
  local request = cjson.decode(ARGV[1])
  for i = 2, #KEYS, 2 do
    redis.call("HDEL", KEYS[i + 1], request.id)
    -- A total that is missing must stay missing. It would otherwise begin with this cost alone.
    if redis.call("EXISTS", KEYS[i]) == 1 then
      redis.call("HINCRBY", KEYS[i], "microInr", request.microInr)
      redis.call("HINCRBY", KEYS[i], "tokens", request.tokens)
    end
  end
  for i = 2, #ARGV do redis.call("XADD", KEYS[1], "*", "spend", ARGV[i]) end`;

type Amount = { microInr: number; tokens: number };

type Budget = {
  /** A team, or all test teams together. */
  owner: string;
  /** When it last started again. */
  since: Date;
  /** Without a number there is no limit. */
  limits: Partial<Amount>;
  /** What to set aside for this request. */
  hold: Amount;
};

type Verdict =
  | ["in" | "unknown"]
  | ["too fast", wait: number]
  | ["used up" | "set aside", place: number, unit: keyof Amount];

/** What one attempt of a request cost. */
export type Cost = Omit<Spend, "requestId" | "teamId" | "startedAt">;

type Options = {
  url: string;
  db: Database;
  /** What all test teams together may spend in a day. */
  dailyCapMicroInr: number;
  /** Other names for each test, so that they don't share limits. */
  name?: string;
  queue?: string;
  /** Milliseconds until money is given back that was set aside for a request we lost. */
  holdFor?: number;
};

export type Limits = ReturnType<typeof openLimits>;

/** Without Redis, only a limit of zero is still enforced. */
export function openLimits({
  url,
  db,
  dailyCapMicroInr,
  name = "limits",
  queue = spendQueue,
  holdFor = 600_000,
}: Options) {
  const { redis, ready } = connectToRedis(url, "The limits");
  /** Budgets that Redis has wrong, because it was away when a request ended. */
  const outdated = new Set<string>();

  const spentKey = ({ owner, since }: Budget) => `${name}:spent:${owner}:${since.toISOString()}`;
  const heldKey = ({ owner, since }: Budget) => `${name}:held:${owner}:${since.toISOString()}`;

  /** Asks Redis whether the request may go on. */
  async function check(id: string, { keyId, requestsPerMinute }: Team, budgets: Budget[]) {
    // The total is added up again. What is set aside for that request would block money for minutes.
    const old = budgets.filter((budget) => outdated.has(spentKey(budget)));
    if (old.length > 0) await redis.del(old.flatMap((one) => [spentKey(one), heldKey(one)]));
    for (const budget of old) outdated.delete(spentKey(budget));

    const keys = [`${name}:calls:${keyId}`];
    for (const budget of budgets) keys.push(spentKey(budget), heldKey(budget));
    const ask = (totals: Amount[] = []) => {
      const asked = budgets.map(({ limits, hold }, i) => ({
        ...{ limits, hold: `${hold.microInr} ${hold.tokens}`, total: totals[i] },
      }));
      const request = { id, rpm: requestsPerMinute ?? undefined, holdFor, budgets: asked };
      return redis.eval(admitScript, { keys, arguments: [JSON.stringify(request)] });
    };
    const [verdict, ...details] = (await ask()) as Verdict;
    if (verdict !== "unknown") return [verdict, ...details] as Verdict;
    const totals = budgets.map(({ owner, since }) => sumSpend(db, owner, since));
    return (await ask(await Promise.all(totals))) as Verdict;
  }

  /** Replaces what was set aside with what the request cost. */
  async function settle(id: string, budgets: Budget[], spend: Spend[]) {
    const microInr = spend.reduce((sum, { costMicroInr }) => sum + costMicroInr, 0);
    const tokens = spend.reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0);
    const keys = [queue];
    for (const budget of budgets) keys.push(spentKey(budget), heldKey(budget));
    const rows = spend.map((row) => JSON.stringify(row));
    try {
      const request = JSON.stringify({ id, microInr, tokens });
      await redis.eval(settleScript, { keys, arguments: [request, ...rows] });
    } catch {
      for (const budget of budgets) outdated.add(spentKey(budget));
      // Nobody waits for this. If Redis did get the script, the ledger takes each row only once.
      saveSpend(db, spend).catch(() => console.error(`Couldn't save this spend: [${rows}]`));
    }
  }

  return {
    /** Once Redis was reached. Only tests need to wait for it. */
    ready,

    /**
     * Lets a request in, or refuses it with a 429. Returns what to call when the request is over,
     * with the cost of each attempt. Until then, `hold` is set aside: `own` from the team's budget,
     * and `shared` from the cap that all test teams share.
     */
    async admit(id: string, team: Team, hold: { own: Amount; shared: Amount }) {
      const startedAt = new Date();
      const budgets: Budget[] = [
        {
          owner: team.id,
          since: startOfMonth(startedAt),
          limits: {
            microInr: team.budgetMicroInr ?? undefined,
            tokens: team.budgetTokens ?? undefined,
          },
          hold: hold.own,
        },
      ];
      if (team.isTest) {
        const limits = { microInr: dailyCapMicroInr };
        budgets.push({ owner: testTeams, since: startOfDay(startedAt), limits, hold: hold.shared });
      }

      const limited = budgets.filter(
        ({ limits }) => limits.microInr !== undefined || limits.tokens !== undefined,
      );
      const verdict =
        checkForZero(team, limited) ??
        (await check(id, team, limited).catch((error): Verdict => {
          console.error("Let a request in without checking its limits:", error.message);
          return ["in"];
        }));
      if (verdict[0] !== "in") throw refusalFor(verdict, team, limited);
      return (costs: Cost[]) => {
        const spend = costs.map((cost) => ({ requestId: id, teamId: team.id, startedAt, ...cost }));
        return settle(id, budgets, spend);
      };
    },

    /** Waits for costs that are on their way, but not for a Redis that is away. */
    async close() {
      await Promise.race([redis.close(), sleep(1000, null, { ref: false })]);
      redis.destroy();
    },
  };
}

/** Nobody has to count for a limit of zero, so it holds without Redis too. */
function checkForZero({ requestsPerMinute }: Team, budgets: Budget[]): Verdict | undefined {
  if (requestsPerMinute === 0) return ["too fast", 0];
  for (const [i, { limits }] of budgets.entries()) {
    if (limits.microInr === 0) return ["used up", i + 1, "microInr"];
    if (limits.tokens === 0) return ["used up", i + 1, "tokens"];
  }
  return undefined;
}

/** Says which limit it was, and what to do about it. */
function refusalFor(verdict: Verdict, { requestsPerMinute }: Team, budgets: Budget[]) {
  if (verdict[0] === "too fast") {
    const limit = `This key may send ${count(requestsPerMinute ?? 0, "request")} per minute.`;
    const retryAfter = Math.ceil(verdict[1] / 1000) || undefined;
    const message = retryAfter ? `${limit} Try again in ${count(retryAfter, "second")}.` : limit;
    return new ApiError(429, message, { code: "rate_limit_exceeded", retryAfter });
  }
  const [problem, place = 1, unit = "microInr"] = verdict;
  const { owner, limits } = budgets[place - 1] as Budget;
  const limit = limits[unit] ?? 0;
  const size = unit === "tokens" ? count(limit, "token") : `₹${show(toRupees(limit))}`;
  const shared = owner === testTeams;
  const budget = shared
    ? `the daily budget of ${size} that all test teams share`
    : `your team's monthly budget of ${size}`;
  const message =
    problem === "used up"
      ? `Nothing is left of ${budget}. It starts again ${shared ? "" : "on the 1st, "}at midnight in India.`
      : `The rest of ${budget} is set aside for requests that are still running. Try again when one has ended, or send max_completion_tokens, so that less is set aside.`;
  return new ApiError(429, message, { code: shared ? "daily_cap_reached" : "insufficient_quota" });
}

const show = (number: number) => number.toLocaleString("en-IN", { maximumFractionDigits: 6 });
const count = (number: number, what: string) => `${show(number)} ${what}${number === 1 ? "" : "s"}`;
