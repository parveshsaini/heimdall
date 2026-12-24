// Asks the real providers just as the gateway does, and saves their raw replies for
// provider.test.ts. Run `pnpm --filter @tomato/gateway record` after changing a model or a request.
// It needs the keys in .env, and costs less than a cent.
import { mkdir, writeFile } from "node:fs/promises";
import { chatRequest } from "../src/chat-request.ts";
import { ask, type Provider } from "../src/provider.ts";
import { realProviders } from "../src/providers.ts";

const user = (content: string) => ({ role: "user", content });
const tool = (name: string, description: string) => ({
  type: "function",
  function: {
    name,
    description,
    parameters: {
      type: "object",
      properties: { city: { type: "string", description: "City name, in English" } },
      required: ["city"],
    },
  },
});

const answer = { messages: [user("Count from one to twelve in words, separated by spaces")] };
const twoTools = {
  messages: [user("Call both tools for Mumbai now: get_weather and get_time.")],
  tools: [tool("get_weather", "Get the weather in a city"), tool("get_time", "Get the local time")],
};
const wrongRequest = {
  ...answer,
  response_format: { type: "json_schema", json_schema: { name: "x", schema: { type: "banana" } } },
};

for (const provider of realProviders(process.env)) {
  await mkdir(`${import.meta.dirname}/${provider.name}`, { recursive: true });
  await record("answer", provider, answer);
  await record("answer-streamed", provider, { ...answer, stream: true });
  await record("two-tools", provider, twoTools);
  await record("two-tools-streamed", provider, { ...twoTools, stream: true });
  await record("wrong-request", provider, wrongRequest);
  await record("wrong-key", { ...provider, apiKey: "wrong" }, answer);
}

async function record(name: string, provider: Provider, fields: object) {
  const request = chatRequest.parse({ model: provider.model, ...fields });
  const response = await ask(provider, request, AbortSignal.timeout(30_000));
  // Only the body. The headers name our account.
  await writeFile(`${import.meta.dirname}/${provider.name}/${name}.txt`, await response.text());
  console.log(provider.name, name, response.status);
}
