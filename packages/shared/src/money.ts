// Money is kept in whole millionths of a rupee, because adding up decimals drifts. Only what people
// read and write is in rupees.
const microsPerRupee = 1_000_000;

export const toMicros = (rupees: number) => Math.round(rupees * microsPerRupee);
export const toRupees = (micros: number) => micros / microsPerRupee;
