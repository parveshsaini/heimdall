// Asks each real model about messages that we have judged ourselves, and prints where they disagree.
// Run `pnpm --filter @tomato/gateway score-topics` after changing a model or what we ask it. It needs
// the keys in .env, and costs about a cent.
import { readFile } from "node:fs/promises";
import { chatRequest } from "../src/chat-request.ts";
import { costOf, newMeter } from "../src/cost.ts";
import { stream } from "../src/provider.ts";
import { type RankedProvider, realProviders } from "../src/providers.ts";
import { askAboutTopics, readTopic } from "../src/topics.ts";

type Example = { topics: string[]; expect: "block" | "allow"; text?: string; messages?: object[] };

const file = process.argv[2] ?? `${import.meta.dirname}/messages.json`;
const examples: Example[] = JSON.parse(await readFile(file, "utf8"));

const reports = await Promise.all(realProviders(process.env).map(score));
console.log(reports.join("\n"));

async function score(provider: RankedProvider) {
  const wrong: string[] = [];
  const times: number[] = [];
  let microInr = 0;
  const waiting = [...examples];
  async function work() {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const { topics, expect, text, messages = [{ role: "user", content: text }] } = next;
      const question = askAboutTopics(chatRequest.parse({ model: "auto", messages }), topics);
      const limits = { caller: new AbortController().signal, toBegin: 30_000, toContinue: 30_000 };
      const meter = newMeter();
      const start = performance.now();
      const verdict = await readTopic(stream(provider, question, limits, meter), topics).then(
        (topic) => (topic === undefined ? "allow" : "block"),
        (error) => error.message,
      );
      times.push(performance.now() - start);
      microInr += costOf(meter, provider, question, 93).costMicroInr;
      const { content } = messages.at(-1) as { content: string };
      if (verdict !== expect)
        wrong.push(`  ${verdict}, not ${expect}, under ${topics}: ${content}`);
    }
  }
  await Promise.all(Array.from({ length: 5 }, work));

  times.sort((a, b) => a - b);
  const at = (part: number) => Math.round(times[Math.floor(times.length * part)] ?? 0);
  const right = `${examples.length - wrong.length} of ${examples.length} right`;
  const money = `₹${(microInr / 1e6 / examples.length).toFixed(4)} each`;
  const time = `${at(0.5)} ms, and ${at(0.95)} ms for the slowest 5%`;
  return [`${provider.name}: ${right}, ${money}, ${time}`, ...wrong].join("\n");
}
