import { connect } from "@tomato/db";
import { prettifyError, z } from "zod";
import { startTraceWorker } from "./worker.ts";

const settings = z
  .object({ DATABASE_URL: z.string().min(1), REDIS_URL: z.string().min(1) })
  .safeParse(process.env);
if (!settings.success) throw new Error(prettifyError(settings.error));

const db = connect(settings.data.DATABASE_URL);
const worker = startTraceWorker({ db, queue: { url: settings.data.REDIS_URL } });

async function stop() {
  await worker.close();
  await db.$client.end();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop());
