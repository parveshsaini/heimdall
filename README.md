# Heimdall

The LLM gateway for Tomato's 40 product teams. It is OpenAI-compatible, and comes with a refund agent that runs on it.

**Status:** under construction. So far this repo has a fake LLM, the contract tests that the gateway must pass, and a control plane that creates teams and their API keys. The gateway itself comes next.

## Run the checks

You need Git, [Docker](https://docs.docker.com/get-started/get-docker/) and [pnpm](https://pnpm.io/installation) 11. pnpm downloads the right Node version for this project by itself.

```sh
pnpm install
docker compose up --detach --wait
pnpm check
```

Docker runs Postgres on port 5440. Each test file that needs it creates its own database there and deletes it afterwards, so your data is safe.

`pnpm check` runs these five at the same time. CI runs the same command on every pull request.

| Command | Checks |
|---|---|
| `pnpm lint` | Formatting and common mistakes, such as a forgotten `await` |
| `pnpm types` | Types |
| `pnpm secrets` | No file contains a key or password |
| `pnpm test` | Unit tests, and tests against the real Postgres |
| `pnpm contract:fake` | The compatibility tests below, against the fake LLM |

`pnpm fix` corrects formatting for you.

`pnpm install` also turns on a Git hook that refuses any commit containing a key.

## Run the contract tests

These call a gateway from outside, as a client would, and print a score for each area. They work against any URL:

```sh
pnpm contract https://your-gateway.example.com
```

Add area names to run only those, such as `pnpm contract <url> routing limits`. The areas are the `*.contract.ts` files in [tests/contract](tests/contract). A full run sends about 240 short requests and takes a little over a minute, because one test waits for a rate limit to clear.

`pnpm contract openai` runs the compatibility tests against OpenAI's own API, to check the tests themselves. It needs `OPENAI_API_KEY` in `.env`, and costs a little money.

## Run the control plane

It creates teams and API keys. For now it has only the two endpoints that let an outside test set itself up. Copy `.env.example` to `.env` first, then:

```sh
pnpm --filter @heimdall/db migrate
pnpm --filter @heimdall/control-plane start
```

It listens on port 4001, unless `PORT` says otherwise.

```sh
curl -X POST localhost:4001/api/eval/team -d '{"rpm": 60, "budget_inr": 100}'
curl localhost:4001/api/eval/providers
```

Every setting is optional. Without one there is no limit, while `0` allows nothing. The key is shown once, because only its hash is stored.

These two need no login, so they return a 404 unless `EVAL_HOOKS_ENABLED` is `true`.

**To change a table,** edit [schema.ts](packages/db/src/schema.ts), then run `pnpm --filter @heimdall/db generate` and commit the migration it writes.

## Run the fake LLM

It speaks OpenAI's format, costs nothing, and repeats what it was sent. A marker in the message makes it fail, such as `[mock 500]`, `[mock hang]` or `[mock drop-midway]`. [outcome.ts](apps/mock-provider/src/outcome.ts) lists them all.

```sh
MOCK_API_KEY=any-value pnpm --filter @heimdall/mock-provider start
```

It listens on port 4010, unless `PORT` says otherwise.

## Why it is built this way

See the [decision log](docs/decisions.md).
