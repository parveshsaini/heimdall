import { connect } from "@tomato/db";
import { prettifyError, z } from "zod";
import { createGateway } from "./server.ts";

const settings = z
  .object({
    DATABASE_URL: z.string().min(1),
    MOCK_PROVIDER_URL: z.url(),
    MOCK_API_KEY: z.string().min(1),
    PORT: z.coerce.number().default(4000),
    // Containers set 0.0.0.0. Anywhere else, only this computer should reach us.
    HOST: z.string().default("localhost"),
  })
  .safeParse(process.env);
if (!settings.success) throw new Error(prettifyError(settings.error));
const { DATABASE_URL, MOCK_PROVIDER_URL, MOCK_API_KEY, PORT, HOST } = settings.data;

const db = connect(DATABASE_URL);
const app = createGateway({
  db,
  provider: { name: "mock", url: MOCK_PROVIDER_URL, apiKey: MOCK_API_KEY, model: "mock-1" },
  logger: true,
});
app.addHook("onClose", () => db.$client.end());

// A second signal stops us at once.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close());

await app.listen({ port: PORT, host: HOST });
