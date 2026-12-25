import type { AccountObservability } from "./observation-api";

export function quotaWindowLabel(seconds: number | null, fallback: string) {
  if (seconds === 18_000) return "5 小时额度";
  if (seconds === 604_800) return "每周额度";
  return seconds && seconds % 3600 === 0
    ? `${seconds / 3600} 小时额度`
    : fallback;
}

export function quotaStale(
  value: AccountObservability,
  now = performance.now(),
) {
  return (
    value.quota.state === "stale" ||
    (now - value.receivedAt) / 1000 >= value.quota.freshForSeconds
  );
}

export function quotaProjection(
  [at, remaining]: readonly [number, number],
  pointsPerSecond: number,
  reset: number,
) {
  return {
    exhaustionAt: at + remaining / pointsPerSecond,
    remainingAtReset: Math.max(0, remaining - pointsPerSecond * (reset - at)),
  };
}

export function resetPlanLabel(seconds: number) {
  const minutes = Math.ceil(seconds / 60);
  if (minutes <= 1) return "1 分钟内尝试自动使用重置卡";
  const hours = Math.floor(minutes / 60);
  const parts = [
    hours && hours + " 小时",
    minutes % 60 && (minutes % 60) + " 分钟",
  ].filter(Boolean);
  return "约 " + parts.join(" ") + "后尝试自动使用重置卡";
}
