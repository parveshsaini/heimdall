import { describe, expect, test } from "vitest";
import {
  ask,
  chaos,
  chat,
  codeWord,
  createTeam,
  expectError,
  findTrace,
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

describe.each(bothWays)("rules that providers don't enforce themselves, $way", ({ stream }) => {
  const format = (properties: Record<string, object>) => ({
    type: "json_schema",
    json_schema: {
      name: "review",
      schema: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
    },
  });

  test("are kept, or the caller gets an error", async () => {
    const messages = [user("Save this review as JSON: item code abc/77, 9 stars.")];
    const response_format = format({
      code: { type: "string", pattern: "^[A-Z]{3}-[0-9]{4}$" },
      stars: { type: "integer", minimum: 1, maximum: 5 },
    });
    const response = await chat(await createTeam(), { messages, response_format, stream });

    // Few models get this right at once. Either way, nobody has to deal with a wrong answer.
    if (!response.ok) return expectWrongAnswer(response);
    const reply = await response.text();
    const pieces = stream ? reply.matchAll(/^data: ({.*)$/gm) : [["", reply]];
    const texts = Array.from(pieces, ([, piece = ""]) => {
      const [choice] = JSON.parse(piece).choices;
      return (choice?.delta ?? choice?.message)?.content ?? "";
    });
    const { code, stars } = JSON.parse(texts.join(""));
    expect(code).toMatch(/^[A-Z]{3}-[0-9]{4}$/);
    expect([1, 2, 3, 4, 5]).toContain(stars);
  });

  test("get one correction and no more, and both answers are paid for", async () => {
    const key = await createTeam();
    const response = await chat(key, {
      messages: [user("What is the capital of France?")],
      response_format: format({ capital: { type: "string", minLength: 5, maxLength: 2 } }),
      stream,
    });
    await expectWrongAnswer(response);

    type Attempt = { purpose: string; cost_inr: number };
    const trace = await findTrace(key, response.headers.get("x-request-id") ?? "");
    expect(trace).toMatchObject({ status: 422, error: "json_validation_failed" });
    // Leaves out providers that refused the schema, or failed.
    const paid = trace.attempts.filter(({ cost_inr }: Attempt) => cost_inr > 0);
    expect(paid.map(({ purpose }: Attempt) => purpose)).toEqual(["answer", "repair"]);
  });
});

/** A 422, because the official libraries repeat a request after a 5xx. */
async function expectWrongAnswer(response: Response) {
  expect((await expectError(response, 422)).code).toBe("json_validation_failed");
}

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
