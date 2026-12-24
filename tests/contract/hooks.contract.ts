import { expect, test } from "vitest";
import { ask, createTeam, expectOk, http, listProviders, post } from "./client.ts";
import { answerQuestion } from "./scenarios.ts";

const createPath = "/api/eval/team";

test.each([
  { name: "an empty object", settings: {} },
  { name: "null for every field", settings: { rpm: null, budget_inr: null, blocked_topics: null } },
  { name: "no blocked topics", settings: { blocked_topics: [] } },
  { name: "every field", settings: { rpm: 60, budget_inr: 100, blocked_topics: ["politics"] } },
  { name: "a budget with paise", settings: { budget_inr: 10.5 } },
])("a team made with $name can chat straight away", async ({ settings }) => {
  await answerQuestion(await createTeam(settings), false);
});

test("a team can be created with no body at all", async () => {
  // fetch sends no content type here, and some clients send one with an empty body.
  const withoutType = await http(createPath, { method: "POST" });
  await expectOk(withoutType);
  const withType = await post(createPath);
  await expectOk(withType);

  await ask((await withoutType.json()).api_key, "Say hello");
  await ask((await withType.json()).api_key, "Say hello");
});

test("teams created at the same time get different keys", async () => {
  const keys = await Promise.all(Array.from({ length: 10 }, () => createTeam()));

  expect(new Set(keys).size).toBe(10);
});

test.each([{ rpm: -1 }, { rpm: "lots" }, { budget_inr: -5 }, { budget_inr: "lots" }])(
  "refuses %j",
  async (settings) => {
    expect((await post(createPath, settings)).status).toBe(400);
  },
);

test("lists at least two providers by name", async () => {
  const providers = await listProviders();

  expect(providers.length).toBeGreaterThanOrEqual(2);
  expect(new Set(providers).size).toBe(providers.length);
  for (const name of providers) expect(name).toMatch(/^\S+$/);
});
