import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createTestDatabase } from "@tomato/db/testing";
import { startVitest } from "vitest/node";
import { createMockProvider } from "../../apps/mock-provider/src/server.ts";
import { startStack } from "../../scripts/stack.ts";
import { ScoreReporter } from "./score.ts";

const [target, ...areas] = process.argv.slice(2);
if (!target) {
  console.error("Usage: pnpm contract <url | local | fake | openai> [area...]");
  process.exit(2);
}

if (target === "openai") {
  // Checks the tests themselves: if OpenAI fails one, the test is wrong.
  if (!process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY in .env");
  await run("https://api.openai.com", ["gateway"], {
    CONTRACT_KEY: process.env.OPENAI_API_KEY,
    // This model accepts tools only with reasoning switched off.
    CONTRACT_PARAMS: JSON.stringify({ model: "gpt-6-luna", reasoning_effort: "none" }),
  });
} else if (target === "fake") {
  const key = randomUUID();
  const server = createMockProvider(key);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as AddressInfo;
  await run(`http://127.0.0.1:${port}`, ["gateway"], { CONTRACT_KEY: key });
  server.close();
  server.closeAllConnections();
} else if (target === "local") {
  // Everything in this repo, with the fake LLM and a database that is deleted afterwards.
  const database = await createTestDatabase();
  const stack = await startStack(database.db);
  await run(stack.url, areas);
  await stack.close();
  await database.drop();
} else {
  await run(target.replace(/\/+$/, "").replace(/\/v1$/, ""), areas);
}

async function run(url: string, areas: string[], env: Record<string, string> = {}) {
  // Without this, a wrong address would look like a gateway that fails every test.
  try {
    await fetch(url);
  } catch {
    console.error(`Nothing answers at ${url}`);
    process.exit(2);
  }

  Object.assign(process.env, { CONTRACT_URL: url, ...env });
  const vitest = await startVitest(areas, {
    config: `${import.meta.dirname}/vitest.config.ts`,
    watch: false,
    reporters: ["default", new ScoreReporter()],
  });
  await vitest.close();
}
