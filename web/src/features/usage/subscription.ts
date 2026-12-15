import type { CostRepricing } from "./api";

export type PlanPreferences = {
  fee: string;
  cycleMode: "fixed" | "monthly";
  cycleDays: string;
  renewalDay: string;
};
export const comparisonDefaults: PlanPreferences = {
  fee: "100",
  cycleMode: "fixed",
  cycleDays: "30",
  renewalDay: "1",
};
const preferenceKey = "codexone.usage.subscription.v1";

export function readRate(value: string) {
  if (!/^\d{1,7}(?:\.\d{1,6})?$/.test(value)) return null;
  const [whole, fractional = ""] = value.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(fractional.padEnd(6, "0"));
}

export function readFee(value: string) {
  const micros = readRate(value);
  return micros ? Number(micros) / 1e6 : null;
}

export function readCycle(value: string) {
  if (!/^\d{1,2}$/.test(value)) return null;
  const days = Number(value);
  return days >= 1 && days <= 31 ? days : null;
}

export function loadComparisonPreferences(): PlanPreferences {
  try {
    const saved: unknown = JSON.parse(
      localStorage.getItem(preferenceKey) ?? "null",
    );
    if (
      saved &&
      typeof saved === "object" &&
      "fee" in saved &&
      typeof saved.fee === "string" &&
      readFee(saved.fee) !== null &&
      "cycleDays" in saved &&
      typeof saved.cycleDays === "string" &&
      readCycle(saved.cycleDays) !== null
    ) {
      const renewalDay =
        "renewalDay" in saved &&
        typeof saved.renewalDay === "string" &&
        readCycle(saved.renewalDay)
          ? saved.renewalDay
          : comparisonDefaults.renewalDay;
      return {
        fee: saved.fee,
        cycleDays: saved.cycleDays,
        cycleMode:
          "cycleMode" in saved && saved.cycleMode === "monthly"
            ? "monthly"
            : "fixed",
        renewalDay,
      };
    }
  } catch {
    // The plan can still be edited for the current view.
  }
  return comparisonDefaults;
}

export function saveComparisonPreferences(preferences?: PlanPreferences) {
  try {
    if (preferences)
      localStorage.setItem(preferenceKey, JSON.stringify(preferences));
    else localStorage.removeItem(preferenceKey);
  } catch {
    // Browser settings may disable persistence.
  }
}

export function monthlyCycle(
  at: number,
  renewalDay: number,
  offsetMinutes: number,
) {
  const offset = offsetMinutes * 60;
  const date = new Date((at + offset) * 1000);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  function boundary(month: number) {
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return Date.UTC(year, month, Math.min(renewalDay, lastDay)) / 1000 - offset;
  }
  const currentBoundary = boundary(month);
  return at < currentBoundary
    ? { start: boundary(month - 1), end: currentBoundary }
    : { start: currentBoundary, end: boundary(month + 1) };
}

export function cycleFraction(
  preferences: PlanPreferences,
  offsetMinutes: number,
  from: number,
  through: number,
) {
  if (through <= from) return null;
  const days = readCycle(
    preferences.cycleMode === "fixed"
      ? preferences.cycleDays
      : preferences.renewalDay,
  );
  if (days === null) return null;
  if (preferences.cycleMode === "fixed")
    return (through - from) / (days * 86400);

  let fraction = 0;
  for (let at = from; at < through;) {
    const period = monthlyCycle(at, days, offsetMinutes);
    const next = Math.min(period.end, through);
    fraction += (next - at) / (period.end - period.start);
    at = next;
  }
  return fraction;
}

export type RateInputs = [string, string, string];
export function rateInputs(repricing: CostRepricing): RateInputs {
  const rates = repricing.defaultRates;
  return rates
    ? [
        String(Number(rates[0]) / 1e6),
        String(Number(rates[1]) / 1e6),
        String(Number(rates[2]) / 1e6),
      ]
    : ["", "", ""];
}

export function customAmounts(
  repricing: CostRepricing,
  [ordinary, cached, output]: RateInputs,
) {
  const inputRate = readRate(ordinary);
  const cachedRate = readRate(cached);
  const outputRate = readRate(output);
  if (inputRate === null || cachedRate === null || outputRate === null)
    return null;

  const charge = ([input, reads, writes, output]: CostRepricing["weights"]) => {
    return (
      (BigInt(input) + BigInt(writes)) * inputRate +
      BigInt(reads) * cachedRate +
      BigInt(output) * outputRate
    );
  };
  return {
    quarters: charge(repricing.weights),
    longContextQuarters: charge(repricing.longContextWeights),
  };
}

export function compareCost(
  api: number,
  fee: number | null,
  fraction: number | null,
) {
  if (api <= 0 || fee === null || fraction === null || fraction <= 0)
    return null;
  const plan = fee * fraction;
  return {
    percent: (plan / api) * 100,
    divisor: api / plan,
    difference: api - plan,
    cycleApi: api / fraction,
  };
}
