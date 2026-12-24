# Heimdall

The LLM gateway for Tomato's 40 product teams. It is OpenAI-compatible, and comes with a refund agent that runs on it.

**Status:** under construction. So far this repo has only its tooling: checks, secret scanning and CI.

## Run the checks

You need Git and [pnpm](https://pnpm.io/installation) 11. pnpm downloads the right Node version for this project by itself.

```sh
pnpm install
pnpm check
```

`pnpm check` runs these four at the same time. CI runs the same command on every pull request.

| Command | Checks |
|---|---|
| `pnpm lint` | Formatting and common mistakes, such as a forgotten `await` |
| `pnpm types` | Types |
| `pnpm secrets` | No file contains a key or password |
| `pnpm test` | Unit tests |

`pnpm fix` corrects formatting for you.

`pnpm install` also turns on a Git hook that refuses any commit containing a key.

## Why it is built this way

See the [decision log](docs/decisions.md).
