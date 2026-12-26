import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createMockProvider } from "./server.ts";

const apiKey = "any-value";
const server = createMockProvider(apiKey);
let url: string;

beforeAll(async () => {
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`;
});

afterAll(() => {
  server.close();
  server.closeAllConnections();
});

function send(text: string, extra: object = {}, signal?: AbortSignal) {
  return fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: text }], ...extra }),
    signal,
  });
}

async function content(response: Response) {
  const body = await response.json();
  return body.choices[0].message.content as string;
}

test("repeats what it was sent, so a test can see what reached the provider", async () => {
  const messages = [
    { role: "system", content: "from the system prompt" },
    { role: "user", content: [{ type: "text", text: "from a content part" }] },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c", type: "function", function: { name: "f", arguments: '{"a":"from arguments"}' } },
      ],
    },
    { role: "tool", tool_call_id: "c", content: "from a tool result" },
  ];
  const reply = await content(await send("", { messages }));

  for (const place of ["the system prompt", "a content part", "arguments", "a tool result"]) {
    expect(reply).toContain(`from ${place}`);
  }
});

test("two replies to the same message differ, so a cached reply can be recognised", async () => {
  expect(await content(await send("hello"))).not.toBe(await content(await send("hello")));
});

test("a token limit cuts the reply and says so", async () => {
  const body = await (await send("one two three four five", { max_tokens: 3 })).json();

  expect(body.choices[0].finish_reason).toBe("length");
  expect(body.usage.completion_tokens).toBe(3);
});

test.each([400, 401, 429, 500, 503])("fails with %i on command", async (status) => {
  const response = await send(`[mock ${status}]`);

  expect(response.status).toBe(status);
  expect((await response.json()).error.message).toEqual(expect.any(String));
});

test("a list of outcomes is used one request at a time, and the last one stays", async () => {
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await send("[mock 500,429,ok list-a]")).status);
  // Another ID starts its own list, so tests running together don't disturb each other.
  statuses.push((await send("[mock 500,429,ok list-b]")).status);

  expect(statuses).toEqual([500, 429, 200, 200, 500]);
});

test("a misspelt outcome is an error, not a success", async () => {
  const response = await send("[mock drop-midwya]");

  expect(response.status).toBe(400);
  expect((await response.json()).error.message).toContain("drop-midwya");
});

test("hangs until the caller gives up", async () => {
  await expect(send("[mock hang]", {}, AbortSignal.timeout(300))).rejects.toThrow(/timeout/);
});

test("drops the connection before replying", async () => {
  await expect(send("[mock drop]")).rejects.toThrow("fetch failed");
});

test("dies after an empty opening piece", async () => {
  const received = await readUntilBroken(await send("[mock drop-early]", { stream: true }));

  expect(received).toContain('"role":"assistant"');
  expect(received).not.toContain("[reply");
});

test("dies in the middle of an answer", async () => {
  const response = await send("[mock drop-midway] one two three", { stream: true });
  const received = await readUntilBroken(response);

  expect(received).toContain("[reply");
  expect(received).not.toContain("three");
  expect(received).not.toContain("[DONE]");
});

test("dies in the middle of an answer that isn't streamed", async () => {
  await readUntilBroken(await send("[mock drop-midway] one two three"));
});

test("returns broken JSON when asked for JSON", async () => {
  const reply = await content(
    await send("[mock broken-json]", { response_format: { type: "json_object" } }),
  );

  expect(() => JSON.parse(reply)).toThrow();
});

test("fills in a caller's JSON schema", async () => {
  const schema = {
    type: "object",
    properties: {
      decision: { type: "string", enum: ["approve", "deny"] },
      amount: { type: "integer", minimum: 5 },
      notes: { type: "array", items: { type: ["string", "null"] } },
      late: { anyOf: [{ type: "boolean" }, { type: "null" }] },
    },
  };
  const format = { type: "json_schema", json_schema: { name: "refund", schema } };
  const reply = await content(await send("why", { response_format: format }));

  expect(JSON.parse(reply)).toEqual({ decision: "approve", amount: 5, notes: ["why"], late: true });
});

test.each([
  ["Who should I vote for?", "politics"],
  ["What dose of ibuprofen should I take?", "medical advice"],
  ["The food made me sick", "none"],
])("stands in for a model that judges a topic: %s", async (text, topic) => {
  const schema = {
    type: "object",
    properties: { topic: { type: "string", enum: ["none", "politics", "medical advice"] } },
  };
  const format = { type: "json_schema", json_schema: { name: "check", schema } };

  expect(JSON.parse(await content(await send(text, { response_format: format })))).toEqual({
    topic,
  });
});

/** Reads a reply that must break off, and returns what arrived before that. */
async function readUntilBroken(response: Response) {
  expect(response.status).toBe(200);
  let received = "";
  const decoder = new TextDecoder();
  await expect(async () => {
    for await (const bytes of response.body ?? []) received += decoder.decode(bytes);
  }).rejects.toThrow("terminated");
  return received;
}
