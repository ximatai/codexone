import type { Account } from "./api";
import { quotaStale, quotaWindowLabel } from "./quota";

export function accountBlock(account: Account) {
  if (account.mode === "draining") return "排空中";
  if (account.mode !== "enabled") return "已停用";
  if (account.authorization === "refreshing") return "刷新中";
  if (
    account.authorization !== "ready" ||
    account.observability?.health.authenticationRejected
  )
    return "待授权";
  if ((account.inFlight ?? 0) >= 16) return "并发已满";
  return null;
}
export function available(account: Account) {
  if (accountBlock(account)) return false;
  const observation = account.observability;
  if (
    !observation ||
    observation.quota.state !== "fresh" ||
    observation.quota.failure ||
    quotaStale(observation)
  )
    return true;
  const limit = observation.quota.limits.find((l) => l.id === "codex");
  return (
    !limit ||
    !(
      limit.allowed === false ||
      limit.limitReached ||
      [limit.primary, limit.secondary].some(
        (w) => w?.usedPercent != null && w.usedPercent >= 100,
      )
    )
  );
}
export function recoveryEvents(
  accounts: Account[],
  now: number,
  monotonic = performance.now(),
) {
  const rows: {
    id: string;
    label: string;
    at: number;
    used: number | null;
    stale: boolean;
    blocked: string | null;
  }[] = [];
  for (const account of accounts) {
    const obs = account.observability;
    if (!obs) continue;
    const block = accountBlock(account);
    for (const c of obs.health.cooldowns ?? []) {
      if (c.untilUnixSeconds > now)
        rows.push({
          id: account.id,
          label: c.model + " 冷却结束",
          at: c.untilUnixSeconds,
          used: null,
          stale: false,
          blocked: block,
        });
    }
    const stale =
      obs.quota.state !== "fresh" ||
      !!obs.quota.failure ||
      quotaStale(obs, monotonic);
    for (const limit of obs.quota.limits) {
      for (const [i, w] of [limit.primary, limit.secondary].entries()) {
        const at = w?.resetsAtUnixSeconds;
        if (!w || !at || at <= now) continue;
        rows.push({
          id: account.id,
          at,
          used: w.usedPercent,
          stale,
          blocked: block,
          label:
            (limit.id === "codex" ? "" : limit.id + " · ") +
            quotaWindowLabel(w.durationSeconds, i ? "第二窗口" : "第一窗口") +
            "重置",
        });
      }
    }
  }
  return rows.sort((a, b) => a.at - b.at);
}
