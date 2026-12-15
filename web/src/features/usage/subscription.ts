import { fetchExportPage, type UsageFilters, type UsageRow } from "./api";

// USD per million tokens. These are comparison presets, never admission prices.
export type Prices = [string, string, string];
export const presets = new Map<string, Prices>([
  ["gpt-6.3-astra", ["8", "0.4", "40"]],
  ["gpt-6.2-sol", ["2", "0.1", "10"]],
  ["gpt-6.1-sol", ["2", "0.1", "10"]],
  ["gpt-6.1-terra", ["1", "0.05", "5"]],
  ["gpt-6-luna", ["0.1", "0.01", "0.5"]],
]);

type Group = { count: number; input: bigint; cached: bigint; output: bigint };
export function newSample() {
  return {
    groups: new Map<string, Group>(),
    admitted: 0,
    excluded: 0,
    assumed: 0,
    long: 0,
    fast: 0,
    ultra: 0,
  };
}
export type Sample = ReturnType<typeof newSample>;

export function addRow(sample: Sample, row: UsageRow) {
  if (row.kind !== "admitted") return;
  sample.admitted++;
  const m = row.metrics;
  const tier = row.actualServiceTier;
  const speed =
    tier === "priority" || tier === "fast"
      ? 2
      : tier === "ultrafast"
        ? 3
        : tier == null ||
            tier === "default" ||
            tier === "standard" ||
            tier === "auto"
          ? 1
          : 0;
  if (
    row.transport === "images" ||
    !row.model ||
    !speed ||
    row.completeness !== "complete" ||
    m.inputTokens == null ||
    m.outputTokens == null ||
    m.cachedTokens == null ||
    BigInt(m.cachedTokens) > BigInt(m.inputTokens) ||
    BigInt(m.images ?? 0) > 0n ||
    m.imageInputTokens != null ||
    m.imageOutputTokens != null ||
    row.svgAuthorModel ||
    m.svgInputTokens != null ||
    m.svgOutputTokens != null
  ) {
    sample.excluded++;
    return;
  }
  if (!sample.groups.has(row.model) && sample.groups.size >= 64)
    throw new SampleLimit();
  const input = BigInt(m.inputTokens),
    cached = BigInt(m.cachedTokens);
  const long = input > 272000n;
  if (long) sample.long++;
  if (tier == null) sample.assumed++;
  if (speed === 2) sample.fast++;
  if (speed === 3) sample.ultra++;
  const group = sample.groups.get(row.model) ?? {
    count: 0,
    input: 0n,
    cached: 0n,
    output: 0n,
  };
  // Half-token units keep the 1.5x long output multiplier exact until display.
  const factor = BigInt(speed) * (long ? 4n : 2n);
  group.input += (input - cached) * factor;
  group.cached += cached * factor;
  group.output += BigInt(m.outputTokens) * BigInt(speed) * (long ? 3n : 2n);
  group.count++;
  sample.groups.set(row.model, group);
}

export function dollars(value: string) {
  if (!/^\d{1,7}(?:\.\d{1,6})?$/.test(value)) return null;
  return Number(value);
}
export function cost(group: Group, prices: Prices) {
  if (prices.some((value) => dollars(value) === null)) return null;
  const [input, cached, output] = prices.map((value) =>
    BigInt(Math.round(Number(value) * 1e6)),
  );
  return (
    Number(
      group.input * input + group.cached * cached + group.output * output,
    ) / 2e12
  );
}

export class SampleLimit extends Error {}
export async function collectSample(
  filters: UsageFilters,
  signal: AbortSignal,
  progress: (n: number) => void,
) {
  const sample = newSample();
  let cursor: string | null = null;
  const seen = new Set<string>();
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  for (let page = 0; page < 200; page++) {
    bounded.throwIfAborted();
    const data = await fetchExportPage(filters, cursor, bounded);
    bounded.throwIfAborted();
    for (const row of data.rows) addRow(sample, row);
    progress(page * 100 + data.rows.length);
    if (!data.nextCursor) return sample;
    if (seen.has(data.nextCursor)) throw new Error("repeated cursor");
    cursor = data.nextCursor;
    seen.add(cursor);
  }
  throw new SampleLimit();
}

export function compare(api: number, monthly: number, seconds: number) {
  if (!(seconds > 0 && monthly > 0 && api > 0)) return null;
  const fraction = seconds / (30 * 86400);
  const plan = monthly * fraction;
  return {
    plan,
    projected: api / fraction,
    saving: api - plan,
    ratio: api / plan,
  };
}
