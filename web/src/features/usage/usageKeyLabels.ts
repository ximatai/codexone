import type * as api from "./api";
export const allKeysLabel = "全部 Key";

export function usageKeyLabels(ids: string[], options: api.UsageOptions) {
  const keys = new Map(options.keyOptions?.map((key) => [key.id, key]));
  const entries = ids.map((id) => {
    const key = keys.get(id);
    const name =
      id === "internal:quota-priming"
        ? "自动预热（系统）"
        : (key?.displayName ?? key?.principal ?? `主体未记录 · ${id}`);
    return {
      id,
      name,
      principal: key?.principal,
      status: key?.archived ? " · 已归档" : "",
    };
  });
  function countLabels(labels: string[]) {
    const counts = new Map([[allKeysLabel, 1]]);
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
    return counts;
  }
  const names = countLabels(entries.map(({ name, status }) => name + status));
  const qualified = entries.map(({ name, principal, status }) =>
    (names.get(name + status) ?? 0) > 1 && principal && principal !== name
      ? `${name} · ${principal}`
      : name,
  );
  const counts = countLabels(
    entries.map(({ status }, index) => qualified[index] + status),
  );
  const used = new Set(counts.keys());
  return new Map(
    entries.map(({ id, status }, index) => {
      const name = qualified[index];
      let label = name + status;
      if ((counts.get(label) ?? 0) > 1) {
        label = `${name} · ${id}${status}`;
        for (let suffix = 2; used.has(label); suffix++)
          label = `${name} · ${id} (${suffix})${status}`;
        used.add(label);
      }
      return [id, label];
    }),
  );
}
