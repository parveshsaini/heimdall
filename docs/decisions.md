# Decision log

One line for each choice someone might question. Newest last.

| Decision | Instead of | Why |
|---|---|---|
| One repository, holding services that run separately | One repository per service | Shared code stays in step, and each service can still crash or restart alone |
| Node runs our TypeScript directly | Compiling it to JavaScript first | No build step to maintain, and what we test is exactly what runs |
| Biome for linting and formatting | ESLint and Prettier | ESLint's TypeScript plugin doesn't support TypeScript 7 yet, and Biome still catches a forgotten `await` |
| pnpm fetches the Node version | Each person installing it | Laptops and CI can't drift apart |
| Keys are stopped at the commit, then again in CI | CI alone | The repo is public. A pushed key has leaked, even if the next commit deletes it |
