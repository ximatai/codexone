import type { Account } from "../account-management/api";

const modeOrder = { enabled: 0, draining: 1, disabled: 2 };
const names = new Intl.Collator("zh-CN", {
  numeric: true,
  sensitivity: "base",
});

// Only administrative changes should move a row while its trend is open.
export function compareQuotaAccounts(a: Account, b: Account) {
  const left = a.displayName?.trim() ?? "";
  const right = b.displayName?.trim() ?? "";
  return (
    modeOrder[a.mode] - modeOrder[b.mode] ||
    Number(!left) - Number(!right) ||
    names.compare(left, right) ||
    a.createdAtUnixSeconds - b.createdAtUnixSeconds ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}
