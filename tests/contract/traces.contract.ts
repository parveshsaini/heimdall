import { expect, test, vi } from "vitest";
import { chat, codeWord, createTeam, defaults, http, user } from "./client.ts";
import { bothWays } from "./scenarios.ts";

function lookUp(key: string, id: string) {
  return http(`/api/traces/${id}`, { headers: { authorization: `Bearer ${key}` } });
}

/** Waits a little, because a request is recorded after its reply. */
async function findTrace(key: string, id: string) {
  return vi.waitFor(
    async () => {
      const response = await lookUp(key, id);
      expect(response.status, "a request can be looked up within a few seconds").toBe(200);
      return response.json();
    },
    { timeout: 5000, interval: 100 },
  );
}

/** Sends a request to its end, and returns its ID and what came back. */
async function send(key: string, params: Record<string, unknown> | string) {
  const response = await chat(key, params);
  const id = response.headers.get("x-request-id") ?? "";
  expect(id).toMatch(/\S/);
  return { id, status: response.status, reply: await response.text() };
}

test.each(bothWays)("shows who answered and how it went, $way", async ({ stream }) => {
  const key = await createTeam();
  const word = codeWord();
  const messages = [user(`Repeat this word and nothing else: ${word}`)];
  const { id, status, reply } = await send(key, { messages, stream });
  expect(status).toBe(200);
  expect(reply.toLowerCase()).toContain(word);
  const trace = await findTrace(key, id);

  expect(trace).toMatchObject({
    id,
    requested_model: defaults.model,
    provider: expect.stringMatching(/\S/),
    model: expect.stringMatching(/\S/),
    stream,
    status: 200,
    error: null,
  });
  expect(Math.abs(Date.now() - Date.parse(trace.started_at))).toBeLessThan(60_000);
  // Counted even if the caller didn't ask for them.
  expect(trace.prompt_tokens).toBeGreaterThan(0);
  expect(trace.completion_tokens).toBeGreaterThan(0);
  expect(trace.duration_ms).toBeGreaterThan(0);
  if (stream) {
    expect(trace.first_token_ms).toBeGreaterThan(0);
    expect(trace.first_token_ms).toBeLessThanOrEqual(trace.duration_ms);
  } else {
    expect(trace.first_token_ms).toBeNull();
  }
  expect(JSON.stringify(trace).toLowerCase()).not.toContain(word);
});

test("the ID inside the reply finds it too", async () => {
  const key = await createTeam();
  const { id, reply } = await send(key, "Say hello");

  expect((await findTrace(key, JSON.parse(reply).id)).id).toBe(id);
});

test("a refused request is recorded as well", async () => {
  const key = await createTeam();
  const { id, status } = await send(key, { messages: [] });
  expect(status).toBe(400);

  expect(await findTrace(key, id)).toMatchObject({ status: 400, provider: null, model: null });
});

test("only the team that sent a request can see it", async () => {
  const key = await createTeam();
  const { id } = await send(key, "Say hello");
  await findTrace(key, id);

  expect((await lookUp(await createTeam(), id)).status).toBe(404);
  expect((await lookUp("not-a-key", id)).status).toBe(401);
  expect((await http(`/api/traces/${id}`)).status).toBe(401);
});

test.each(["00000000-0000-4000-8000-000000000000", "nonsense", "%00"])(
  "an ID that nobody has gets a 404: %s",
  async (id) => {
    expect((await lookUp(await createTeam(), id)).status).toBe(404);
  },
);
