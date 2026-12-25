import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import { chatRequest } from "./chat-request.ts";
import { ApiError, ProviderError } from "./errors.ts";
import { type Chunk, join, stream } from "./provider.ts";

const provider = { name: "fake", url: "http://provider/v1", apiKey: "secret", model: "fake-1" };
const limits = { caller: new AbortController().signal, toBegin: 1000, toContinue: 1000 };
const counting = /^one two three .* eleven twelve\s*$/i;

afterEach(() => vi.restoreAllMocks());

/** What a real provider sent once. recordings/record.ts asks them again. */
function recording(name: string) {
  return readFile(`${import.meta.dirname}/../recordings/${name}.txt`, "utf8");
}

function replyWith(body: string, status = 200) {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, { status }));
}

const request = (fields: object = {}) =>
  chatRequest.parse({ model: "auto", messages: [{ role: "user", content: "hello" }], ...fields });

async function wholeAnswer(fields?: object) {
  const { choices, usage } = await join(stream(provider, request(fields), limits));
  return { ...choices[0], usage };
}

const allPieces = (fields?: object): Promise<Chunk[]> =>
  Array.fromAsync(stream(provider, request(fields), limits));

/** Puts streamed tool calls together by their number, as every client does. */
function joinCalls(pieces: Chunk[]) {
  const calls: { id?: string; name?: string; arguments: string }[] = [];
  for (const part of pieces.flatMap((piece) => piece.choices[0]?.delta.tool_calls ?? [])) {
    const index = part.index ?? Number.NaN;
    calls[index] ??= { id: part.id, name: part.function?.name, arguments: "" };
    calls[index].arguments += part.function?.arguments ?? "";
  }
  return calls;
}

/** The last counts in a recording. Gemini repeats them in every piece. */
function countsIn(recorded: string) {
  const counts = [...recorded.matchAll(/^data: (\{.*"usage":\{.*)$/gm)].at(-1)?.[1] ?? "";
  return JSON.parse(counts).usage;
}

const reasonsIn = (pieces: Chunk[]) =>
  pieces.map((piece) => piece.choices[0]?.finish_reason).filter(Boolean);

describe.each(["openai", "gemini"])("a real reply from %s", (name) => {
  test("an answer in one piece, with the provider's own token counts", async () => {
    const recorded = await recording(`${name}/answer`);
    replyWith(recorded);
    const { message, finish_reason, usage } = await wholeAnswer();

    expect(message).toEqual({
      role: "assistant",
      content: expect.stringMatching(counting),
      refusal: null,
    });
    expect(finish_reason).toBe("stop");
    expect(usage).toEqual(countsIn(recorded));
  });

  test("a streamed answer, with the token counts once and at the end", async () => {
    const recorded = await recording(`${name}/answer`);
    replyWith(recorded);
    const pieces = await allPieces();

    expect(pieces.map((piece) => piece.choices[0]?.delta.content ?? "").join("")).toMatch(counting);
    expect(reasonsIn(pieces)).toEqual(["stop"]);
    // OpenAI's Python library adds up what it gets. Twice would become "assistantassistant".
    const roles = pieces.map((piece) => piece.choices[0]?.delta.role);
    expect(roles).toEqual(["assistant", ...roles.slice(1).map(() => undefined)]);

    expect(pieces.at(-1)).toEqual({ choices: [], usage: countsIn(recorded) });
    for (const piece of pieces.slice(0, -1)) expect(piece).not.toHaveProperty("usage");
  });

  test("two tool calls in one piece", async () => {
    replyWith(await recording(`${name}/two-tools`));
    const { message, finish_reason } = await wholeAnswer();

    expect(finish_reason).toBe("tool_calls");
    expect(message?.content).toBeNull();
    expect(message?.tool_calls).toEqual(
      ["get_weather", "get_time"].map((name) => ({
        id: expect.stringMatching(/\S/),
        type: "function",
        function: { name, arguments: expect.stringMatching(/"Mumbai"/) },
      })),
    );
  });

  test("two streamed tool calls stay apart", async () => {
    replyWith(await recording(`${name}/two-tools`));
    const pieces = await allPieces();
    const calls = joinCalls(pieces);

    expect(reasonsIn(pieces)).toEqual(["tool_calls"]);
    expect(calls.map((call) => call.name)).toEqual(["get_weather", "get_time"]);
    expect(new Set(calls.map((call) => call.id)).size).toBe(2);
    for (const call of calls) expect(JSON.parse(call.arguments)).toEqual({ city: "Mumbai" });
  });

  test("two tool calls become one when the caller asked for one at a time", async () => {
    const oneAtATime = { parallel_tool_calls: false };
    replyWith(await recording(`${name}/two-tools`));
    const { message } = await wholeAnswer(oneAtATime);
    replyWith(await recording(`${name}/two-tools`));
    const streamed = joinCalls(await allPieces(oneAtATime));

    expect(message?.tool_calls?.map((call) => call.function.name)).toEqual(["get_weather"]);
    expect(streamed.map((call) => call.name)).toEqual(["get_weather"]);
  });

  test("its opinion that the request is wrong reaches the caller", async () => {
    replyWith(await recording(`${name}/wrong-request`), 400);
    const error = await wholeAnswer().catch((error) => error);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400, message: expect.stringContaining("banana") });
    // Gemini puts the number 400 here, where clients expect text.
    expect(error.code).toBeNull();
  });

  test("a wrong key is our fault, not the caller's", async () => {
    replyWith(await recording(`${name}/wrong-key`), name === "gemini" ? 400 : 401);

    const error = await wholeAnswer().catch((error) => error);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.message).toMatch(/refused our key|status 401/);
  });
});

describe("a tool call in the conversation", () => {
  const messages = [
    { role: "user", content: "Is it raining?" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "1", type: "function", function: { name: "look", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "1", content: "yes" },
  ];

  async function sentTo(name: string) {
    replyWith(await recording("openai/answer"));
    await join(stream({ ...provider, name }, request({ messages }), limits));
    return JSON.parse(String(vi.mocked(fetch).mock.lastCall?.[1]?.body)).messages;
  }

  test("carries the signature that Gemini insists on", async () => {
    const [question, call, result] = await sentTo("gemini");

    expect(call.tool_calls).toEqual([
      {
        ...messages[1]?.tool_calls?.[0],
        extra_content: { google: { thought_signature: "skip_thought_signature_validator" } },
      },
    ]);
    expect([question, result]).toEqual([messages[0], messages[2]]);
  });

  test("goes to OpenAI as it is", async () => {
    expect(await sentTo("openai")).toEqual(messages);
  });
});

describe("replies we know of but can't cause", () => {
  const reply = (finish_reason: string, message: object = {}) =>
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { role: "assistant", ...message }, finish_reason }],
    })}\n\n`;

  test("Gemini adds the cause to a reply that its filter stopped", async () => {
    replyWith(reply("content_filter: RECITATION", { content: "It was the" }));

    expect(await wholeAnswer()).toMatchObject({ finish_reason: "content_filter" });
  });

  test("Gemini broke its own tool call, so there is no answer", async () => {
    replyWith(reply("function_call_filter: MALFORMED_FUNCTION_CALL"));

    await expect(wholeAnswer()).rejects.toThrow(ProviderError);
  });

  test("another wording for a wrong Gemini key", async () => {
    replyWith('[{"error":{"code":400,"message":"Invalid Auth key.","status":"X"}}]', 400);

    await expect(wholeAnswer()).rejects.toThrow("fake refused our key");
  });
});
