import { expect, test } from "vitest";
import { assessKeyAnomalies, collectKeySnapshot } from "./key-anomalies";
import type { KeySummaryReport } from "./round2-api";

type Overrides = Partial<KeySummaryReport["keys"][number]>;
const start = 86400;
function report(index: number, overrides?: Overrides): KeySummaryReport {
  const recent = Math.max(0, index - 9);
  return {
    timezone: "UTC",
    businessDay: { offsetMinutes: 0 },
    startUnixSeconds: start,
    endUnixSeconds: start * 2,
    keys: [
      {
        keyID: "synthetic-key",
        revision: 7,
        admitted: Math.min(index, 9) * 4 + recent * 20,
        succeeded: Math.min(index, 9) * 3 + recent * 5,
        failed: recent * 9,
        cancelled: recent * 5,
        pending: 1,
        inFlight: 0,
        inputTokens: String(5000 + index * 5000),
        cachedTokens: String(4000 + Math.min(index, 9) * 4000 + recent * 500),
        cacheUsageIncomplete: false,
        ...overrides,
      },
    ],
  };
}

function collect(
  count: number,
  overrides?: (i: number) => Overrides | undefined,
) {
  let history: ReturnType<typeof collectKeySnapshot> = [];
  for (let i = 0; i < count; i++)
    history = collectKeySnapshot(
      history,
      report(i, overrides?.(i)),
      start + 300 * i,
    );
  return history;
}

test("detects accelerated admissions, more failures and lower cache hit rate from deltas", () => {
  const result = assessKeyAnomalies(collect(13));
  expect(result).toMatchObject({
    state: "ready",
    reports: [
      {
        observations: [
          "请求量上升 · 每小时 48 → 240 次准入",
          "失败率上升 · 0% → 64.3%（27/42）",
          "缓存命中率下降 · 80% → 10%",
        ],
      },
    ],
  });
});

test("requires observed coverage, activity and complete cache totals", () => {
  expect(assessKeyAnomalies(collect(12))).toEqual({ state: "coverage" });
  expect(
    assessKeyAnomalies(
      collect(13, () => ({
        admitted: 1,
        succeeded: 0,
        failed: 0,
        cacheUsageIncomplete: true,
      })),
    ),
  ).toMatchObject({
    state: "ready",
    comparable: 0,
    cacheComparable: 0,
    reports: [],
  });
  expect(
    assessKeyAnomalies(
      collect(13, (i) =>
        i === 11 ? { cacheUsageIncomplete: true } : undefined,
      ),
    ),
  ).toMatchObject({
    state: "ready",
    cacheComparable: 0,
    reports: [
      {
        observations: [
          expect.stringContaining("请求量"),
          expect.stringContaining("失败率"),
        ],
      },
    ],
  });
});

test("rejects day changes, gaps, counter regressions and key revision changes", () => {
  const history = collect(13);
  expect(collectKeySnapshot(history, report(12), start + 3600)).toBe(history);
  expect(collectKeySnapshot(history, report(13), start + 4201)).toHaveLength(1);
  const nextDay = {
    ...report(0),
    startUnixSeconds: start * 2,
    endUnixSeconds: start * 3,
  };
  expect(collectKeySnapshot(history, nextDay, start * 2)).toHaveLength(1);
  expect(collectKeySnapshot(history, report(0), start * 2)).toEqual([]);
  for (const change of [{ admitted: 1 }, { revision: 8 }]) {
    expect(
      assessKeyAnomalies(collect(13, (i) => (i === 11 ? change : undefined))),
    ).toMatchObject({
      state: "ready",
      comparable: 0,
      cacheComparable: 0,
      reports: [],
    });
  }
});

test.each([
  {
    label: "20-point cache drop and 15-point failure rise",
    recentFailed: 29,
    recentCached: 7500,
    expected: ["失败率上升", "缓存命中率下降"],
  },
  {
    label: "just below the rate-change thresholds",
    recentFailed: 28,
    recentCached: 7501,
    expected: [],
  },
  {
    label: "exactly double the failure rate",
    recentFailed: 30,
    recentCached: 7501,
    baselineFailed: 15,
    expected: ["失败率上升"],
  },
  {
    label: "just under double despite a 15-point increase",
    recentFailed: 39,
    recentCached: 7501,
    baselineFailed: 20,
    expected: [],
  },
])(
  "assesses $label with exact counter ratios",
  ({ recentFailed, recentCached, baselineFailed = 14, expected }) => {
    const result = assessKeyAnomalies(
      collect(13, (index) => {
        const recent = index >= 12;
        const baseline = index >= 9;
        const failed =
          (baseline ? baselineFailed : 0) + (recent ? recentFailed : 0);
        const terminals = (baseline ? 100 : 0) + (recent ? 100 : 0);
        return {
          failed,
          admitted: terminals + Number(baseline),
          succeeded: terminals - failed,
          inputTokens: String(terminals * 100),
          cachedTokens: String(
            (baseline ? 9500 : 0) + (recent ? recentCached : 0),
          ),
        };
      }),
    );
    if (result.state !== "ready")
      throw new Error("Fixture coverage is incomplete");
    expect(
      result.reports.flatMap(({ observations }) =>
        observations.map((text) => text.split(" · ")[0]),
      ),
    ).toEqual(expected);
  },
);

test.each([true, false])(
  "requires 3x admissions at millisecond resolution (boundary: %s)",
  (threshold) => {
    let history: ReturnType<typeof collectKeySnapshot> = [];
    for (let index = 0; index <= 12; index++) {
      const admitted = index === 12 ? 40 : index >= 9 ? 20 : 0;
      history = collectKeySnapshot(
        history,
        report(index, {
          admitted,
          failed: 0,
          succeeded: 0,
          cacheUsageIncomplete: true,
        }),
        start +
          (index * 300000 +
            Math.floor(index / 3) +
            Number(!threshold && index === 12)) /
            1000,
      );
    }
    const result = assessKeyAnomalies(history);
    expect(result).toMatchObject({
      state: "ready",
      reports: threshold
        ? [{ observations: ["请求量上升 · 每小时 26.7 → 80 次准入"] }]
        : [],
    });
  },
);
