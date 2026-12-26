import { Readable } from "node:stream";
import { type Database, findTeam, type Team } from "@tomato/db";
import { redactAll } from "@tomato/guardrails/redact";
import { readBearer } from "@tomato/shared/bearer";
import { readAnyBodyAsJson } from "@tomato/shared/json-body";
import type { TraceQueue } from "@tomato/shared/trace-queue";
import type { FastifyPluginCallback, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type Bill, openBill } from "./bill.ts";
import type { Breakers } from "./breaker.ts";
import { type ChatRequest, chatRequest } from "./chat-request.ts";
import { mostItCanUse } from "./cost.ts";
import { ApiError, toApiError } from "./errors.ts";
import { askInLine, type TimeLimits } from "./fallback.ts";
import type { Limits } from "./limits.ts";
import { type Chunk, join, saysSomething } from "./provider.ts";
import type { RankedProvider } from "./providers.ts";
import { type Choice, chooseProviders, createSpeeds, readChaos } from "./routing.ts";
import { reasonFor, startTrace, traceModelName, traceUsage } from "./trace.ts";

declare module "fastify" {
  interface FastifyRequest {
    team: Team;
  }
}

export type ChatOptions = {
  db: Database;
  providers: RankedProvider[];
  traces: TraceQueue;
  breakers: Pick<Breakers, "choose" | "report">;
  limits: Pick<Limits, "admit">;
  /** Rupees for a dollar. */
  usdToInr: number;
  timeLimits?: TimeLimits;
};

// Room for about two million tokens of English.
const bodyLimit = 10 * 1024 * 1024;

/** `POST /v1/chat/completions`, the path of every request, from top to bottom. */
export const chat: FastifyPluginCallback<ChatOptions> = (app, options, done) => {
  const { db, providers, traces, breakers, limits, usdToInr } = options;
  const { timeLimits = { attempt: 10_000, total: 60_000 } } = options;
  const speeds = createSpeeds();
  readAnyBodyAsJson(app);
  // Before the key is checked, so that refused requests leave a trace too.
  app.addHook("onRequest", async (request, reply) => startTrace(request, reply, traces));

  app.post(
    "/v1/chat/completions",
    // Before the body is read, so that a stranger can't make us read ten megabytes.
    { bodyLimit, onRequest: (request) => authenticate(db, request) },
    async (request, reply) => {
      const { trace, team } = request;
      // From here on, nobody sees what the caller really sent. If this fails, the request ends.
      const body = redact(parse(request.body));
      traceModelName(trace, body.model);
      trace.stream = body.stream ?? false;
      const { route, line } = chooseProviders(body.model, team.routes, providers, speeds);
      trace.route = route;
      const chaos = readChaos(request.headers["x-tomato-chaos"]);
      const caller = untilCallerLeaves(reply);

      const hold = holdFor(body, line, chaos, usdToInr);
      const settle = await limits.admit(request.id, team, hold);
      const bill = openBill({ request: body, usdToInr, trace, settle });
      // However the request ends. First in line, because the trace is sent off at the same moment.
      reply.raw.prependOnceListener("close", bill.close);

      const ask = <T>(finish: (chunks: AsyncIterable<Chunk>) => T | Promise<T>) =>
        askInLine(line, body, finish, {
          ...{ chaos, speeds, breakers, teamId: team.id, caller, timeLimits, trace },
          ...{ measure: bill.measure, log: request.log },
        }).catch(async (error) => {
          await bill.close();
          throw error;
        });
      const heading = {
        id: `chatcmpl-${request.id}`,
        created: Math.floor(Date.now() / 1000),
      };

      // The model is the one that answered, not the one that was asked for.
      if (!body.stream) {
        const { model, answer } = await ask(join);
        const { choices, usage } = answer;
        if (usage) traceUsage(trace, usage);
        await bill.close();
        return { ...heading, object: "chat.completion", model, choices, usage };
      }

      // The answer has begun, but nothing is sent yet. So a failure could still have its own status.
      const { model, answer } = await ask((chunks) => chunks);
      const withUsage = body.stream_options?.include_usage === true;
      const events = toEvents({ ...heading, model }, answer, withUsage, bill, request, reply);
      return reply
        .type("text/event-stream")
        .header("cache-control", "no-cache")
        .send(Readable.from(events));
    },
  );
  done();
};

async function authenticate(db: Database, request: FastifyRequest) {
  const key = readBearer(request.headers.authorization);
  const team =
    key &&
    (await findTeam(db, key).catch((cause) => {
      // Not a 401. The key may be fine, and callers would throw it away.
      throw new ApiError(503, "We can't check API keys right now. Please try again.", { cause });
    }));
  if (!team) {
    throw new ApiError(401, "Send a valid API key as `Authorization: Bearer <key>`", {
      code: "invalid_api_key",
    });
  }
  request.trace.teamId = team.id;
  request.team = team;
}

/** The longest answer that our models can write. */
const longestAnswer = 128_000;

/**
 * Hardly any answer is longer. The cap for test teams counts on this: with the longest answer, less
 * than a hundred requests without a limit would seem to use up a whole day, and cost almost nothing.
 */
const longAnswer = 16_000;

/** What to set aside for a request, at the price of the provider that will probably answer. */
function holdFor(request: ChatRequest, line: Choice[], chaos: Set<string>, usdToInr: number) {
  const works = line.find(({ provider }) => !chaos.has(provider.name));
  const { provider } = works ?? (line[0] as Choice);
  return {
    own: mostItCanUse(request, provider, usdToInr, longestAnswer),
    shared: mostItCanUse(request, provider, usdToInr, longAnswer),
  };
}

/** Fastify's own `request.signal` can't do this. It aborts as soon as the body has been read. */
function untilCallerLeaves(reply: FastifyReply) {
  const caller = new AbortController();
  reply.raw.once("close", () => caller.abort());
  return caller.signal;
}

function parse(body: unknown): ChatRequest {
  const { success, data, error } = chatRequest.safeParse(body);
  if (success) return data;

  const [issue] = error.issues;
  const param = z.core.toDotPath(issue?.path ?? []) || null;
  const message = issue?.message ?? "The request is not valid";
  throw new ApiError(400, param ? `${param}: ${message}` : message, { param });
}

/** Without the token limit. One of ten digits is no phone number. */
function redact({ max_completion_tokens, ...request }: ChatRequest): ChatRequest {
  return { ...redactAll(request), max_completion_tokens };
}

/**
 * Writes the pieces as server-sent events, and ends with an error event if the answer breaks off.
 * The bill is closed before the end, so that the caller's next request finds the right budget.
 */
async function* toEvents(
  heading: object,
  chunks: AsyncIterable<Chunk>,
  withUsage: boolean,
  bill: Bill,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  const { trace, log } = request;
  const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  try {
    for await (const chunk of chunks) {
      if (chunk.usage) traceUsage(trace, chunk.usage);
      // Many clients read choices[0] without checking that it exists.
      if (chunk.usage && !withUsage) continue;
      if (saysSomething(chunk)) trace.firstTokenMs ??= Math.ceil(reply.elapsedTime);
      yield event({ ...heading, object: "chat.completion.chunk", ...chunk });
    }
    await bill.close();
    yield "data: [DONE]\n\n";
  } catch (error) {
    // The status was sent long ago, so this event is the only way left to say it.
    const shown = toApiError(error);
    if (shown.status >= 500) log.error(error);
    trace.status = shown.status;
    trace.error = reasonFor(error);
    const lastAttempt = trace.attempts?.at(-1);
    if (lastAttempt) lastAttempt.error = trace.error;
    await bill.close();
    yield event(shown.body);
  }
}
