import { connect, migrate } from "@tomato/db";
import { startStack } from "./stack.ts";

const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error("Copy .env.example to .env first");

const db = connect(DATABASE_URL);
await migrate(db);
const { url } = await startStack(db, { port: 3000, logger: true });
console.log(`Tomato runs on ${url}, with the fake LLM. Press Ctrl+C to stop.`);
