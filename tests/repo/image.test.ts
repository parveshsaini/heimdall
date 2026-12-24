import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";

test("the image uses the Node version that pnpm installs here and in CI", async () => {
  const [lockfile, dockerfile] = await Promise.all([
    readFile("pnpm-lock.yaml", "utf8"),
    readFile("Dockerfile", "utf8"),
  ]);
  const ours = lockfile.match(/node@runtime:([\d.]+)/)?.[1];

  expect(ours).toBeDefined();
  expect(dockerfile).toMatch(`FROM node:${ours}-`);
});
