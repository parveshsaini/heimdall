import { describe, expect, test } from "vitest";
import { ask, chaos, codeWord, createTeam, listProviders, user } from "./client.ts";
import { answerQuestion, bothWays, callTool, runAgent } from "./scenarios.ts";

test.each(["auto", "banana", "some-vendor/Model-9:latest"])(
  "routes the unknown model %j, and says which model answered",
  async (model) => {
    const word = codeWord();
    const messages = [user(`Repeat this word and nothing else: ${word}`)];
    const answer = await ask(await createTeam(), { model, messages });

    expect(answer.text.toLowerCase()).toContain(word);
    expect(answer.model).not.toBe(model);
  },
);

test("a model asked for by name is the one that answers", async () => {
  const key = await createTeam();
  const { substitute } = await findUsualProvider(key);
  // Not the model that the policy prefers, or ignoring the name would go unnoticed.
  const answer = await ask(key, { model: substitute, messages: [user(`Say ${codeWord()}`)] });

  expect(answer.model).toBe(substitute);
});

describe.each(bothWays)("with any one provider failing, $way", ({ stream }) => {
  test("a question is answered", async () => {
    const key = await createTeam();
    for (const name of await providers()) await answerQuestion(key, stream, chaos(name));
  });

  test("a tool is called", async () => {
    const key = await createTeam();
    for (const name of await providers()) await callTool(key, stream, chaos(name));
  });

  test("a tool conversation continues on another provider", async () => {
    const key = await createTeam();
    const names = await providers();
    // Each turn fails the next provider in the list, so the conversation has to move.
    for (const [i, name] of names.entries()) {
      const next = names[(i + 1) % names.length] ?? name;
      await runAgent(key, stream, chaos(name), chaos(next));
    }
  });
});

test("the chaos header really fails the provider", async () => {
  // Without this, a gateway that ignores the header would pass every test above.
  const { model, substitute } = await findUsualProvider(await createTeam());

  expect(substitute).not.toBe(model);
});

test("a model asked for by name has a substitute when its provider fails", async () => {
  const key = await createTeam();
  const { name, model } = await findUsualProvider(key);
  const answer = await ask(key, { model, messages: [user(`Say ${codeWord()}`)] }, chaos(name));

  expect(answer.model).not.toBe(model);
});

test("ten failures of each provider in a row never fail a request", async () => {
  // By the last provider, the breakers of all the others may be open.
  const key = await createTeam();
  for (const name of await providers()) {
    for (let i = 0; i < 10; i++) await answerQuestion(key, false, chaos(name));
  }
  await answerQuestion(key, false);
});

test("a burst with a failing provider succeeds", async () => {
  const key = await createTeam();
  const [name = ""] = await providers();
  await Promise.all(Array.from({ length: 10 }, () => answerQuestion(key, true, chaos(name))));
});

test("one team's chaos doesn't change another team's provider", async () => {
  const [noisy, quiet] = [await createTeam(), await createTeam()];
  const { name, model } = await findUsualProvider(quiet);
  for (let i = 0; i < 10; i++) await answerQuestion(noisy, false, chaos(name));

  expect((await answerQuestion(quiet, false)).model).toBe(model);
});

test.each(["fail-provider=nobody", "fail-provider=", "nonsense"])(
  "a chaos header with %j is harmless",
  async (value) => {
    await answerQuestion(await createTeam(), false, { "x-tomato-chaos": value });
  },
);

/** Finds the provider that normally answers, by failing each one until another model takes over. */
async function findUsualProvider(key: string) {
  const { model } = await answerQuestion(key, false);
  for (const name of await providers()) {
    const substitute = (await answerQuestion(key, false, chaos(name))).model;
    if (substitute !== model) return { name, model, substitute };
  }
  throw new Error("The same model answered whichever provider was failing");
}

/** An empty list would let a loop over the providers pass without testing anything. */
async function providers() {
  const names = await listProviders();
  expect(names.length).toBeGreaterThanOrEqual(2);
  return names;
}
