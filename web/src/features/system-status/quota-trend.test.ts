import { expect, test } from "vitest";
import { quotaProjection } from "../account-management/quota";
import {
  matchQuotaHistory,
  predictQuota,
  quotaSegments,
  type QuotaSample,
} from "./quota-trend";

test("fits recent samples and keeps true zero readings", () => {
  const samples: QuotaSample[] = Array.from({ length: 13 }, (_, i) => [
    3600 + i * 300,
    24 - 2 * i,
  ]);
  const prediction = predictQuota(samples, 1);
  expect(prediction.state).toBe("ready");
  expect(prediction.rate).toBeCloseTo(2 / 300);
  expect(quotaSegments(samples).at(-1)?.at(-1)).toEqual([7200, 0]);
});

test("does not count a long data gap as observed time", () => {
  const samples: QuotaSample[] = [
    [3600, 50],
    [3900, 48],
    [6900, 25],
    [7200, 20],
  ];
  expect(quotaSegments(samples)).toHaveLength(2);
  expect(predictQuota(samples, 1)).toEqual({ state: "coverage" });
});

test("labels a single observed step as coarse and leaves flat readings unpredicted", () => {
  const samples: QuotaSample[] = [
    [5400, 20],
    [6000, 20],
    [6600, 19],
    [7200, 19],
  ];
  const prediction = predictQuota(samples, 1);
  expect(prediction.state).toBe("coarse");
  expect(prediction.rate).toBe(1 / 1800);
  expect(
    predictQuota(
      samples.map(([at]) => [at, 20]),
      1,
    ).state,
  ).toBe("coverage");
});

test("excludes a drop during an observation gap from the estimated speed", () => {
  const samples: QuotaSample[] = Array.from({ length: 33 }, (_, i) => [
    3600 + i * 900,
    100 - i - (i >= 17 ? 40 : 0),
  ]);
  samples.splice(16, 1);
  const prediction = predictQuota(samples, 8);
  expect(prediction.state).toBe("coarse");
  expect(prediction.rate).toBeCloseTo(1 / 900, 8);
});

test("does not extrapolate with two fortunate snapshots or borrow across a reset", () => {
  expect(
    predictQuota(
      [
        [3600, 50],
        [4500, 40],
      ],
      1,
    ),
  ).toEqual({ state: "coverage" });
  const currentCycle = {
    reset: 18000,
    duration: 7200,
    samples: [[12000, 60]] as QuotaSample[],
  };
  expect(matchQuotaHistory(currentCycle, 18001, 7200)).toEqual(currentCycle);
  expect(matchQuotaHistory(currentCycle, 25200, 7200)).toBeUndefined();
  expect(
    matchQuotaHistory(
      {
        ...currentCycle,
        samples: [
          [10200, 65],
          [12000, 60],
        ],
      },
      18000,
      7200,
    ),
  ).toBeUndefined();
});

test("estimates exhaustion and remaining before reset from the last real observation", () => {
  expect(quotaProjection([3600, 30], 0.01, 7200)).toEqual({
    exhaustionAt: 6600,
    remainingAtReset: 0,
  });
  expect(quotaProjection([3600, 50], 0.01, 7200)).toEqual({
    exhaustionAt: 8600,
    remainingAtReset: 14,
  });
});
