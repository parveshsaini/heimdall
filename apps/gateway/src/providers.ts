import type { providers as names } from "@tomato/shared/providers";
import { prettifyError, z } from "zod";
import type { Provider } from "./provider.ts";

/** What a policy needs to know about a provider. */
export type RankedProvider = Provider & {
  /** Dollars per million tokens. */
  price: { input: number; output: number };
  /** Higher is better. */
  quality: number;
};

type Known = Omit<RankedProvider, "apiKey"> & {
  /** As the chaos header and the list of providers call it. */
  name: (typeof names)[number];
};

const openai: Known = {
  name: "openai",
  url: "https://api.openai.com/v1",
  model: "gpt-6-luna",
  price: { input: 0.1, output: 0.5 },
  quality: 1,
};

const gemini: Known = {
  name: "gemini",
  url: "https://generativelanguage.googleapis.com/v1beta/openai",
  // The cheaper gemini-2.5-flash-lite often answers a tool's result with nothing at all.
  model: "gemini-3.5-flash-lite",
  price: { input: 0.3, output: 2.5 },
  // Set by hand from public comparisons, until we have scores of our own.
  quality: 2,
};

const required = z.string().min(1);

/** Uses the fake LLM alone when its address is set, so that it never answers beside a real one. */
export function readProviders(env: NodeJS.ProcessEnv): RankedProvider[] {
  if (!env.MOCK_PROVIDER_URL) return realProviders(env);
  const fake = read(z.object({ MOCK_PROVIDER_URL: z.url(), MOCK_API_KEY: required }), env);
  return fakeProviders(fake.MOCK_PROVIDER_URL, fake.MOCK_API_KEY);
}

export function realProviders(env: NodeJS.ProcessEnv): RankedProvider[] {
  const keys = read(z.object({ OPENAI_API_KEY: required, GEMINI_API_KEY: required }), env);
  return [
    { ...openai, apiKey: keys.OPENAI_API_KEY },
    { ...gemini, apiKey: keys.GEMINI_API_KEY },
  ];
}

/** The fake LLM in the place of every provider. The models' names say that it isn't the real one. */
export function fakeProviders(url: string, apiKey: string): RankedProvider[] {
  return [openai, gemini].map((known) => ({ ...known, url, apiKey, model: `mock-${known.model}` }));
}

function read<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv): T {
  const { success, data, error } = schema.safeParse(env);
  if (!success) throw new Error(prettifyError(error));
  return data;
}
