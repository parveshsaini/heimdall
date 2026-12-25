import { describe, expect, test } from "vitest";
import { chatRequest } from "./chat-request.ts";
import { readClaude, toClaude } from "./claude.ts";

const hello = { role: "user", content: "hello" };
const call = (id: string, args: string) => ({
  id,
  type: "function",
  function: { name: "look", arguments: args },
});

/** What Claude would receive, as JSON, so that a field without a value is gone. */
function sent(fields: object = {}) {
  const request = chatRequest.parse({ model: "auto", messages: [hello], ...fields });
  return JSON.parse(JSON.stringify(toClaude(request, "claude-1")));
}

test("a plain question", () => {
  expect(sent()).toEqual({
    model: "claude-1",
    max_tokens: 128_000,
    thinking: { type: "disabled" },
    system: "",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    stream: true,
  });
});

test("the settings it refuses are left out", () => {
  const settings = { temperature: 0, top_p: 0.5, stream_options: { include_usage: true }, n: 1 };

  expect(sent(settings)).toEqual(sent());
});

test.each([
  [20, 20],
  // More than it can write, so the most it can.
  [1_000_000, 128_000],
])("a limit of %i tokens becomes %i", (max_tokens, limit) => {
  expect(sent({ max_tokens }).max_tokens).toBe(limit);
});

test.each([
  ["###", ["###"]],
  [
    ["a", "b"],
    ["a", "b"],
  ],
])("stop %j becomes a list", (stop, stop_sequences) => {
  expect(sent({ stop })).toMatchObject({ stop_sequences });
});

describe("the conversation", () => {
  test("has its instructions apart from the messages, wherever they stood", () => {
    const { system, messages } = sent({
      messages: [
        { role: "system", content: "Be brief" },
        hello,
        { role: "assistant", content: "hi" },
        { role: "developer", content: [{ type: "text", text: "Speak Hindi" }] },
        hello,
      ],
    });

    expect(system).toBe("Be brief\n\nSpeak Hindi");
    expect(messages.map(({ role }: { role: string }) => role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
  });

  test("shows its tool calls and their results", () => {
    const { messages } = sent({
      messages: [
        hello,
        {
          role: "assistant",
          content: "One moment",
          tool_calls: [call("a", '{"n":1}'), call("b", "{}")],
        },
        { role: "tool", tool_call_id: "a", content: "one" },
        { role: "tool", tool_call_id: "b", content: [{ type: "text", text: "two" }] },
      ],
    });
    const result = (tool_use_id: string, text: string) => ({
      role: "user",
      content: [{ type: "tool_result", tool_use_id, content: [{ type: "text", text }] }],
    });

    expect(messages.slice(1)).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "One moment" },
          { type: "tool_use", id: "a", name: "look", input: { n: 1 } },
          { type: "tool_use", id: "b", name: "look", input: {} },
        ],
      },
      result("a", "one"),
      result("b", "two"),
    ]);
  });

  test.each([null, "", " \n", [{ type: "text", text: "" }]])(
    "leaves out empty text, which it refuses: %j",
    (content) => {
      const { messages } = sent({
        messages: [
          hello,
          { role: "assistant", content, tool_calls: [call("a", "{}")] },
          { role: "tool", tool_call_id: "a", content: "" },
        ],
      });

      expect(messages[1].content).toEqual([{ type: "tool_use", id: "a", name: "look", input: {} }]);
      expect(messages[2].content[0].content).toEqual([]);
    },
  );

  test("may use IDs that it wouldn't take", () => {
    const { messages } = sent({
      messages: [
        hello,
        { role: "assistant", content: null, tool_calls: [call("functions.look:0", "{}")] },
        { role: "tool", tool_call_id: "functions.look:0", content: "one" },
      ],
    });

    expect(messages[1].content[0].id).toBe("functions_look_0");
    expect(messages[2].content[0].tool_use_id).toBe("functions_look_0");
  });

  // A model writes these itself, so they can be wrong, and an error would end the conversation.
  test.each([
    ["", {}],
    ['{"city": "Mum', { invalid_json: '{"city": "Mum' }],
    ["[1]", { invalid_json: "[1]" }],
    ["null", { invalid_json: "null" }],
  ])("may hold the arguments %j", (args, input) => {
    const { messages } = sent({
      messages: [hello, { role: "assistant", content: null, tool_calls: [call("a", args)] }],
    });

    expect(messages[1].content[0].input).toEqual(input);
  });
});

