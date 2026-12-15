import { request } from "../../shared/management";
import { z } from "../../shared/schema";

const timestamp = z.number().int().positive().max(1_000_000_000_000);
const sample = z.tuple([timestamp, z.number().min(0).max(100)]);
const windowTrend = z.object({
  reset: timestamp,
  duration: z.number().int().positive().max(31_536_000),
  historySegments: z.array(z.array(sample).max(1030)).max(1024).optional(),
  historySampled: z.boolean().optional(),
  historyOmitted: z.boolean().optional(),
  samples: z
    .array(sample)
    .max(290)
    .refine((items) =>
      items.every(
        ([at, remaining], i) =>
          i === 0 || (at > items[i - 1][0] && remaining <= items[i - 1][1]),
      ),
    ),
});
const accountTrend = z.object({
  primary: windowTrend.optional(),
  secondary: windowTrend.optional(),
});
export type QuotaSample = z.infer<typeof sample>;
export type QuotaHistory = z.infer<typeof windowTrend>;
export const referenceHours = [1, 8, 24] as const;
export type ReferenceHours = (typeof referenceHours)[number];
const maximumGap = 15 * 60;

export async function fetchQuotaTrend(accountID: string, signal: AbortSignal) {
  return accountTrend.parse(
    await request(
      `/api/accounts/${encodeURIComponent(accountID)}/quota-trend`,
      { signal },
    ),
  );
}

export function quotaSegments(samples: QuotaSample[]) {
  const segments: QuotaSample[][] = [];
  for (const point of samples) {
    const segment = segments.at(-1);
    if (!segment || point[0] - segment.at(-1)![0] > maximumGap)
      segments.push([point]);
    else segment.push(point);
  }
  return segments;
}

export function predictQuota(samples: QuotaSample[], hours: ReferenceHours) {
  const last = samples.at(-1);
  if (!last) return { state: "coverage" } as const;
  const period = hours * 3600;
  const cutoff = last[0] - period;
  let covered = 0;
  let drop = 0;
  let changes = 0;
  let unobservedDrop = false;
  const speeds: number[] = [];
  const usable: { elapsed: number; drop: number }[] = [];
  for (let i = 1; i < samples.length; i++) {
    const [a, before] = samples[i - 1];
    const [b, after] = samples[i];
    if (a < cutoff) continue;
    if (b <= a || after > before) return { state: "coverage" } as const;
    if (b - a > maximumGap) {
      unobservedDrop ||= before > after;
      continue;
    }
    const difference = before - after;
    covered += b - a;
    drop += difference;
    changes += Number(difference > 0);
    usable.push({ elapsed: b - a, drop: difference });
  }
  if (covered < period / 2 || usable.length < 2)
    return { state: "coverage" } as const;

  const fullCoverage = hours === 1 ? 3300 : (period * 2) / 3;
  if (drop < 1)
    return { state: covered < fullCoverage ? "coverage" : "signal" } as const;

  const rate = drop / covered;
  if (unobservedDrop || covered < fullCoverage || changes < 3) {
    return {
      state: "coarse",
      anchor: last,
      rate,
      slow: Math.max(0, drop - 1) / covered,
      fast: (drop + 1) / covered,
    } as const;
  }

  // Use actual interval durations and changes for every scenario.
  for (let start = 0; start < usable.length; start++) {
    let elapsed = 0;
    let consumed = 0;
    for (let end = start; end < usable.length && elapsed < period / 2; end++) {
      elapsed += usable[end].elapsed;
      consumed += usable[end].drop;
    }
    if (elapsed >= period / 2) speeds.push(consumed / elapsed);
  }
  speeds.sort((a, b) => a - b);
  return {
    state: "ready",
    anchor: last,
    rate,
    slow: Math.min(rate, speeds[Math.floor((speeds.length - 1) * 0.1)] ?? rate),
    fast: Math.max(rate, speeds[Math.ceil((speeds.length - 1) * 0.9)] ?? rate),
  } as const;
}

export function matchQuotaHistory(
  history: QuotaHistory | undefined,
  reset: number | null,
  duration: number | null,
) {
  // The observation owner allows up to 60 seconds of reset timestamp drift
  // within the same cycle. Reject points outside either cycle's time bounds.
  if (
    !history ||
    reset === null ||
    duration !== history.duration ||
    Math.abs(reset - history.reset) > 60 ||
    !history.samples.length
  )
    return undefined;
  const start = Math.max(reset, history.reset) - duration;
  const end = Math.min(reset, history.reset);
  if (history.samples.some(([at]) => at < start || at >= end)) return undefined;
  return history;
}
