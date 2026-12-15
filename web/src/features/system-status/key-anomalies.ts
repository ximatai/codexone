import type { KeySummary, KeySummaryReport } from "./round2-api";

const minute = 60;
const maximumGap = 6 * minute;
const sampleSpacing = 4 * minute;
const recentSeconds = 15 * minute;
const baselineSeconds = 45 * minute;
export const keyAnomalyFreshness = 45;

const counters = (row: KeySummary) => ({
  admitted: row.admitted,
  succeeded: row.succeeded,
  failed: row.failed,
  revision: row.revision,
  input:
    row.cacheUsageIncomplete === false && row.inputTokens != null
      ? BigInt(row.inputTokens)
      : null,
  cached:
    row.cacheUsageIncomplete === false && row.cachedTokens != null
      ? BigInt(row.cachedTokens)
      : null,
});
type Counters = ReturnType<typeof counters>;
type Snapshot = {
  start: number;
  end: number;
  at: number;
  keys: Map<string, Counters>;
};

export function collectKeySnapshot(
  history: Snapshot[],
  report: KeySummaryReport,
  at: number,
): Snapshot[] {
  if (at < report.startUnixSeconds || at >= report.endUnixSeconds) return [];
  const last = history.at(-1);
  if (
    last?.start === report.startUnixSeconds &&
    last.end === report.endUnixSeconds
  ) {
    const gap = at - last.at;
    if (gap >= 0 && gap < sampleSpacing) return history;
    if (gap < 0 || gap > maximumGap) history = [];
  } else {
    history = [];
  }
  return [
    ...history.filter((sample) => at - sample.at <= 75 * minute),
    {
      start: report.startUnixSeconds,
      end: report.endUnixSeconds,
      at,
      keys: new Map(report.keys.map((row) => [row.keyID, counters(row)])),
    },
  ];
}

const percent = new Intl.NumberFormat("zh-CN", {
  style: "percent",
  maximumFractionDigits: 1,
});
const perHour = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

function cacheDelta(before: Counters, after: Counters) {
  if (
    before.input === null ||
    after.input === null ||
    before.cached === null ||
    after.cached === null
  )
    return null;
  const input = after.input - before.input;
  const cached = after.cached - before.cached;
  return input >= 10000n && cached >= 0n && cached <= input
    ? { cached, input }
    : null;
}

export function assessKeyAnomalies(history: Snapshot[]) {
  const last = history.at(-1);
  const split = last
    ? history.findLastIndex((point) => point.at <= last.at - recentSeconds)
    : -1;
  const first =
    split >= 0
      ? history.findLastIndex(
          (point) => point.at <= history[split].at - baselineSeconds,
        )
      : -1;
  if (first < 0 || !last) return { state: "coverage" } as const;

  const before = history[first];
  const middle = history[split];
  const reports: { keyID: string; revision: number; observations: string[] }[] =
    [];
  let comparable = 0;
  let cacheComparable = 0;
  for (const [keyID, current] of last.keys) {
    const initial = before.keys.get(keyID);
    const previous = middle.keys.get(keyID);
    if (!initial || !previous || current.revision == null) continue;
    let continuous = true;
    let cacheContinuous = true;
    let prior = initial;
    for (const point of history.slice(first + 1)) {
      const next = point.keys.get(keyID);
      if (
        !next ||
        next.revision !== current.revision ||
        prior.revision !== current.revision ||
        next.admitted < prior.admitted ||
        next.succeeded < prior.succeeded ||
        next.failed < prior.failed
      ) {
        continuous = false;
        break;
      }
      if (
        prior.input === null ||
        prior.cached === null ||
        next.input === null ||
        next.cached === null ||
        next.input < prior.input ||
        next.cached < prior.cached ||
        next.cached - prior.cached > next.input - prior.input
      )
        cacheContinuous = false;
      prior = next;
    }
    if (!continuous) continue;

    const observations: string[] = [];
    const baselineAdmissions = previous.admitted - initial.admitted;
    const recentAdmissions = current.admitted - previous.admitted;
    // Query timestamps originate in milliseconds. Recover them before taking
    // differences so subsecond snapshots keep exact elapsed times.
    const beforeMs = Math.round(before.at * 1000);
    const middleMs = Math.round(middle.at * 1000);
    const lastMs = Math.round(last.at * 1000);
    const baselineMs = middleMs - beforeMs;
    const recentMs = lastMs - middleMs;
    if (
      baselineAdmissions >= 20 &&
      recentAdmissions >= 20 &&
      BigInt(recentAdmissions) * BigInt(baselineMs) >=
        3n * BigInt(baselineAdmissions) * BigInt(recentMs)
    ) {
      const baselineVolume = (baselineAdmissions * 3600000) / baselineMs;
      const recentVolume = (recentAdmissions * 3600000) / recentMs;
      observations.push(
        `请求量上升 · 每小时 ${perHour.format(baselineVolume)} → ${perHour.format(recentVolume)} 次准入`,
      );
    }

    const baselineFailed = previous.failed - initial.failed;
    const recentFailed = current.failed - previous.failed;
    const baselineTerminals =
      baselineFailed + previous.succeeded - initial.succeeded;
    const recentTerminals =
      recentFailed + current.succeeded - previous.succeeded;
    if (
      (baselineAdmissions >= 20 && recentAdmissions >= 20) ||
      (baselineTerminals >= 20 && recentTerminals >= 20)
    )
      comparable++;
    if (baselineTerminals >= 20 && recentTerminals >= 20 && recentFailed >= 5) {
      const baseline = BigInt(baselineFailed) * BigInt(recentTerminals);
      const recent = BigInt(recentFailed) * BigInt(baselineTerminals);
      const denominator = BigInt(baselineTerminals) * BigInt(recentTerminals);
      if (
        100n * (recent - baseline) >= 15n * denominator &&
        recent >= 2n * baseline
      ) {
        const baselineRate = baselineFailed / baselineTerminals;
        const recentRate = recentFailed / recentTerminals;
        observations.push(
          `失败率上升 · ${percent.format(baselineRate)} → ${percent.format(recentRate)}（${recentFailed}/${recentTerminals}）`,
        );
      }
    }

    const baselineCache = cacheDelta(initial, previous);
    const recentCache = cacheDelta(previous, current);
    if (cacheContinuous && baselineCache !== null && recentCache !== null) {
      cacheComparable++;
      const baseline = baselineCache.cached * recentCache.input;
      const recent = recentCache.cached * baselineCache.input;
      const denominator = baselineCache.input * recentCache.input;
      if (100n * (baseline - recent) >= 20n * denominator) {
        const baselineRate =
          Number(baselineCache.cached) / Number(baselineCache.input);
        const recentRate =
          Number(recentCache.cached) / Number(recentCache.input);
        observations.push(
          `缓存命中率下降 · ${percent.format(baselineRate)} → ${percent.format(recentRate)}`,
        );
      }
    }
    if (observations.length)
      reports.push({ keyID, revision: current.revision, observations });
  }
  return { state: "ready", reports, comparable, cacheComparable } as const;
}