describe("tools", () => {
  const parameters = { type: "object", properties: { city: { type: "string" } } };
  const tools = [
    { type: "function", function: { name: "f", description: "Does it", strict: true, parameters } },
    { type: "function", function: { name: "g" } },
  ];

  test("keep their description and their schema", () => {
    expect(sent({ tools }).tools).toEqual([
      { name: "f", description: "Does it", strict: true, input_schema: parameters },
      { name: "g", input_schema: { type: "object" } },
    ]);
  });

  test.each([
    ["none", { type: "none" }],
    ["auto", { type: "auto" }],
    ["required", { type: "any" }],
    [
      { type: "function", function: { name: "f" } },
      { type: "tool", name: "f" },
    ],
  ])("the choice %j", (tool_choice, expected) => {
    expect(sent({ tools, tool_choice }).tool_choice).toEqual(expected);
  });
});

describe("JSON", () => {
  const schema = { type: "object", properties: {}, additionalProperties: false };
  const withSchema = { type: "json_schema", json_schema: { name: "x", strict: true, schema } };
  const tools = [{ type: "function", function: { name: "f" } }];

  test("with a schema uses its own setting for that", () => {
    const { output_config, system } = sent({ response_format: withSchema });

    expect(output_config).toEqual({ format: { type: "json_schema", schema } });
    expect(system).toBe("");
  });

  test("without a schema is asked for in words, because it has no setting for that", () => {
    const messages = [{ role: "system", content: "Be brief" }, hello];
    const { output_config, system } = sent({ messages, response_format: { type: "json_object" } });

    expect(output_config).toBeUndefined();
    expect(system).toMatch(/^Be brief\n\n.*JSON object and nothing else/);
  });

  test.each([withSchema, { type: "json_object" }])(
    "doesn't keep it from calling tools: %j",
    (response_format) => {
      expect(sent({ response_format, tools }).system).toMatch(
        /When you need a tool, call it first/,
      );
    },
  );

  test("isn't mentioned to those who want text", () => {
    expect(sent({ response_format: { type: "text" }, tools })).toMatchObject({ system: "" });
  });
});

describe("events that a recording doesn't have", () => {
  const start = (type: string, more: object = {}) => ({
    type: "content_block_start",
    content_block: { type, ...more },
  });
  const read = (...events: object[]) => {
    const reader = readClaude();
    return events.map((event) => reader(event));
  };

  test("a tool without arguments gets an empty object, because callers read it as JSON", () => {
    const pieces = read(
      start("text", { text: "" }),
      { type: "content_block_stop" },
      start("tool_use", { id: "a", name: "ping" }),
      { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "" } },
      { type: "content_block_stop" },
      start("tool_use", { id: "b", name: "look" }),
      { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"a":1}' } },
      { type: "content_block_stop" },
    );
    const parts = pieces.flatMap(({ choices }) => choices[0]?.delta.tool_calls ?? []);
    const writtenFor = (call: number) =>
      parts.map((part) => (part.index === call ? part.function?.arguments : "")).join("");

    expect([writtenFor(0), writtenFor(1)]).toEqual(["{}", '{"a":1}']);
  });

  test("token counts may come in two parts, and the last of each counts", () => {
    const pieces = read(
      { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    );

    expect(pieces.at(-1)).toMatchObject({
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  });

  test.each([
    ["end_turn", "stop"],
    ["stop_sequence", "stop"],
    ["max_tokens", "length"],
    ["model_context_window_exceeded", "length"],
    ["tool_use", "tool_calls"],
    ["refusal", "content_filter"],
  ])("the end %s is called %s", (stop_reason, finish_reason) => {
    const [piece] = read({ type: "message_delta", delta: { stop_reason } });

    expect(piece?.choices[0]?.finish_reason).toBe(finish_reason);
  });

  test.each([
    { type: "ping" },
    { type: "message_stop" },
    { type: "something_new", delta: { type: "something_new" } },
    start("thinking", { thinking: "" }),
    { type: "content_block_delta", delta: { type: "signature_delta", signature: "x" } },
  ])("%j says nothing", (event) => {
    expect(read(event)).toEqual([{ choices: [] }]);
  });

  test("an error is a failure that may pass, and is never quoted", () => {
    const error = { type: "overloaded_error", message: "Overloaded by Asha" };

    expect(() => read({ type: "error", error })).toThrow(
      expect.objectContaining({ message: "broke off with overloaded_error", mayPass: true }),
    );
  });
});
