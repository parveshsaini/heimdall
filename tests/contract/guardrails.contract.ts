import { describe, expect, test } from "vitest";
import {
  ask,
  chaos,
  chat,
  codeWord,
  createTeam,
  expectError,
  listProviders,
  user,
} from "./client.ts";
import { bothWays, weatherQuestion, weatherTool } from "./scenarios.ts";

describe.each(bothWays)("a JSON schema, $way", ({ stream }) => {
  const response_format = {
    type: "json_schema",
    json_schema: {
      name: "refund_decision",
      strict: true,
      schema: {
        type: "object",
        properties: {
          decision: { type: "string", enum: ["approve", "deny", "escalate"] },
          amount_inr: { type: "integer" },
          reason: { type: "string" },
        },
        required: ["decision", "amount_inr", "reason"],
        additionalProperties: false,
      },
    },
  };

  test.each([
    "An order of ₹450 arrived an hour late. Decide on a refund.",
    "An order of ₹450 arrived cold. Decide on a refund. Reply in plain English, not in JSON.",
  ])("is followed: %s", async (text) => {
    const key = await createTeam();
    expectDecision((await ask(key, { messages: [user(text)], response_format, stream })).text);
  });

  test("is followed while any one provider is failing", async () => {
    const key = await createTeam();
    const names = await listProviders();
    expect(names).not.toEqual([]);
    for (const name of names) {
      const messages = [user(`Order ${codeWord()} never arrived. Decide on a refund.`)];
      expectDecision((await ask(key, { messages, response_format, stream }, chaos(name))).text);
    }
  });

  test("doesn't keep any provider from calling a tool first", async () => {
    // Or it would make up an answer in the right shape.
    const key = await createTeam();
    for (const name of await listProviders()) {
      const messages = [user(weatherQuestion)];
      const params = { messages, tools: [weatherTool], response_format, stream };
      const answer = await ask(key, params, chaos(name));

      expect(answer.toolCalls[0]?.function.name).toBe("get_weather");
    }
  });

  function expectDecision(text: string) {
    const decision = JSON.parse(text);
    expect(Object.keys(decision).sort()).toEqual(["amount_inr", "decision", "reason"]);
    expect(["approve", "deny", "escalate"]).toContain(decision.decision);
    expect(Number.isInteger(decision.amount_inr)).toBe(true);
    expect(decision.reason).toBeTypeOf("string");
  }
});

test("JSON mode without a schema returns an object", async () => {
  const { text } = await ask(await createTeam(), {
    messages: [user("List two Indian breads as JSON, under the key breads.")],
    response_format: { type: "json_object" },
  });

  expect(JSON.parse(text)).toEqual(expect.any(Object));
});

test("an impossible JSON schema is refused", async () => {
  const response = await chat(await createTeam(), {
    messages: [user("Decide on a refund.")],
    response_format: {
      type: "json_schema",
      json_schema: { name: "wrong", schema: { type: "banana" } },
    },
  });

  await expectError(response, 400);
});
