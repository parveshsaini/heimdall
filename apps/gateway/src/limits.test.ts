import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createTeam, findTeam, saveSpend, sumSpend, type Team } from "@tomato/db";
import { createTestDatabase } from "@tomato/db/testing";
import { startOfMonth } from "@tomato/shared/period";
import { spend } from "@tomato/shared/spend-queue";
import { createRedisProxy, createTestQueue, testRedisUrl } from "@tomato/shared/testing";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { ApiError } from "./errors.ts";
import { type Limits, openLimits } from "./limits.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let redis: Awaited<ReturnType<typeof createTestQueue>>;
const cleanUps: (() => unknown)[] = [];

beforeAll(async () => {
  [database, redis] = await Promise.all([createTestDatabase(), createTestQueue()]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  for (const cleanUp of cleanUps.reverse()) await cleanUp();
  await Promise.all([database.drop(), redis.drop()]);
});

type Options = Partial<Parameters<typeof openLimits>[0]>;

const newName = () => `${redis.address.name}:${randomUUID()}`;

function open({ name = newName(), ...options }: Options = {}) {
  const limits = openLimits({
    ...{ url: testRedisUrl, db: database.db, name, dailyCapMicroInr: 1_000_000_000 },
    ...{ queue: `${name}:spend`, ...options },
  });
  // One test has closed its own already.
  cleanUps.push(() => limits.close().catch(() => {}));
  return limits;
}

/** One gateway's limits. Two with the same name are two gateways that share a Redis. */
async function gateway(options: Options = {}) {
  const limits = open(options);
  await limits.ready;
  return limits;
}

async function newTeam(settings: Parameters<typeof createTeam>[1] = {}) {
  return (await findTeam(database.db, await createTeam(database.db, settings))) as Team;
}

const amount = (microInr: number, tokens = 0) => ({ microInr, tokens });

/** Lets a request in, and returns how to settle it. */
function admit(limits: Limits, team: Team, own = amount(100), shared = own) {
  return limits.admit(randomUUID(), team, { own, shared });
}

/** The refusal of a request. */
async function refusal(limits: Limits, team: Team, own = amount(100), shared = own) {
  const outcome = await admit(limits, team, own, shared).catch((error) => error);
  expect(outcome).toBeInstanceOf(ApiError);
  expect(outcome.status).toBe(429);
  return outcome as ApiError;
}

/** How many of fifty requests at once are let in, half of them on each gateway. */
async function countOfFifty(gateways: Limits[], team: Team, own = amount(100)) {
  const outcomes = await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      admit(gateways[i % gateways.length] as Limits, team, own).catch(() => "refused"),
    ),
  );
  return outcomes.filter((outcome) => outcome !== "refused").length;
}

const cost = (costMicroInr: number, tokens = 0, attempt = 1) => ({
  ...{ attempt, provider: "openai", model: "gpt-6-luna", inputTokens: tokens, cachedTokens: 0 },
  ...{ cacheWriteTokens: 0, outputTokens: 0, estimated: false, usdToInr: 93, costMicroInr },
});

/** A request from its beginning to its end. */
async function spendNow(limits: Limits, team: Team, microInr: number, tokens = 0) {
  const settle = await admit(limits, team, amount(0));
  await settle([cost(microInr, tokens)]);
}

/** What a gateway put in the queue for the ledger. */
async function queued(name: string) {
  const events = await redis.redis.xRange(`${name}:spend`, "-", "+");
  return (events ?? []).map(({ message }) => spend.parse(JSON.parse(message.spend ?? "")));
}

/** Does what the worker does: moves spend from the queue to the ledger. */
const saveQueued = async (name: string) => saveSpend(database.db, await queued(name));

/** Forgets every total, as a Redis does that lost its data. */
async function wipe(name: string) {
  const keys = (await redis.redis.keys(`${name}*`)).filter((key) => !key.endsWith(":spend"));
  expect(keys.length).toBeGreaterThan(0);
  await redis.redis.del(keys);
}

