import { connect } from "@tomato/db";
import { prettifyError, z } from "zod";
import { startSpendWorker, startTraceWorker } from "./worker.ts";

const settings = z
  .object({ DATABASE_URL: z.string().min(1), REDIS_URL: z.string().min(1) })
  .safeParse(process.env);
if (!settings.success) throw new Error(prettifyError(settings.error));

const db = connect(settings.data.DATABASE_URL);
const options = { db, queue: { url: settings.data.REDIS_URL } };
const workers = [startTraceWorker(options), startSpendWorker(options)];

async function stop() {
  await Promise.all(workers.map((worker) => worker.close()));
  await db.$client.end();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop());
