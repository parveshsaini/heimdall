import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["*.contract.ts"],
    // A gateway may take up to 60 seconds for one request.
    testTimeout: 90_000,
    hookTimeout: 90_000,
    // A test that relies on another one would sometimes fail, so we would notice.
    sequence: { shuffle: true },
  },
});
