import { connect } from "@tomato/db";
import { prettifyError, z } from "zod";
import { createControlPlane } from "./server.ts";

const settings = z
  .object({
    DATABASE_URL: z.string().min(1),
    EVAL_HOOKS_ENABLED: z.stringbool().default(false),
    PORT: z.coerce.number().default(4001),
    // Containers set 0.0.0.0. Anywhere else, only this computer should reach us.
    HOST: z.string().default("localhost"),
  })
  .safeParse(process.env);
if (!settings.success) throw new Error(prettifyError(settings.error));
const { DATABASE_URL, EVAL_HOOKS_ENABLED, PORT, HOST } = settings.data;

const db = connect(DATABASE_URL);
const app = createControlPlane({ db, evalHooksEnabled: EVAL_HOOKS_ENABLED, logger: true });
app.addHook("onClose", () => db.$client.end());

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close());

await app.listen({ port: PORT, host: HOST });
