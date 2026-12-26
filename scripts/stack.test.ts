import { setTimeout as sleep } from "node:timers/promises";
import { createTestDatabase } from "@tomato/db/testing";
import { createTestQueue } from "@tomato/shared/testing";
import { expect, test, vi } from "vitest";
import { startStack } from "./stack.ts";

// Every service starts for this one, while other tests keep the computer busy.
const timeout = 30_000;

test("no personal data stays in the database, in Redis or in the log", { timeout }, async () => {
  // All made up. The name and the PAN appear nowhere else.
  const secrets = "98765 43210, zubeda@example.com, 2345 6789 0123 and ZUBPE1234F";
  const leaked = /98765.{0,3}43210|zubeda|2345.{0,3}6789|zubpe/i;
  const written = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const errors = vi.spyOn(console, "error").mockReturnValue();
  const [database, queue] = await Promise.all([createTestDatabase(), createTestQueue()]);
  // Everything that this run writes to Redis, also what is deleted a moment later. Other tests write
  // there at the same time.
  const watcher = await queue.redis.duplicate().connect();
  const commands: string[] = [];
  await watcher.monitor((command) => {
    if (command.includes(queue.address.name)) commands.push(command);
  });
  const stack = await startStack(database.db, { queue: queue.address, logger: true });

  const team = await fetch(`${stack.url}/api/eval/team`, {
    method: "POST",
    body: JSON.stringify({ blocked_topics: [secrets] }),
  });
  const headers = { authorization: `Bearer ${(await team.json()).api_key}` };
  const chat = (fields: object) =>
    fetch(`${stack.url}/v1/chat/completions?about=${encodeURIComponent(secrets)}`, {
      method: "POST",
      headers: { ...headers, "x-tomato-chaos": `fail-provider=${secrets.replace(/[^ -~]/g, "")}` },
      body: JSON.stringify({ messages: [{ role: "user", content: secrets }], ...fields }),
    }).then((response) => response.text());

  const model = secrets;
  const replies = [
    await chat({ model }),
    await chat({ model, stream: true }),
    // The provider first checks the topic, and then refuses, fails or breaks off.
    await chat({
      model,
      messages: [{ role: "user", content: `[mock ok,400 refused] ${secrets}` }],
    }),
    await chat({ model, messages: [{ role: "user", content: `[mock ok,500 failed] ${secrets}` }] }),
    await chat({
      ...{ model, stream: true },
      messages: [{ role: "user", content: `[mock ok,drop-midway broken] ${secrets}` }],
    }),
  ];
  // Mistakes of the caller, whose replies may quote them.
  await chat({ model, messages: secrets });
  await fetch(`${stack.url}/v1/${secrets}`, { headers });
  await fetch(`${stack.url}/api/routes/${secrets}`, {
    ...{ method: "PUT", headers },
    body: JSON.stringify({ policy: "fastest" }),
  });
  await fetch(`${stack.url}/api/routes/ZUBPE1234F`, {
    ...{ method: "PUT", headers },
    body: JSON.stringify({ policy: "fastest" }),
  });

  /** Every row of every table, as text. */
  const rows = async () => {
    const { $client: postgres } = database.db;
    const tables = await postgres.query(
      "SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname = 'public'",
    );
    const all = await Promise.all(
      tables.rows.map(({ name }) => postgres.query(`SELECT t::text AS row FROM ${name} t`)),
    );
    return all.flatMap(({ rows }) => rows.map(({ row }) => row as string));
  };
  // The team and the five requests that reached a provider, or we would search in nothing.
  await vi.waitFor(async () => {
    const found = (await rows()).filter((row) => row.includes("[PHONE], [EMAIL], [AADHAAR]"));
    expect(found.length).toBe(6);
  }, 15_000);
  await sleep(100);
  const log = [...written.mock.calls, ...errors.mock.calls].join("\n");
  const stored = [...(await rows()), ...commands, log];

  expect(replies.join()).toContain("[PHONE], [EMAIL], [AADHAAR] and [PAN]");
  expect(replies.filter((reply) => leaked.test(reply))).toEqual([]);
  expect(commands.some((command) => command.includes("[PHONE], [EMAIL]"))).toBe(true);
  expect(log).toContain("incoming request");
  expect(stored.filter((text) => leaked.test(text))).toEqual([]);

  watcher.destroy();
  await stack.close();
  await Promise.all([database.drop(), queue.drop()]);
});
