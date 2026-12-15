export const comparisonDefaults = { fee: "100", cycleDays: "30" };
const preferenceKey = "codexone.usage.subscription.v1";

export function readFee(value: string) {
  if (!/^\d{1,7}(?:\.\d{1,6})?$/.test(value)) return null;
  const amount = Number(value);
  return amount > 0 ? amount : null;
}

export function readCycle(value: string) {
  if (!/^\d{1,2}$/.test(value)) return null;
  const days = Number(value);
  return days >= 1 && days <= 31 ? days : null;
}

export function loadComparisonPreferences() {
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
    )
      return { fee: saved.fee, cycleDays: saved.cycleDays };
  } catch {
    // The plan can still be edited for the current view.
  }
  return comparisonDefaults;
}

export function saveComparisonPreferences(
  preferences?: typeof comparisonDefaults,
) {
  try {
    if (preferences)
      localStorage.setItem(preferenceKey, JSON.stringify(preferences));
    else localStorage.removeItem(preferenceKey);
  } catch {
    // Browser settings may disable persistence.
  }
}

export function planForWindow(
  fee: number,
  cycleDays: number,
  from: number,
  through: number,
) {
  return (fee * (through - from)) / (cycleDays * 86400);
}
