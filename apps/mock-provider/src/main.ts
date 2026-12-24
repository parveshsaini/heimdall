import { createMockProvider } from "./server.ts";

const { MOCK_API_KEY, PORT = "4010" } = process.env;
if (!MOCK_API_KEY) throw new Error("Set MOCK_API_KEY to the key that callers must send");

createMockProvider(MOCK_API_KEY).listen(Number(PORT), () => {
  console.log(`Fake LLM on http://localhost:${PORT}/v1`);
});
