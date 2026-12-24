# Decision log

One line for each choice someone might question. Newest last.

| Decision | Instead of | Why |
|---|---|---|
| One repository, holding services that run separately | One repository per service | Shared code stays in step, and each service can still crash or restart alone |
| Node runs our TypeScript directly | Compiling it to JavaScript first | No build step to maintain, and what we test is exactly what runs |
| Biome for linting and formatting | ESLint and Prettier | ESLint's TypeScript plugin doesn't support TypeScript 7 yet, and Biome still catches a forgotten `await` |
| pnpm fetches the Node version | Each person installing it | Laptops and CI can't drift apart |
| Keys are stopped at the commit, then again in CI | CI alone | The repo is public. A pushed key has leaked, even if the next commit deletes it |
| Contract tests know only a URL | Tests that import the gateway | The same tests run on a laptop and in production, and see exactly what a caller sees |
| The compatibility tests must also pass against OpenAI | Trusting our reading of its docs | If OpenAI fails a test, the test is wrong, not the gateway |
| The fake LLM is told to fail by a marker in the message text | A header, or a setting on the fake | A gateway passes text on but drops unknown headers, and a shared setting would upset tests running at the same time |
| A blocked topic returns a 400 with the code `content_policy_violation` | A 200 with a polite refusal | Code can tell a refusal from an answer |
