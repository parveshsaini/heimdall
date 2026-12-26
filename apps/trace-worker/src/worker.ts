import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "@redis/client";
import { type Database, saveSpend, saveTraces } from "@tomato/db";
import { spend, spendQueue } from "@tomato/shared/spend-queue";
import { defaultName, type QueueAddress, trace } from "@tomato/shared/trace-queue";
import type { z } from "zod";

const group = "trace-worker";

type Options = {
  db: Database;
  queue: QueueAddress;
  /** Milliseconds until events that were taken but never finished are taken again. */
  retryAfter?: number;
};

/** What sets one queue apart from another. */
type Kind<Row> = {
  defaultName: string;
  /** The field of an event that holds the row, as JSON. */
  field: string;
  schema: z.ZodType<Row>;
  save: (db: Database, rows: Row[]) => Promise<void>;
  /** What the log says about a row that Postgres refuses. */
  describe: (row: Row) => string;
};

/** Moves traces from their queue to Postgres until it is closed. */
export const startTraceWorker = (options: Options) =>
  startWorker(options, {
    ...{ defaultName, field: "trace", schema: trace, save: saveTraces },
    describe: ({ id }) => `trace ${id}`,
  });

/** Does the same for the ledger. */
export const startSpendWorker = (options: Options) =>
  startWorker(options, {
    ...{ defaultName: spendQueue, field: "spend", schema: spend, save: saveSpend },
    // All of it, so that it can still be added by hand. It holds only names and numbers.
    describe: (row) => `spend ${JSON.stringify(row)}`,
  });

function startWorker<Row>({ db, queue, retryAfter = 5000 }: Options, kind: Kind<Row>) {
  const { url, name = kind.defaultName } = queue;
  const consumer = randomUUID();
  const redis = createClient({ url });
  // Without this, losing Redis would crash us. The client keeps trying by itself.
  redis.on("error", (error) => console.error("Can't reach Redis:", error.message));
  // Only fails if we close before Redis was ever there.
  redis.connect().catch(() => {});

  let stopping = false;
  const stopped = run();

  async function run() {
    while (!stopping) {
      try {
        const events = await read();
        await save(db, events, kind);
        // Only now. If we crash before this, the events come back, and a row we have is skipped.
        if (events.length > 0) {
          const ids = events.map(({ id }) => id);
          await redis.xAckDel(name, group, ids);
        }
      } catch (error) {
        if (stopping) return;
        console.error(`Can't save ${kind.defaultName}, trying again:`, reasonFor(error));
        await sleep(1000);
      }
    }
  }

  /** Waits a moment for new events, which end the wait. Also returns those that nobody finished. */
  async function read(): Promise<Event[]> {
    try {
      const streams = await redis.xReadGroup(
        group,
        consumer,
        { key: name, id: ">" },
        { COUNT: 100, BLOCK: 200, CLAIM: retryAfter },
      );
      return streams?.[0]?.messages ?? [];
    } catch (error) {
      // On the very first start, or after Redis lost its data.
      if (!(error instanceof Error && error.message.startsWith("NOGROUP"))) throw error;
      await redis.xGroupCreate(name, group, "0", { MKSTREAM: true });
      return [];
    }
  }

  return {
    async close() {
      stopping = true;
      await Promise.race([stopped, sleep(1000, null, { ref: false })]);
      // Ends a wait for a Redis that isn't there.
      redis.destroy();
      await stopped;
    },
  };
}

type Event = { id: string; message: Record<string, string> };

async function save<Row>(db: Database, events: Event[], kind: Kind<Row>) {
  const rows = events.flatMap(({ id, message }) => {
    const { success, data } = kind.schema.safeParse(parseJson(message[kind.field]));
    if (success) return [data];
    // Without the reason, which could quote the event.
    console.error(`Skipped event ${id}, because we can't read it`);
    return [];
  });
  await insert(db, rows, kind);
}

/** One bad row makes Postgres refuse all of them. Then we save them one by one, without that one. */
async function insert<Row>(db: Database, rows: Row[], kind: Kind<Row>) {
  try {
    await kind.save(db, rows);
  } catch (error) {
    if (!isAboutTheRow(error)) throw error;
    const [only, ...others] = rows;
    if (others.length > 0) for (const one of rows) await insert(db, [one], kind);
    else console.error(`Skipped ${kind.describe(only as Row)}, because Postgres refused it`);
  }
}

/** Postgres groups its errors by their first two characters: 22 is bad data, 23 a broken rule. */
function isAboutTheRow(error: unknown) {
  return error instanceof Error && /^2[23]/.test((error.cause as { code?: string })?.code ?? "");
}

function parseJson(text = "") {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Drizzle's own message repeats the whole query. */
function reasonFor(error: unknown) {
  const { cause = error } = error as { cause?: unknown };
  return cause instanceof Error ? cause.message : cause;
}
