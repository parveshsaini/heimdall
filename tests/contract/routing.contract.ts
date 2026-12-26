import { describe, expect, test } from "vitest";
import {
  ask,
  chaos,
  chat,
  codeWord,
  createTeam,
  expectError,
  findTrace,
  http,
  type Params,
  system,
  user,
} from "./client.ts";
import {
  answerQuestion,
  bothWays,
  callTool,
  findUsualProvider,
  firstChoice,
  providers,
  runAgent,
} from "./scenarios.ts";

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

describe.each(bothWays)("with every provider failing, $way", ({ stream }) => {
  test.each<[string, (names: string[]) => string]>([
    ["one list", (names) => `fail-provider=${names.join(",")}`],
    // Also what arrives when a client sends the header once for each provider.
    ["one entry each", (names) => names.map((name) => `fail-provider=${name}`).join(", ")],
  ])("the caller gets a clear error, named as %s", async (_name, header) => {
    const headers = { "x-tomato-chaos": header(await providers()) };
    const response = await chat(
      await createTeam(),
      { messages: [user("Say hello")], stream },
      headers,
    );

    const error = await expectError(response, 503);
    expect(error.code).toBe("provider_unavailable");
  });
});

describe.each(bothWays)("what not every provider takes is no problem, $way", ({ stream }) => {
  const greeting = { role: "assistant", content: "Hello, how can I help?" };

  test.each<[string, (text: string) => Params]>([
    ["a text to stop at", (text) => ({ messages: [user(text)], stop: ["###"] })],
    ["instructions without a question", (text) => ({ messages: [system(text)] })],
    ["a conversation that we opened", (text) => ({ messages: [greeting, user(text)] })],
    ["a temperature", (text) => ({ messages: [user(text)], temperature: 0, top_p: 0.9 })],
  ])("%s, whichever provider is failing", async (_name, params) => {
    const key = await createTeam();
    for (const name of await providers()) {
      const word = codeWord();
      const request = params(`Repeat this word and nothing else: ${word}`);
      const answer = await ask(key, { ...request, stream }, chaos(name));

      expect(answer.text.toLowerCase()).toContain(word);
    }
  });
});

test.each(bothWays)("the trace shows every attempt and its reason, $way", async ({ stream }) => {
  const key = await createTeam();
  const { name, model } = await findUsualProvider(key);
  const response = await chat(key, { messages: [user("Say hello")], stream }, chaos(name));
  await response.text();
  const trace = await findTrace(key, response.headers.get("x-request-id") ?? "");

  expect(trace.route).toBe(firstChoice.route);
  expect(trace.attempts.length).toBeGreaterThanOrEqual(2);
  expect(trace.attempts[0]).toEqual({
    provider: name,
    model,
    reason: firstChoice.reason,
    purpose: "answer",
    error: expect.stringMatching(/chaos/),
    duration_ms: expect.any(Number),
    cost_inr: 0,
    cost_estimated: false,
  });
  expect(trace.attempts.at(-1)).toMatchObject({
    provider: trace.provider,
    model: trace.model,
    reason: "fallback",
    error: null,
  });
  expect(trace.provider).not.toBe(name);
});

describe("a team's own routes", () => {
  const routes = (key: string, name = "", policy?: string) =>
    http(`/api/routes${name && `/${name}`}`, {
      method: policy ? "PUT" : "GET",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: policy && JSON.stringify({ policy }),
    });

  test.each(["cheapest", "fastest", "best-quality"])("can be %s", async (policy) => {
    const key = await createTeam();
    expect((await routes(key, "support-chat", policy)).status).toBe(200);
    const params = { model: "support-chat", messages: [user("Say hello")] };
    const response = await chat(key, params);
    expect(response.status).toBe(200);
    const trace = await findTrace(key, response.headers.get("x-request-id") ?? "");

    expect(trace).toMatchObject({ route: "support-chat", requested_model: "support-chat" });
    expect(trace.attempts[0].reason).toBe(policy);
  });

  test("replace the default for every name we don't know", async () => {
    const key = await createTeam();
    await routes(key, "default", "best-quality");
    const response = await chat(key, { model: "banana", messages: [user("Say hello")] });
    const trace = await findTrace(key, response.headers.get("x-request-id") ?? "");

    expect(trace.route).toBe("default");
    expect(trace.attempts[0].reason).toBe("best-quality");
  });

  test("don't change another team's", async () => {
    const [mine, theirs] = [await createTeam(), await createTeam()];
    await routes(mine, "default", "fastest");

    expect(await (await routes(theirs)).json()).toEqual({
      routes: [{ name: "default", policy: "cheapest" }],
    });
    expect((await routes("not-a-key", "default", "fastest")).status).toBe(401);
  });
});

test("a burst with a failing provider succeeds", async () => {
  const key = await createTeam();
  const [name = ""] = await providers();
  await Promise.all(Array.from({ length: 10 }, () => answerQuestion(key, true, chaos(name))));
});

test.each(["fail-provider=nobody", "fail-provider=", "nonsense"])(
  "a chaos header with %j is harmless",
  async (value) => {
    await answerQuestion(await createTeam(), false, { "x-tomato-chaos": value });
  },
);
