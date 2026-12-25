# Tomato

The LLM gateway for Tomato's 40 product teams. It is OpenAI-compatible, and comes with a refund agent that runs on it.

**Status:** under construction, and live at https://tomato.parveshsaini.com. The gateway answers chat requests, plain and streamed, with tools, for any team that has a key. It uses OpenAI, Gemini and Claude, and when one fails, another answers. One that keeps failing is left out until it works again. The live site stays on a fake LLM until spending can be limited. Every request leaves a trace that its team can look up. Limits, guardrails and caching come next, so a team's limits are saved but **not enforced yet**.

## Try it

You need Git, [Docker](https://docs.docker.com/get-started/get-docker/) and [pnpm](https://pnpm.io/installation) 11. pnpm downloads the right Node version for this project by itself.

```sh
pnpm install
docker compose up --detach --wait
cp .env.example .env
pnpm dev
```

This runs every service on http://localhost:3000, with a fake LLM that repeats what it is told. It stands in for every provider, as `mock-gpt-6-luna`, `mock-gemini-3.5-flash-lite` and `mock-claude-haiku-5-5`. In another terminal, create a team and use its key:

```sh
curl -X POST localhost:3000/api/eval/team
curl localhost:3000/v1/chat/completions -H "Authorization: Bearer <api_key>" \
  -d '{"model": "auto", "stream": true, "messages": [{"role": "user", "content": "Hello"}]}'
```

The official OpenAI libraries work too. Set the base URL to `http://localhost:3000/v1`. The key is shown only once, because we store just its hash.

**What happened to a request?** Look it up with your key and its ID, which is the `id` in the reply and the header `x-request-id`:

```sh
curl localhost:3000/api/traces/<id> -H "Authorization: Bearer <api_key>"
```

It shows who answered, how long it took, the token counts, and why it failed if it did. `attempts` lists every provider we tried, why, and what went wrong. A `status` of 499 means that the caller left. It never shows what was said, because we don't store that. A new request takes about a second to appear.

**With real models:** put `OPENAI_API_KEY`, `GEMINI_API_KEY` and `ANTHROPIC_API_KEY` in `.env` and run `pnpm dev real`. This costs money.

## Who answers

`model` in the request decides who is asked first:

| `model` | First choice |
|---|---|
| A real model: `gpt-6-luna`, `gemini-3.5-flash-lite` or `claude-haiku-5-5` | That model |
| The name of one of your routes, such as `support-chat` | What that route prefers |
| Anything else, such as `auto` | What your route `default` prefers |

**Routes:** give each use case a name, and choose what it prefers: `cheapest`, `fastest` or `best-quality`. A new team has only `default`, which prefers the cheapest.

```sh
curl -X PUT localhost:3000/api/routes/support-chat -H "Authorization: Bearer <api_key>" -d '{"policy": "fastest"}'
curl localhost:3000/api/routes -H "Authorization: Bearer <api_key>"
```

**When a provider fails,** the next one in the same order takes over, and `model` in the reply says who answered. Once the first words of a stream are sent we can't switch any more, so a stream that breaks off ends with an error.

| What the provider does | What we do |
|---|---|
| Answers with a 5xx, or the connection breaks | Try it once more after about 250 ms, then the next one |
| Is silent for 10 seconds, answers with a 429, or refuses our key | Ask the next one at once |
| Answers with a 400 | Ask the others, because each refuses something else. If they all agree, the first 400 is the reply |
| Answers with nothing at all | Ask one other. If it agrees, that is the reply |

**When a provider keeps failing,** its circuit breaker opens and requests go straight to the next provider, so an outage doesn't slow every request down.

| Breaker | When | Requests to that provider |
|---|---|---|
| Closed | Normally | As usual |
| Open | After 5 failures in 30 seconds, if at least half of its calls failed | None, unless every other provider has failed too |
| Half-open | 15 seconds later | One, as a test. If it succeeds, the breaker closes. If not, it is open for another 15 seconds |

All gateways share the breakers through Redis. In a trace, `attempts` also lists a provider that was left out, with the error `its circuit breaker is open`. The reason `half-open` marks a test, and `last resort` a provider that was asked only because nobody else was left.

**Try it:** the header `X-Tomato-Chaos: fail-provider=openai` makes us treat OpenAI as failing for that request. `fail-provider=openai,gemini,claude` fails them all, and gives a 503. Such failures open breakers for your team alone.

## Run the checks

```sh
pnpm check
```

Docker runs Postgres on port 5440 and Redis on port 6390. Each test file that needs them uses its own database and queue there and deletes them afterwards, so your data is safe.

`pnpm check` runs these six at the same time. CI runs the same command on every pull request.

| Command | Checks |
|---|---|
| `pnpm lint` | Formatting and common mistakes, such as a forgotten `await` |
| `pnpm types` | Types |
| `pnpm secrets` | No file contains a key or password |
| `pnpm test` | Unit tests, and tests against the real Postgres and Redis |
| `pnpm contract:fake` | The compatibility tests below, against the fake LLM alone |
| `pnpm contract:local` | The contract tests for what is built so far, against every service together |

`pnpm fix` corrects formatting for you.

`pnpm install` also turns on a Git hook that refuses any commit containing a key.

## Run the contract tests

These call a gateway from outside, as a client would, and print a score for each area. They work against any URL:

```sh
pnpm contract https://your-gateway.example.com
```

Add area names to run only those, such as `pnpm contract <url> routing limits`. The areas are the `*.contract.ts` files in [tests/contract](tests/contract). A full run sends about 370 short chat requests and takes a little over a minute, because one test waits for a rate limit to clear.

| Instead of a URL | Tests |
|---|---|
| `local` | Every service in this repo, with the fake LLM and an empty database |
| `real` | The same with OpenAI, Gemini and Claude. Needs all three keys in `.env`, and costs a few cents |
| `openai` | OpenAI's own API, to check the compatibility tests themselves. Costs less than a cent |

Add `--model claude-haiku-5-5` to choose which model answers.

**How providers really behave:** some tests replay answers that each of them once gave, from [recordings](apps/gateway/recordings). After changing a model or what we send, record them again with `pnpm --filter @tomato/gateway record`. That needs all three keys too, and costs less than a cent. To add another provider, follow [this guide](.claude/skills/add-provider/SKILL.md).

## Run one service alone

`pnpm dev` runs these together. To work on one, start it with `pnpm --filter @tomato/<name> start`. Set `PORT` to use another port.

| Name | Port | What it does |
|---|---|---|
| `gateway` | 4000 | Answers `/v1/chat/completions`. `/health` says whether it is running. Uses the real providers, unless `MOCK_PROVIDER_URL` is set. Then the fake LLM takes the place of all of them |
| `control-plane` | 4001 | Creates teams and API keys, for now only through the two test endpoints. Keeps routes and shows traces |
| `trace-worker` | none | Moves traces from the queue in Redis to Postgres. While it is stopped, they wait |
| `mock-provider` | 4010 | The fake LLM. It speaks OpenAI's format, costs nothing, and repeats what it was sent |

**Test endpoints:** `/api/eval/team` and `/api/eval/providers` need no login, so they return a 404 unless `EVAL_HOOKS_ENABLED` is `true`. Every setting of a team is optional. Without one there is no limit, while `0` allows nothing.

**Failures on demand:** a marker in the message makes the fake LLM fail, such as `[mock 500]`, `[mock hang]` or `[mock drop-midway]`. [outcome.ts](apps/mock-provider/src/outcome.ts) lists them all.

**Changing a table:** edit [schema.ts](packages/db/src/schema.ts), run `pnpm --filter @tomato/db generate`, and commit the migration it writes. `pnpm --filter @tomato/db migrate` applies it, and so does `pnpm dev`.

## Deployment

Every merge into `main` goes live by itself:

1. CI runs the checks and builds one image that holds every service. It starts that image with the server's own Compose file and Caddy settings, and runs the contract tests against it.
2. The server fetches the image, updates the database and restarts the services. Open streams get a minute to finish, and new requests wait for the new version.
3. The contract tests run against the live address. If one fails, the version before comes back.

Everything runs on one Ubuntu server, from [deploy/compose.yaml](deploy/compose.yaml). Only Caddy can be reached from the internet. It provides HTTPS and passes `/v1/*` to the gateway and the rest to the control plane.

**Rolling back, checking and adding a setting:** see the [deploy guide](.claude/skills/deploy/SKILL.md).

**Your own server:** point a hostname at a fresh Ubuntu server, and let in only ports 22, 80 and 443. Then run these with your own values:

```sh
ssh root@<server> 'cat > setup.sh && bash setup.sh <hostname>' < deploy/setup-server.sh
ssh root@<server> 'cd /srv/tomato && docker build --tag ghcr.io/parveshsaini/tomato/services:$(git rev-parse HEAD) . && deploy/start.sh'
```

The settings are in `/etc/tomato.env` on the server. The test endpoints are off there until you set `EVAL_HOOKS_ENABLED=true` and run `deploy/start.sh` again.

## Why it is built this way

See the [decision log](docs/decisions.md).
