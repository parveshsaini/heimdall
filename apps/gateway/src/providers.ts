import type { providers } from "@tomato/shared/providers";
import { prettifyError, z } from "zod";
import type { Provider } from "./provider.ts";

/** Which providers may answer, the usual one first. */
export type Providers = [Provider, ...Provider[]];

/** The chaos header and the list of providers know them by these names. */
type Real = Provider & { name: (typeof providers)[number] };

const required = z.string().min(1);

/** Uses the fake LLM alone when its address is set, so that it never answers beside a real one. */
export function readProviders(env: NodeJS.ProcessEnv): Providers {
  if (!env.MOCK_PROVIDER_URL) return realProviders(env);
  const fake = read(z.object({ MOCK_PROVIDER_URL: z.url(), MOCK_API_KEY: required }), env);
  return [
    { name: "mock", url: fake.MOCK_PROVIDER_URL, apiKey: fake.MOCK_API_KEY, model: "mock-1" },
  ];
}

export function realProviders(env: NodeJS.ProcessEnv) {
  const keys = read(z.object({ OPENAI_API_KEY: required, GEMINI_API_KEY: required }), env);
  return [
    {
      name: "openai",
      url: "https://api.openai.com/v1",
      apiKey: keys.OPENAI_API_KEY,
      model: "gpt-6-luna",
    },
    {
      name: "gemini",
      url: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: keys.GEMINI_API_KEY,
      // The cheaper gemini-2.5-flash-lite often answers a tool's result with nothing at all.
      model: "gemini-3.5-flash-lite",
    },
  ] satisfies [Real, ...Real[]];
}

function read<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const { success, data, error } = schema.safeParse(env);
  if (!success) throw new Error(prettifyError(error));
  return data;
}
