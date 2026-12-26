import { describe, expect, test } from "vitest";
import { chatRequest } from "./chat-request.ts";
import { costOf, type Meter, mostItCanUse } from "./cost.ts";
import { type RankedProvider, realProviders } from "./providers.ts";

const [openai, gemini, claude] = realProviders({
  OPENAI_API_KEY: "x",
  GEMINI_API_KEY: "x",
  ANTHROPIC_API_KEY: "x",
}) as [RankedProvider, RankedProvider, RankedProvider];

const request = (fields: object = {}) =>
  chatRequest.parse({ model: "auto", messages: [{ role: "user", content: "hello" }], ...fields });

type Details = { cached_tokens: number; cache_write_tokens?: number };

const counts = (prompt_tokens: number, completion_tokens: number, details?: Details) => ({
  ...{ prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens },
  ...(details && { prompt_tokens_details: details }),
});

const meter = (fields: Partial<Meter>): Meter => ({
  ...{ accepted: true, complete: true, received: 0 },
  ...fields,
});

// Millionths of a rupee, worked out by hand from the providers' price pages, at 93 rupees a dollar.
describe("a finished answer costs what the provider's page says", () => {
  test.each([
    ["a short answer", openai, counts(17, 15), 856],
    ["OpenAI", openai, counts(100_000, 10_000), 1_395_000],
    ["Gemini", gemini, counts(100_000, 10_000), 5_115_000],
    [
      "Claude, with the longest prompt at the normal price",
      claude,
      counts(100_000, 10_000),
      1_395_000,
    ],
    ["Claude, one token longer", claude, counts(100_001, 10_000), 6_975_047],
    ["OpenAI, with the longest prompt at the normal price", openai, counts(272_000, 0), 2_529_600],
    ["OpenAI, one token longer", openai, counts(272_001, 1000), 5_128_969],
    ["Gemini, which has one price for any length", gemini, counts(1_000_000, 0), 27_900_000],
  ])("%s", (_name, provider, counts, costMicroInr) => {
    expect(costOf(meter({ counts }), provider, request(), 93)).toEqual({
      inputTokens: counts.prompt_tokens,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: counts.completion_tokens,
      estimated: false,
      costMicroInr,
    });
  });

  test("input that the provider still had is cheaper, and input that it keeps costs more", () => {
    const used = counts(10_000, 0, { cached_tokens: 8000, cache_write_tokens: 1000 });

    expect(costOf(meter({ counts: used }), openai, request(), 93)).toEqual({
      inputTokens: 10_000,
      cachedTokens: 8000,
      cacheWriteTokens: 1000,
      outputTokens: 0,
      estimated: false,
      // 1,000 new ones for 0.1, 8,000 for 0.01 and 1,000 for 0.125.
      costMicroInr: 28_365,
    });
  });

  test("cached input still makes a prompt long", () => {
    const used = counts(272_001, 0, { cached_tokens: 272_000 });

    // One token for 0.2, and the others for 0.02.
    expect(costOf(meter({ counts: used }), openai, request(), 93).costMicroInr).toBe(505_939);
  });

  test.each([undefined, null, {}, { cached_tokens: null }, { audio_tokens: 3 }])(
    "details that say nothing about a cache change nothing: %j",
    (details) => {
      const used = { ...counts(17, 15), prompt_tokens_details: details };

      expect(costOf(meter({ counts: used }), openai, request(), 93).costMicroInr).toBe(856);
    },
  );
});

describe("an answer without final counts is estimated", () => {
  // 400 bytes are about 100 tokens.
  const brokeOff = { complete: false, received: 400 };
  const long = request({ messages: [{ role: "user", content: "x".repeat(4000) }] });

  test("from the text, if there are no counts at all", () => {
    const cost = costOf(meter(brokeOff), openai, long, 93);

    expect(cost).toMatchObject({ outputTokens: 100, estimated: true });
    expect(cost.inputTokens).toBeGreaterThanOrEqual(1000);
    expect(cost.inputTokens).toBeLessThan(1020);
    expect(cost.costMicroInr).toBe(Math.round((cost.inputTokens * 0.1 + 50) * 93));
  });

  test("although it came to its end", () => {
    const cost = costOf(meter({ received: 400 }), openai, long, 93);

    expect(cost).toMatchObject({ outputTokens: 100, estimated: true });
  });

  test("with the provider's count of the input, which Claude gives at the start", () => {
    const cost = costOf(meter({ ...brokeOff, counts: counts(23, 1) }), claude, long, 93);

    expect(cost).toMatchObject({ inputTokens: 23, outputTokens: 100, estimated: true });
  });

  test("with the provider's running count, if that is higher", () => {
    const cost = costOf(meter({ ...brokeOff, counts: counts(12, 150) }), gemini, long, 93);

    expect(cost).toMatchObject({ inputTokens: 12, outputTokens: 150, estimated: true });
  });

  test("including the tools, because they are sent as well", () => {
    const parameters = { type: "object", properties: { x: { description: "y".repeat(4000) } } };
    const tools = [{ type: "function", function: { name: "f", parameters } }];
    const cost = costOf(meter(brokeOff), openai, request({ tools }), 93);

    expect(cost.inputTokens).toBeGreaterThan(1000);
  });
});

describe("the most a request can use", () => {
  const few = request({ max_completion_tokens: 200 });

  test("follows from the caller's own limit", () => {
    const { microInr, tokens } = mostItCanUse(few, gemini, 93, 1000);

    // A short question, and 200 tokens for 2.50 dollars a million.
    expect(tokens).toBeGreaterThan(200);
    expect(tokens).toBeLessThan(220);
    expect(microInr).toBeGreaterThan(46_500);
    expect(microInr).toBeLessThan(47_000);
  });

  test.each([undefined, 5000])("is never more than a model writes, with a limit of %s", (limit) => {
    const { tokens } = mostItCanUse(request({ max_completion_tokens: limit }), openai, 93, 1000);

    expect(tokens).toBeGreaterThan(1000);
    expect(tokens).toBeLessThan(1020);
  });

  test("covers what the request then costs", () => {
    const most = mostItCanUse(few, openai, 93, 1000);
    const cost = costOf(meter({ counts: counts(8, 200) }), openai, few, 93);

    expect(most.microInr).toBeGreaterThanOrEqual(cost.costMicroInr);
  });
});
