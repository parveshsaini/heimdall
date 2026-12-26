import type { Attempt } from "@tomato/shared/trace-queue";
import type { ChatRequest } from "./chat-request.ts";
import { costOf, type Meter, newMeter } from "./cost.ts";
import type { Cost } from "./limits.ts";
import type { RankedProvider } from "./providers.ts";
import type { Notes } from "./trace.ts";

type Options = {
  usdToInr: number;
  trace: Notes;
  /** Gets the cost of each attempt that we have to pay for. */
  settle: (costs: Cost[]) => Promise<void>;
};

export type Bill = ReturnType<typeof openBill>;

/** Collects what a request costs. An attempt that failed can cost money too. */
export function openBill({ usdToInr, trace, settle }: Options) {
  const measured: {
    attempt: Attempt;
    provider: RankedProvider;
    request: ChatRequest;
    meter: Meter;
  }[] = [];
  let closed: Promise<void> | undefined;

  /** Has done everything but the settling by the time it returns. */
  function addUp() {
    const attempts = trace.attempts ?? [];
    for (const attempt of attempts) attempt.costMicroInr = 0;
    trace.costMicroInr = 0;
    const costs: Cost[] = [];
    for (const { attempt, provider, request, meter } of measured) {
      if (!meter.accepted) continue;
      const cost = costOf(meter, provider, request, usdToInr);
      const { name, model } = provider;
      const place = attempts.indexOf(attempt) + 1;
      costs.push({ attempt: place, provider: name, model, usdToInr, ...cost });
      attempt.costMicroInr = cost.costMicroInr;
      if (cost.estimated) attempt.estimated = true;
      trace.costMicroInr += cost.costMicroInr;
    }
    return settle(costs);
  }

  return {
    /** Starts the meter for one more attempt. */
    measure(attempt: Attempt, provider: RankedProvider, request: ChatRequest) {
      const meter = newMeter();
      measured.push({ attempt, provider, request, meter });
      return meter;
    },

    /** Once the request is over. The first call settles the bill, and all of them wait for that. */
    close() {
      closed ??= addUp();
      return closed;
    },
  };
}
