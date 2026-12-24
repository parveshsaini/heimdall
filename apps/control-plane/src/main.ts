import { connect } from "@heimdall/db";
import { prettifyError, z } from "zod";
import { createControlPlane } from "./server.ts";

const settings = z
  .object({
    DATABASE_URL: z.string().min(1),
    EVAL_HOOKS_ENABLED: z.stringbool().default(false),
    PORT: z.coerce.number().default(4001),
  })
  .safeParse(process.env);
if (!settings.success) throw new Error(prettifyError(settings.error));
const { DATABASE_URL, EVAL_HOOKS_ENABLED, PORT } = settings.data;

const db = connect(DATABASE_URL);
const app = createControlPlane({ db, evalHooksEnabled: EVAL_HOOKS_ENABLED, logger: true });
app.addHook("onClose", () => db.$client.end());

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close());

await app.listen({ port: PORT });
