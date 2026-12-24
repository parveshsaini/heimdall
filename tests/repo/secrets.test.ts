import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";

// The keys are fake and put together at run time, so this file never contains one itself.
const x = (length: number) => "x".repeat(length);

const keys = [
  ["OpenAI", `sk-proj-${x(74)}T3BlbkFJ${x(74)}`],
  ["Claude", `sk-ant-api03-${x(93)}AA`],
  ["Gemini", `AQ.${x(50)}`],
  ["older Gemini", `AIza${x(35)}`],
  ["Heimdall", `heimdall_${x(43)}`],
  ["DigitalOcean", `dop_v1_${"0".repeat(64)}`],
  [
    "SSH",
    `-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE${x(200)}\n-----END OPENSSH PRIVATE KEY-----`,
  ],
] as const;

test.each(keys)("the scanner stops a %s key", (_name, key) => {
  expect(scan(`KEY=${key}`)).toBe(1);
});

test("the scanner lets ordinary text through", () => {
  expect(scan("OPENAI_API_KEY=\nRead the FAQ. Then ask for a refund.")).toBe(0);
});

function scan(text: string) {
  const scanner = "node_modules/secretlint/bin/secretlint.js";
  return spawnSync(process.execPath, [scanner, "--stdinFileName=x.txt"], { input: text }).status;
}
