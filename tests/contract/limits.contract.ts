import { setTimeout as sleep } from "node:timers/promises";
import OpenAI from "openai";
import { describe, expect, test, vi } from "vitest";
import { ask, chat, codeWord, createTeam, defaults, expectError, sdk, user } from "./client.ts";
import { answerQuestion, bothWays } from "./scenarios.ts";

// In rupees. One short answer from a cheap model costs about 0.001.
const twoAnswers = 0.002;
const lessThanOneAnswer = 0.0001;

describe.each(bothWays)("$way", ({ stream }) => {
  test("three requests a minute means three", async () => {
    const key = await createTeam({ rpm: 3 });
    // The same question every time: a saved answer still counts as a request.
    const request = { messages: [user("Say hello")], stream };
    for (let i = 0; i < 3; i++) await ask(key, request);

    await expectLimit(await chat(key, request));
  });

  test("spending stops when the budget is used up", async () => {
    const key = await createTeam({ budget_inr: twoAnswers });
    await answerQuestion(key, stream);

    const error = await expectLimit(await sendUntilRefused(key, stream));
    expect(error.message).toMatch(/budget/i);
  });
});

test("a burst can't get past the limit", async () => {
  const key = await createTeam({ rpm: 5 });
  const responses = await Promise.all(
    Array.from({ length: 20 }, () => chat(key, `Say ${codeWord()}`)),
  );

  expect(count(responses, 200)).toBe(5);
  expect(count(responses, 429)).toBe(15);
});

test("a burst can't share the last of a budget", async () => {
  const key = await createTeam({ budget_inr: lessThanOneAnswer });
  const responses = await Promise.all(
    Array.from({ length: 20 }, () => chat(key, `Write one sentence about ${codeWord()}.`)),
  );

  // The first request may start, since some money is left. All the others must see it as taken.
  expect(count(responses, 200)).toBe(1);
  expect(count(responses, 429)).toBe(19);
});

test("the official library reports a limit at once instead of waiting", async () => {
  const key = await createTeam({ rpm: 1 });
  // The library's own default is to retry a 429 twice, which would hide the limit.
  const client = sdk(key, { maxRetries: 2 });
  const request = { ...defaults, messages: [{ role: "user" as const, content: "Say hello" }] };
  await client.chat.completions.create(request);

  const start = performance.now();
  await expect(client.chat.completions.create(request)).rejects.toThrow(OpenAI.RateLimitError);
  expect(performance.now() - start).toBeLessThan(3000);
});

test("the limit clears when Retry-After says, even after refused requests", async () => {
  const key = await createTeam({ rpm: 1 });
  await ask(key, "Say hello");
  const refused = await chat(key, "Say hello");
  expect(refused.status).toBe(429);
  const wait = Number(refused.headers.get("retry-after")) * 1000;

  // Refused halfway through, so counting these would block the request at the end.
  await sleep(wait / 2);
  for (let i = 0; i < 5; i++) expect((await chat(key, "Say hello")).status).toBe(429);
  await sleep(wait / 2);
  // Their clock may run a little slower than ours.
  await vi.waitFor(() => ask(key, "Say hello"), { timeout: wait * 0.1, interval: 500 });
}, 120_000);

test.each([{ rpm: 0 }, { budget_inr: 0 }])("%j allows nothing", async (settings) => {
  await expectLimit(await chat(await createTeam(settings), "Say hello"));
});

test("a question answered before is refused too once the budget is gone", async () => {
  // A saved answer costs nothing, so it must not get around the check.
  const key = await createTeam({ budget_inr: lessThanOneAnswer });
  await ask(key, "Say hello");

  await expectLimit(await chat(key, "Say hello"));
});

test("one team's limit doesn't affect another team", async () => {
  const [limited, other] = [await createTeam({ rpm: 1 }), await createTeam({ rpm: 1 })];
  await ask(limited, "Say hello");
  expect((await chat(limited, "Say hello")).status).toBe(429);

  await ask(other, "Say hello");
});

test("too fast and out of budget have different error codes", async () => {
  const tooFast = await expectLimit(await chat(await createTeam({ rpm: 0 }), "Say hello"));
  const noBudget = await expectLimit(await chat(await createTeam({ budget_inr: 0 }), "Say hello"));

  expect(tooFast.code).toMatch(/\S/);
  expect(noBudget.code).toMatch(/\S/);
  expect(tooFast.code).not.toBe(noBudget.code);
});

/** Checks for one of our own 429s, which tell the OpenAI library not to retry. */
async function expectLimit(response: Response) {
  const error = await expectError(response, 429);
  expect(response.headers.get("x-should-retry")).toBe("false");
  return error;
}

async function sendUntilRefused(key: string, stream: boolean) {
  for (let i = 0; i < 10; i++) {
    const messages = [user(`Write one sentence about a dish called ${codeWord()}.`)];
    const response = await chat(key, { messages, stream });
    if (response.status !== 200) return response;
    // Read to the end, since the cost is only known then.
    await response.text();
  }
  throw new Error("Ten more answers were given after the budget should have run out");
}

function count(responses: Response[], status: number) {
  return responses.filter((response) => response.status === status).length;
}