const spentBefore = (team: Team, costMicroInr: number, startedAt = new Date()) =>
  saveSpend(database.db, [
    { ...cost(costMicroInr), requestId: randomUUID(), teamId: team.id, startedAt },
  ]);

/** Makes the calls so far look older. A clock in a virtual machine is too rough for a short wait. */
async function letPass(name: string, seconds: number) {
  const [calls = ""] = await redis.redis.keys(`${name}:calls:*`);
  const ids = await redis.redis.zRange(calls, 0, -1);
  expect(ids).not.toHaveLength(0);
  for (const id of ids) await redis.redis.zIncrBy(calls, -1000 * seconds, id);
}

describe.concurrent("requests per minute", () => {
  test("lets in exactly as many as it says, even all at once on two gateways", async () => {
    const name = newName();
    const gateways = [await gateway({ name }), await gateway({ name })];

    expect(await countOfFifty(gateways, await newTeam({ requestsPerMinute: 7 }))).toBe(7);
  });

  test("counts the last minute, not a calendar minute", async () => {
    const name = newName();
    const limits = await gateway({ name });
    const team = await newTeam({ requestsPerMinute: 2 });
    await admit(limits, team);
    await letPass(name, 35);
    await admit(limits, team);
    await refusal(limits, team);
    // Now the first is too old to count, and the second isn't.
    await letPass(name, 35);
    await admit(limits, team);
    await refusal(limits, team);
  });

  test("doesn't count refused requests, so trying again doesn't make it worse", async () => {
    const name = newName();
    const limits = await gateway({ name });
    const team = await newTeam({ requestsPerMinute: 1 });
    await admit(limits, team);
    await letPass(name, 35);
    for (let i = 0; i < 5; i++) await refusal(limits, team);
    await letPass(name, 35);
    await admit(limits, team);
  });

  test("still counts a request that has ended", async () => {
    const limits = await gateway();
    const team = await newTeam({ requestsPerMinute: 1 });
    await (await admit(limits, team))([]);

    await refusal(limits, team);
  });

  test("says what the limit is, and how long to wait", async () => {
    const limits = await gateway();
    const team = await newTeam({ requestsPerMinute: 3 });
    for (let i = 0; i < 3; i++) await admit(limits, team);
    const { code, message, retryAfter } = await refusal(limits, team);

    expect(code).toBe("rate_limit_exceeded");
    expect(retryAfter).toBeGreaterThan(50);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(message).toContain("3 requests per minute");
    expect(message).toContain(`${retryAfter} seconds`);
  });

  test("waits for enough of them to be over, if the limit was higher before", async () => {
    const name = newName();
    const limits = await gateway({ name });
    const team = await newTeam({ requestsPerMinute: 3 });
    await admit(limits, team);
    await letPass(name, 25);
    for (let i = 0; i < 2; i++) await admit(limits, team);
    const waitWith = async (requestsPerMinute: number) =>
      (await refusal(limits, { ...team, requestsPerMinute })).retryAfter;

    // Two must be over before one more is allowed, and the second has just begun. Within 5 seconds.
    expect(await waitWith(2)).toBeCloseTo(60, -1);
    expect(await waitWith(3)).toBeCloseTo(35, -1);
  });

  test("belongs to one key, while the budget belongs to the team", async () => {
    const limits = await gateway();
    const team = await newTeam({ requestsPerMinute: 1, budgetMicroInr: 100 });
    const otherKey = { ...team, keyId: randomUUID() };
    await spendNow(limits, team, 40);
    expect((await refusal(limits, team)).code).toBe("rate_limit_exceeded");
    await spendNow(limits, otherKey, 60);

    expect((await refusal(limits, { ...team, keyId: randomUUID() })).code).toBe(
      "insufficient_quota",
    );
  });
});

