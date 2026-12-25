// Budgets start again at midnight in India, whose clock is always this far ahead of UTC. It has no
// daylight saving time.
const ahead = 5.5 * 60 * 60 * 1000;

/** The start of the month that it is in India at that moment. */
export function startOfMonth(time: Date) {
  const india = new Date(time.getTime() + ahead);
  return new Date(Date.UTC(india.getUTCFullYear(), india.getUTCMonth()) - ahead);
}

/** The start of the day that it is in India at that moment. */
export function startOfDay(time: Date) {
  const india = new Date(time.getTime() + ahead);
  return new Date(india.setUTCHours(0, 0, 0, 0) - ahead);
}
