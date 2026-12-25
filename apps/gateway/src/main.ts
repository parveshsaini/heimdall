import { connect } from "@tomato/db";
import { openTraceQueue } from "@tomato/shared/trace-queue";
import { prettifyError, z } from "zod";
import { openBreakers } from "./breaker.ts";
import { readProviders } from "./providers.ts";
import { createGateway } from "./server.ts";

const settings = z
  .object({
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    PORT: z.coerce.number().default(4000),
    // Containers set 0.0.0.0. Anywhere else, only this computer should reach us.
    HOST: z.string().default("localhost"),
  })
  .safeParse(process.env);
if (!settings.success) throw new Error(prettifyError(settings.error));
const { DATABASE_URL, REDIS_URL, PORT, HOST } = settings.data;

const db = connect(DATABASE_URL);
const traces = openTraceQueue({ url: REDIS_URL });
const breakers = openBreakers({ url: REDIS_URL });
const providers = readProviders(process.env);
const app = createGateway({ db, providers, traces, breakers, logger: true });
app.addHook("onClose", async () => {
  breakers.close();
  await Promise.all([db.$client.end(), traces.close()]);
});

// A second signal stops us at once.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close());

await app.listen({ port: PORT, host: HOST });
