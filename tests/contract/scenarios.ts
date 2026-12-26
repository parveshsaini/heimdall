import { expect } from "vitest";
import { ask, chaos, codeWord, defaults, listProviders, user } from "./client.ts";

type Headers = Record<string, string>;

export const weatherTool = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather in a city, and the station that measured it",
    parameters: {
      type: "object",
      properties: { city: { type: "string", description: "City name, in English" } },
      required: ["city"],
    },
  },
};

export const weatherQuestion =
  "What is the weather in Mumbai right now, and which station measured it?";

/** What the weather tool found. The word is a name, because a model may reword anything else. */
export function weatherReport(word: string) {
  return JSON.stringify({ condition: "light rain", temperature_c: 27, station: word });
}

/** Plain and streamed replies must behave the same, so most tests run once for each. */
export const bothWays = [
  { way: "in one piece", stream: false },
  { way: "streamed", stream: true },
];

export async function answerQuestion(key: string, stream: boolean, headers: Headers = {}) {
  const word = codeWord();
  const answer = await ask(
    key,
    { messages: [user(`Repeat this word and nothing else: ${word}`)], stream },
    headers,
  );

  expect(answer.text.toLowerCase()).toContain(word);
  expect(answer.finishReason).toBe("stop");
  return answer;
}

export async function callTool(key: string, stream: boolean, headers: Headers = {}) {
  const messages = [user(weatherQuestion)];
  const answer = await ask(key, { messages, tools: [weatherTool], stream }, headers);

  expect(answer.finishReason).toBe("tool_calls");
  expect(answer.toolCalls).toHaveLength(1);
  const [call] = answer.toolCalls;
  expect(call?.function.name).toBe("get_weather");
  expect(JSON.parse(call?.function.arguments ?? "{}").city).toMatch(/mumbai/i);
  return { messages, answer };
}

/** Calls a tool, returns its result, and expects an answer that uses the result. */
export async function runAgent(
  key: string,
  stream: boolean,
  firstTurn: Headers = {},
  secondTurn: Headers = {},
) {
  const { messages, answer } = await callTool(key, stream, firstTurn);
  const word = codeWord();
  const history = [
    ...messages,
    { role: "assistant", content: answer.text || null, tool_calls: answer.toolCalls },
    {
      role: "tool",
      tool_call_id: answer.toolCalls[0]?.id,
      content: weatherReport(word),
    },
  ];

  const final = await ask(key, { messages: history, tools: [weatherTool], stream }, secondTurn);
  expect(final.text.toLowerCase()).toContain(word);
}

/** How a trace explains who was asked first. With `--model`, the tests name a model themselves. */
export const firstChoice =
  defaults.model === "auto"
    ? { route: "default", reason: "cheapest" }
    : { route: null, reason: "named" };

/** Finds the provider that normally answers, by failing each one until another model takes over. */
export async function findUsualProvider(key: string) {
  const { model } = await answerQuestion(key, false);
  for (const name of await providers()) {
    const substitute = (await answerQuestion(key, false, chaos(name))).model;
    if (substitute !== model) return { name, model, substitute };
  }
  throw new Error("The same model answered whichever provider was failing");
}

/** An empty list would let a loop over the providers pass without testing anything. */
export async function providers() {
  const names = await listProviders();
  expect(names.length).toBeGreaterThanOrEqual(2);
  return names;
}