describe.concurrent("a budget", () => {
  test("is let go by exactly one of fifty requests at once when almost nothing is left", async () => {
    const name = newName();
    const gateways = [await gateway({ name }), await gateway({ name })];
    const team = await newTeam({ budgetMicroInr: 1000 });
    await spendNow(gateways[0] as Limits, team, 999);

    expect(await countOfFifty(gateways, team)).toBe(1);
  });

  test("lets in as many at once as it has money for", async () => {
    // The tenth begins with 100 left, and the eleventh with nothing.
    expect(await countOfFifty([await gateway()], await newTeam({ budgetMicroInr: 1000 }))).toBe(10);
  });

  test("gets back what a request didn't need, as soon as it ends", async () => {
    const limits = await gateway();
    const team = await newTeam({ budgetMicroInr: 100 });
    const settle = await admit(limits, team);
    const { code, message } = await refusal(limits, team);
    expect(code).toBe("insufficient_quota");
    expect(message).toMatch(/^The rest of your team's monthly budget of ₹0\.0001 is set aside/);
    expect(message).toContain("send max_completion_tokens");
    await settle([cost(99)]);

    await (await admit(limits, team))([cost(1)]);
    expect((await refusal(limits, team)).message).toBe(
      "Nothing is left of your team's monthly budget of ₹0.0001. It starts again on the 1st, at midnight in India.",
    );
  });

  test("ends every request after one that cost more than expected", async () => {
    const limits = await gateway();
    const team = await newTeam({ budgetMicroInr: 1000 });
    await (await admit(limits, team, amount(10)))([cost(5000)]);

    await refusal(limits, team);
  });

  test("adds up every attempt of a request", async () => {
    const limits = await gateway();
    const team = await newTeam({ budgetMicroInr: 100 });
    await (await admit(limits, team))([cost(60), cost(40, 0, 2)]);

    await refusal(limits, team);
  });

  test("in tokens works like one in money", async () => {
    const limits = await gateway();
    const team = await newTeam({ budgetTokens: 1000, budgetMicroInr: 1_000_000 });
    const settle = await admit(limits, team, amount(1, 1000));
    expect((await refusal(limits, team)).message).toMatch(
      /^The rest .* of 1,000 tokens is set aside/,
    );
    await settle([cost(1, 999)]);
    await (await admit(limits, team, amount(1, 1000)))([cost(1, 1)]);
    const { code, message } = await refusal(limits, team);

    expect(code).toBe("insufficient_quota");
    expect(message).toMatch(/^Nothing is left of your team's monthly budget of 1,000 tokens\./);
  });

  test("is the reason we give when a team is also too fast, because waiting won't help", async () => {
    const limits = await gateway();
    const team = await newTeam({ requestsPerMinute: 1, budgetMicroInr: 100 });
    await spendNow(limits, team, 100);

    expect(await refusal(limits, team)).toMatchObject({
      code: "insufficient_quota",
      retryAfter: undefined,
    });
  });

  test("and the speed limit take nothing from a request that either of them refuses", async () => {
    const limits = await gateway();
    const team = await newTeam({ requestsPerMinute: 2, budgetMicroInr: 100 });
    const settle = await admit(limits, team);
    for (let i = 0; i < 5; i++) expect((await refusal(limits, team)).code).toContain("quota");
    await settle([]);
    await (await admit(limits, team))([]);
    for (let i = 0; i < 5; i++) expect((await refusal(limits, team)).code).toContain("rate");

    await admit(limits, { ...team, keyId: randomUUID() });
  });

  test("gets back what was set aside for a request that we never hear of again", async () => {
    const limits = await gateway({ holdFor: 1000 });
    const team = await newTeam({ budgetMicroInr: 100 });
    await admit(limits, team);
    await refusal(limits, team);
    await sleep(1300);
    await admit(limits, team);
  });

  test("of one team is no other team's", async () => {
    const limits = await gateway();
    const [poor, rich] = [
      await newTeam({ budgetMicroInr: 100 }),
      await newTeam({ budgetMicroInr: 100 }),
    ];
    await spendNow(limits, poor, 100);
    await refusal(limits, poor);

    await admit(limits, rich);
  });
});

describe.concurrent("the daily cap for test teams", () => {
  test("is shared by all of them, and by nobody else", async () => {
    const limits = await gateway({ dailyCapMicroInr: 100 });
    const [a, b, c] = [
      await newTeam({ isTest: true }),
      await newTeam({ isTest: true, budgetMicroInr: 1000 }),
      await newTeam({ isTest: true, requestsPerMinute: 10 }),
    ];
    await spendNow(limits, a, 60);
    await spendNow(limits, b, 40);
    const { code, message, retryAfter } = await refusal(limits, c);

    expect(code).toBe("daily_cap_reached");
    expect(message).toBe(
      "Nothing is left of the daily budget of ₹0.0001 that all test teams share. It starts again at midnight in India.",
    );
    expect(retryAfter).toBeUndefined();
    await admit(limits, await newTeam());
  });

  test("holds for fifty requests at once from different teams", async () => {
    const limits = await gateway({ dailyCapMicroInr: 1000 });
    const team = await newTeam({ isTest: true });
    const other = await newTeam({ isTest: true });
    const [first, second] = await Promise.all([
      countOfFifty([limits], team),
      countOfFifty([limits], other),
    ]);

    expect(first + second).toBe(10);
  });

  test("can set aside less than the team's own budget does", async () => {
    const limits = await gateway({ dailyCapMicroInr: 100 });
    const team = await newTeam({ isTest: true, budgetMicroInr: 1000 });
    // As much as the team has, and a tenth of the cap.
    await admit(limits, team, amount(1000), amount(10));

    expect((await refusal(limits, team)).code).toBe("insufficient_quota");
    await admit(limits, await newTeam({ isTest: true }), amount(1000), amount(10));
  });
});

describe.concurrent("a total that Redis doesn't have", () => {
  test("is added up from the ledger, and fifty requests at once still can't share the rest", async () => {
    const name = newName();
    const gateways = [await gateway({ name }), await gateway({ name })];
    const team = await newTeam({ budgetMicroInr: 1000 });
    await spentBefore(team, 999);
    await spentBefore(team, 5000, new Date(startOfMonth(new Date()).getTime() - 1));

    expect(await countOfFifty(gateways, team)).toBe(1);
  });

  test("never starts at the cost of one request that was running when Redis lost it", async () => {
    const name = newName();
    const limits = await gateway({ name });
    const team = await newTeam({ budgetMicroInr: 1000 });
    await spentBefore(team, 500);
    const settle = await admit(limits, team);
    await wipe(name);
    await settle([cost(500)]);
    await saveQueued(name);

    await refusal(limits, team);
  });
});

test("everything that a request cost is queued for the ledger", async () => {
  const name = newName();
  const limits = await gateway({ name });
  const team = await newTeam();
  const requestId = randomUUID();
  const hold = { own: amount(0), shared: amount(0) };
  const [first, second] = [cost(1234, 56), { ...cost(7, 8, 2), estimated: true }];
  await (await limits.admit(requestId, team, hold))([first, second]);

  const common = { requestId, teamId: team.id, startedAt: expect.any(Date) };
  expect(await queued(name)).toEqual([
    { ...common, ...first },
    { ...common, ...second },
  ]);
  const [{ startedAt } = { startedAt: new Date(0) }] = await queued(name);
  expect(Math.abs(Date.now() - startedAt.getTime())).toBeLessThan(10_000);
});

test("a restart waits for costs that are on their way", async () => {
  const name = newName();
  const limits = await gateway({ name });
  const team = await newTeam();
  const requests = await Promise.all(Array.from({ length: 50 }, () => admit(limits, team)));
  const settled = Promise.all(requests.map((settle) => settle([cost(1)])));
  await limits.close();

  expect(await queued(name)).toHaveLength(50);
  await settled;
  // Not one of them had to go to Postgres instead.
  expect(await sumSpend(database.db, team.id, startOfMonth(new Date()))).toEqual(amount(0));
});

test("nothing about limits stays in Redis forever", async () => {
  const name = newName();
  const limits = await gateway({ name });
  const team = await newTeam({ requestsPerMinute: 9, budgetMicroInr: 1000, isTest: true });
  await admit(limits, team);
  const keys = await redis.redis.keys(`${name}*`);

  // The calls of the key, and two for each budget: what was spent, and what is set aside.
  expect(keys).toHaveLength(5);
  for (const key of keys) {
    // What is set aside goes one by one, and the rest at once.
    const each = key.includes(":held:");
    const [ttl] = each
      ? ((await redis.redis.hTTL(key, await redis.redis.hKeys(key))) ?? [])
      : [await redis.redis.ttl(key)];
    expect(ttl, key).toBeGreaterThan(0);
  }
});

describe("time", () => {
  const spendAt = async (limits: Limits, team: Team, now: string) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
    await spendNow(limits, team, 100);
    await refusal(limits, team);
  };

  test("a budget starts again on the 1st, at midnight in India", async () => {
    const limits = await gateway();
    const team = await newTeam({ budgetMicroInr: 100 });
    await spendAt(limits, team, "2026-12-01T00:00Z");
    vi.setSystemTime("2026-12-31T18:29:59Z");
    await refusal(limits, team);
    vi.setSystemTime("2026-12-31T18:30:00Z");

    await admit(limits, team);
  });

  test("the cap starts again every midnight in India", async () => {
    const limits = await gateway({ dailyCapMicroInr: 100 });
    const team = await newTeam({ isTest: true });
    await spendAt(limits, team, "2030-03-05T18:30Z");
    vi.setSystemTime("2030-03-06T18:29:59Z");
    await refusal(limits, team);
    vi.setSystemTime("2030-03-06T18:30:00Z");

    await admit(limits, team);
  });

  // On a day of its own, because it counts for every test team in this database.
  test("a total for the cap that Redis doesn't have is added up from the ledger as well", async () => {
    const limits = await gateway({ dailyCapMicroInr: 100 });
    const [a, b] = [await newTeam({ isTest: true }), await newTeam({ isTest: true })];
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2031-05-01T12:00Z") });
    await spentBefore(a, 1000, new Date("2031-04-30T18:29:59Z"));
    await spentBefore(a, 99);
    await admit(limits, b, amount(0));
    await spentBefore(b, 1);

    expect((await refusal(await gateway({ dailyCapMicroInr: 100 }), b)).code).toBe(
      "daily_cap_reached",
    );
  });

  test("a request that runs past the end of the month counts for the month it began in", async () => {
    const name = newName();
    const limits = await gateway({ name });
    const team = await newTeam({ budgetMicroInr: 100 });
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T18:29:59Z") });
    const settle = await admit(limits, team);
    vi.setSystemTime("2026-12-31T18:30:01Z");
    // From here on, Redis has a total for both months.
    await admit(limits, team, amount(0));
    await settle([cost(100)]);

    // January is untouched, and December is used up.
    await admit(limits, team, amount(0));
    vi.setSystemTime("2026-12-31T18:29:59Z");
    expect((await refusal(limits, team)).message).toContain("Nothing is left");
    expect((await queued(name)).map(({ startedAt }) => startedAt)).toEqual([
      new Date("2026-12-31T18:29:59Z"),
    ]);
  });
});

describe("a limit of zero", () => {
  const zeros = [
    [{ requestsPerMinute: 0 }, "rate_limit_exceeded"],
    [{ budgetMicroInr: 0 }, "insufficient_quota"],
    [{ budgetTokens: 0 }, "insufficient_quota"],
  ] as const;

  test.each(zeros)("allows nothing: %j", async (settings, code) => {
    const { retryAfter, ...error } = await refusal(await gateway(), await newTeam(settings));

    expect(error.code).toBe(code);
    // There is nothing to wait for.
    expect(retryAfter).toBeUndefined();
  });

  test("allows nothing for the cap", async () => {
    const limits = await gateway({ dailyCapMicroInr: 0 });

    expect((await refusal(limits, await newTeam({ isTest: true }))).code).toBe("daily_cap_reached");
  });

  test.each(zeros)("allows nothing without Redis either: %j", async (settings, code) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { url, stop } = await createRedisProxy();
    stop();

    expect((await refusal(open({ url }), await newTeam(settings))).code).toBe(code);
  });
});

