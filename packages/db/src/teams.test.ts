import { afterAll, beforeAll, expect, test } from "vitest";
import { migrate } from "./database.ts";
import { apiKeys, teams } from "./schema.ts";
import { createTeam, hashKey } from "./teams.ts";
import { createTestDatabase } from "./testing.ts";

let database: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(() => database.drop());

test("stores a hash of the key, and never the key", async () => {
  const key = await createTeam(database.db, {});

  const stored = [
    ...(await database.db.select().from(teams)),
    ...(await database.db.select().from(apiKeys)),
  ];
  expect(JSON.stringify(stored)).toContain(hashKey(key));
  expect(JSON.stringify(stored)).not.toContain(key.replace("heimdall_", ""));
});

test("leaves no team behind when its key can't be saved", async () => {
  const before = await database.db.$count(teams);

  await expect(createTeam(database.db, { requestsPerMinute: -1 })).rejects.toThrow();

  expect(await database.db.$count(teams)).toBe(before);
});

test("refuses a negative budget, even if the caller forgot to check", async () => {
  await expect(createTeam(database.db, { budgetMicroInr: -1 })).rejects.toThrow();
});

test("updating the tables twice changes nothing", async () => {
  const before = await database.db.$count(teams);

  await migrate(database.db);

  expect(await database.db.$count(teams)).toBe(before);
});
