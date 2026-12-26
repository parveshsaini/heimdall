import { toMicros } from "@tomato/shared/money";
import { prettifyError, z } from "zod";

// An empty value is a mistake. As a number it would be 0, which stops every test team.
const number = z.string().min(1).transform(Number).pipe(z.number().min(0));

const money = z.object({
  /** Rupees for a dollar. Fixed, so that the same answer costs the same tomorrow. */
  USD_TO_INR: number.pipe(z.number().positive()).default(93),
  /** What all test teams together may cost us in a day. */
  EVAL_DAILY_CAP_USD: number.default(5),
});

export function readMoneySettings(env: NodeJS.ProcessEnv) {
  const { success, data, error } = money.safeParse(env);
  if (!success) throw new Error(prettifyError(error));
  const { USD_TO_INR: usdToInr, EVAL_DAILY_CAP_USD: dailyCap } = data;
  return { usdToInr, dailyCapMicroInr: toMicros(dailyCap * usdToInr) };
}