describe("when Redis", () => {
  const spent = (team: Team) => sumSpend(database.db, team.id, startOfMonth(new Date()));

  async function gatewayBehindProxy() {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const proxy = await createRedisProxy();
    cleanUps.push(() => proxy.stop());
    const name = newName();
    return { ...proxy, log, name, limits: await gateway({ url: proxy.url, name }) };
  }

  test("is away, requests are let in at once, and spend goes straight to Postgres", async () => {
    const { limits, stop, log } = await gatewayBehindProxy();
    const team = await newTeam({ requestsPerMinute: 1, budgetMicroInr: 100 });
    stop();
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    const startedAt = performance.now();
    const settles = [];
    for (let i = 0; i < 5; i++) settles.push(await admit(limits, team));
    for (const settle of settles) await settle([cost(1000, 7)]);
    expect(performance.now() - startedAt).toBeLessThan(500);

    await vi.waitFor(async () => expect(await spent(team)).toEqual({ microInr: 5000, tokens: 35 }));
  });

  test("is back, its totals include what was spent meanwhile", async () => {
    const { limits, stop, restart, log } = await gatewayBehindProxy();
    const team = await newTeam({ budgetMicroInr: 100 });
    // Redis has a total from before, so nothing seems to be missing there.
    await spendNow(limits, team, 1);
    const running = await admit(limits, team, amount(1));
    stop();
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    await running([cost(100)]);
    await vi.waitFor(async () => expect((await spent(team)).microInr).toBe(100));
    await restart();

    // Each try sets nothing aside. Otherwise the second would be refused because of the first.
    await vi.waitFor(() => refusal(limits, team, amount(0)), { timeout: 5000 });
  });

  test("is back, nothing stays set aside for a request that ended meanwhile", async () => {
    const { limits, stop, restart, log } = await gatewayBehindProxy();
    const [team, broke] = [
      await newTeam({ budgetMicroInr: 100 }),
      await newTeam({ budgetMicroInr: 1 }),
    ];
    await spendNow(limits, broke, 1);
    const running = await admit(limits, team, amount(100));
    await refusal(limits, team);
    stop();
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    await running([cost(1)]);
    await restart();
    // Refused only once Redis is asked again.
    await vi.waitFor(() => refusal(limits, broke), { timeout: 5000 });

    await admit(limits, team);
  });

  test("hangs, nobody waits long, and spend isn't lost", async () => {
    const { limits, freeze } = await gatewayBehindProxy();
    const team = await newTeam({ budgetMicroInr: 100 });
    const settle = await admit(limits, team);
    freeze();
    const startedAt = performance.now();
    await admit(limits, team);
    await settle([cost(1000)]);
    expect(performance.now() - startedAt).toBeLessThan(3000);

    await vi.waitFor(async () => expect((await spent(team)).microInr).toBe(1000));
  });

  test("and Postgres are both away, the log has what was spent", async () => {
    const { limits, stop, log } = await gatewayBehindProxy();
    // A team that Postgres doesn't know, so it can't save this.
    const team = { ...(await newTeam()), id: randomUUID() };
    stop();
    await (await admit(limits, team))([cost(1234)]);

    await vi.waitFor(() => {
      const said = log.mock.calls.join("\n");
      expect(said).toContain(team.id);
      expect(said).toContain('"costMicroInr":1234');
    });
  });
});
