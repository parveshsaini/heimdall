import { connect, migrate } from "@tomato/db";
import { realProviders } from "../apps/gateway/src/providers.ts";
import { startStack } from "./stack.ts";

const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error("Copy .env.example to .env first");

const db = connect(DATABASE_URL);
await migrate(db);
const real = process.argv[2] === "real";
const providers = real ? realProviders(process.env) : undefined;
const { url } = await startStack(db, { port: 3000, logger: true, providers });
const llm = real ? "OpenAI and Gemini, which cost money" : "the fake LLM";
console.log(`Tomato runs on ${url}, with ${llm}. Press Ctrl+C to stop.`);
