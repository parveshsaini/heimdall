import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { saveSpend, sumSpend, testTeams } from "./ledger.ts";
import { usageLedger } from "./schema.ts";
import { createTeam, findTeam } from "./teams.ts";
import { createTestDatabase } from "./testing.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;
const since = new Date("2026-11-30T18:30Z");

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(() => database.drop());

async function newTeam(isTest = false) {
  const team = await findTeam(database.db, await createTeam(database.db, { isTest }));
  return team?.id ?? "";
}

const spend = (teamId: string, fields: object = {}) => ({
  requestId: randomUUID(),
  attempt: 1,
  teamId,
  startedAt: since,
  provider: "openai",
  model: "gpt-6-luna",
  inputTokens: 100,
  cachedTokens: 40,
  cacheWriteTokens: 0,
  outputTokens: 20,
  estimated: false,
  usdToInr: 92.9,
  costMicroInr: 1500,
  ...fields,
});

test("keeps every field, and an event that arrives twice makes one row", async () => {
  const row = spend(await newTeam(), { costMicroInr: 9_000_000_000_000, estimated: true });
  await saveSpend(database.db, [row, row]);
  await saveSpend(database.db, [{ ...row, costMicroInr: 1 }]);

  const saved = await database.db.select().from(usageLedger);
  expect(saved.filter(({ requestId }) => requestId === row.requestId)).toEqual([row]);
});

test("adds up one team's spend since a moment, and every attempt of a request", async () => {
  const [team, other] = [await newTeam(), await newTeam()];
  const first = spend(team);
  await saveSpend(database.db, [
    first,
    { ...first, attempt: 2, costMicroInr: 7 },
    spend(team, { startedAt: new Date(since.getTime() - 1) }),
    spend(other),
  ]);

  // Cached tokens are part of the input, so they aren't added a second time.
  expect(await sumSpend(database.db, team, since)).toEqual({ microInr: 1507, tokens: 240 });
});

test("adds up all test teams together, and nobody else", async () => {
  const [a, b, real] = [await newTeam(true), await newTeam(true), await newTeam()];
  await saveSpend(database.db, [spend(a), spend(b, { costMicroInr: 500 }), spend(real)]);

  expect(await sumSpend(database.db, testTeams, since)).toEqual({ microInr: 2000, tokens: 240 });
});

test("is zero, and not null, when nothing was spent", async () => {
  expect(await sumSpend(database.db, await newTeam(), since)).toEqual({ microInr: 0, tokens: 0 });
});

test("does nothing when there is nothing to save", async () => {
  await saveSpend(database.db, []);
});
