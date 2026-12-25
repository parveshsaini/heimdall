import { connect, migrate } from "@tomato/db";
import { realProviders } from "../apps/gateway/src/providers.ts";
import { startStack } from "./stack.ts";

const { DATABASE_URL, REDIS_URL } = process.env;
if (!DATABASE_URL || !REDIS_URL) {
  throw new Error("Set DATABASE_URL and REDIS_URL in .env, as in .env.example");
}

const db = connect(DATABASE_URL);
await migrate(db);
const real = process.argv[2] === "real";
const providers = real ? realProviders(process.env) : undefined;
const { url } = await startStack(db, {
  queue: { url: REDIS_URL },
  port: 3000,
  logger: true,
  providers,
});
const llm = real ? "OpenAI, Gemini and Claude, which cost money" : "the fake LLM";
console.log(`Tomato runs on ${url}, with ${llm}. Press Ctrl+C to stop.`);
