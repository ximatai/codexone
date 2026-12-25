import { ManagementError, request } from "../../shared/management";
import {
  businessDate,
  readBusinessDay,
  type BusinessDay,
} from "../../shared/business-day";
const incompleteReasons = [
  "max_output_tokens",
  "max_messages",
  "content_filter",
  "steered",
  "interrupted",
  "unspecified",
] as const;
export interface UsageFilters {
  offsetMinutes?: number;
  start: string;
  end: string;
  key: string;
  model: string;
  client?: string;
  clientVersion?: string;
  transport?: string;
  fault?: string;
  account?: string;
  reasoningEffort?: string;
  outcome?: string;
  mode: string;
  failure: string;
  state: string;
  failedOnly: boolean;
  rejectedOnly?: boolean;
  rejectionGroup?: string;
  range?: "24h";
  window?: { start: number; end: number };
}
export interface Metrics {
  svgInputTokens?: string | null;
  svgOutputTokens?: string | null;
  svgReasoningTokens?: string | null;
  priceCompleteness?: string | null;
  imageInputTextTokens?: string | null;
  imageInputImageTokens?: string | null;
  imageInputTokens?: string | null;
  imageOutputTokens?: string | null;
  inputTokens: string | null;
  outputTokens: string | null;
  cachedTokens: string | null;
  images: string | null;
  apiPicos?: string | null;
  apiPriced?: number;
  estimatedMicros: string | null;
}
export interface UsageKeyTokens {
  keyID: string;
  inputTokens: string | null;
  outputTokens: string | null;
  incomplete: boolean;
}
export interface UsageReport {
  businessDay?: BusinessDay;
  timezone?: string;
  startUnixSeconds: number;
  endUnixSeconds: number;
  totals: {
    averageFirstEventMilliseconds?: number | null;
    p95FirstEventMilliseconds?: number | null;
    averageTotalMilliseconds?: number | null;
    admitted: number;
    recordedRejections: number;
    inFlight: number;
    unknown: number;
    usageUnknown?: number;
    unknownReasons?: Record<string, number>;
    complete: number;
    partial: number;
    unavailable: number;
    failed: number;
    cancelled: number;
    historicalWithoutTime: number;
    unresolvedExposureMicros: string;
    metrics: Metrics;
  };
  lifetimeGovernance: {
    keyID: string | null;
    inFlight: number;
    unknown: number;
    exposureMicros: string;
  };
  buckets: {
    atUnixSeconds: number;
    admitted: number;
    inputTokens?: string | null;
    outputTokens?: string | null;
    apiPicos?: string | null;
    apiPriced?: number;
    estimatedMicros?: string | null;
    priceIncomplete?: boolean;
    recordedRejections: number;
    unresolved: number;
  }[];
  rejectionCounts?: { failure: string; reason: string | null; count: number }[];
  keyTokens?: UsageKeyTokens[];
  rows: {
    clientKind?: string | null;
    clientVersion?: string | null;
    transport?: string | null;
    fault?: string | null;
    queueMilliseconds?: number | null;
    preparationMilliseconds?: number | null;
    connectMilliseconds?: number | null;
    cooldownSeconds?: number | null;
    connectionReused?: boolean | null;
    dispatchStarted?: boolean | null;
    httpFallback?: boolean | null;
    reasoningEffort?: string | null;
    selectedReasoningEffort?: string | null;
    serviceTier?: string | null;
    actualServiceTier?: string | null;
    upstreamIncompleteReason?: (typeof incompleteReasons)[number] | null;
    requestMetadataRecorded?: boolean;
    svgAuthorModel?: string | null;
    usageMissingReasons?: string[];
    kind: "admitted" | "rejected";
    id: string;
    atUnixSeconds: number;
    displayName?: string | null;
    principal?: string | null;
    firstEventMilliseconds?: number | null;
    firstTokenMilliseconds?: number | null;
    firstTextMilliseconds?: number | null;
    totalMilliseconds?: number | null;
    keyID: string;
    model: string | null;
    mode: string;
    accountID: string | null;
    routingReason?: string | null;
    sessionChange?: string | null;
    requestID: string | null;
    state: string | null;
    outcome: string | null;
    failure: string | null;
    rejectionReason?: string | null;
    rejectionStage?: string | null;
    completeness: string | null;
    metrics: Metrics;
  }[];
  nextCursor: string | null;
}
export interface UsageOptions {
  businessDay?: BusinessDay;
  defaultReasoningEfforts?: Record<string, string>;
  keys: string[];
  keyOptions?: {
    archived?: boolean;
    id: string;
    displayName?: string | null;
    principal: string | null;
  }[];
  models: string[];
  failures: string[];
}
const invalid = () => new ManagementError(0, "invalid_response");
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalid();
  return value as Record<string, unknown>;
}
function integer(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > maximum
  )
    throw invalid();
  return value;
}
function text(value: unknown, maximum = 256): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    new TextEncoder().encode(value).length > maximum ||
    value.includes("\0")
  )
    throw invalid();
  return value;
}
function nullableText(value: unknown, maximum = 256): string | null {
  return value === null ? null : text(value, maximum);
}
function metric(value: unknown): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    !/^(0|[1-9][0-9]{0,18})$/.test(value) ||
    BigInt(value) > 9223372036854775807n
  )
    throw invalid();
  return value;
}
function requiredMetric(value: unknown): string {
  const result = metric(value);
  if (result === null) throw invalid();
  return result;
}
function metrics(raw: unknown): Metrics {
  const value = object(raw);
  return {
    svgInputTokens: metric(value.svgInputTokens ?? null),
    svgOutputTokens: metric(value.svgOutputTokens ?? null),
    svgReasoningTokens: metric(value.svgReasoningTokens ?? null),
    priceCompleteness: optionalEnum(value.priceCompleteness ?? null, [
      "complete",
      "partial",
      "unavailable",
    ]),
    imageInputTextTokens: metric(value.imageInputTextTokens ?? null),
    imageInputImageTokens: metric(value.imageInputImageTokens ?? null),
    imageInputTokens: metric(value.imageInputTokens ?? null),
    imageOutputTokens: metric(value.imageOutputTokens ?? null),
    inputTokens: metric(value.inputTokens),
    outputTokens: metric(value.outputTokens),
    cachedTokens: metric(value.cachedTokens),
    images: metric(value.images),
    ...apiPrice(value),
    estimatedMicros: metric(value.estimatedMicros),
  };
}
function oneOf(value: unknown, values: string[]): string {
  if (typeof value !== "string" || !values.includes(value)) throw invalid();
  return value;
}
function optionalEnum(value: unknown, values: string[]): string | null {
  return value === null ? null : oneOf(value, values);
}
export type UsageRow = UsageReport["rows"][number];
function nullableBoolean(raw: unknown): boolean | null {
  if (raw == null) return null;
  if (typeof raw !== "boolean") throw invalid();
  return raw;
}
function elapsed(value: unknown) {
  return value == null ? null : integer(value);
}
function parseRows(list: unknown[], start: number, end: number): UsageRow[] {
  return list.map((raw) => {
    const item = object(raw);
    const kind = oneOf(item.kind, ["admitted", "rejected"]) as
      "admitted" | "rejected";
    const at = integer(item.atUnixSeconds, 1_000_000_000_000);
    if (at < start || at >= end || (kind === "rejected" && item.state !== null))
      throw invalid();
    return {
      reasoningEffort: metadataValue(item.reasoningEffort),
      selectedReasoningEffort: metadataValue(item.selectedReasoningEffort),
      serviceTier: metadataValue(item.serviceTier),
      actualServiceTier: metadataValue(item.actualServiceTier),
      upstreamIncompleteReason:
        incompleteReasons.find(
          (reason) => reason === item.upstreamIncompleteReason,
        ) ?? null,
      requestMetadataRecorded: (() => {
        if (item.requestMetadataRecorded === undefined) return false;
        if (typeof item.requestMetadataRecorded !== "boolean") throw invalid();
        return item.requestMetadataRecorded;
      })(),
      kind,
      id: text(item.id),
      atUnixSeconds: at,
      displayName: nullableText(item.displayName ?? null, 256),
      principal: nullableText(item.principal ?? null, 64),
      firstEventMilliseconds:
        item.firstEventMilliseconds == null
          ? null
          : integer(item.firstEventMilliseconds),
      firstTokenMilliseconds:
        item.firstTokenMilliseconds == null
          ? null
          : integer(item.firstTokenMilliseconds),
      firstTextMilliseconds:
        item.firstTextMilliseconds == null
          ? null
          : integer(item.firstTextMilliseconds),
      totalMilliseconds:
        item.totalMilliseconds == null ? null : integer(item.totalMilliseconds),
      keyID: text(item.keyID),
      model: nullableText(item.model, 128),
      mode: oneOf(item.mode, ["generation", "warmup", "compact", "priming"]),
      accountID: nullableText(item.accountID),
      clientKind: optionalEnum(item.clientKind ?? null, [
        "cli",
        "exec",
        "desktop",
        "vscode",
        "sdk",
        "other_codex",
        "non_codex",
      ]),
      clientVersion: (() => {
        const version = nullableText(item.clientVersion ?? null, 32);
        if (version && !/^\d+(?:\.\d+)+$/.test(version)) throw invalid();
        return version;
      })(),
      transport: optionalEnum(item.transport ?? null, [
        "http",
        "websocket",
        "bridge",
        "images",
      ]),
      fault: optionalEnum(item.fault ?? null, [
        "quota_exhausted",
        "overloaded",
        "model_unavailable",
        "connection_failed",
      ]),
      queueMilliseconds: elapsed(item.queueMilliseconds),
      preparationMilliseconds: elapsed(item.preparationMilliseconds),
      connectMilliseconds: elapsed(item.connectMilliseconds),
      cooldownSeconds: elapsed(item.cooldownSeconds),
      dispatchStarted: nullableBoolean(item.dispatchStarted),
      connectionReused: nullableBoolean(item.connectionReused),
      httpFallback: nullableBoolean(item.httpFallback),
      routingReason: nullableText(item.routingReason ?? null, 32),
      sessionChange: nullableText(item.sessionChange ?? null, 32),
      requestID: nullableText(item.requestID),
      state: optionalEnum(item.state, [
        "intent",
        "unknown",
        "settled",
        "closed_unknown",
      ]),
      outcome: optionalEnum(item.outcome, ["succeeded", "failed", "cancelled"]),
      failure: nullableText(item.failure, 64),
      rejectionReason: nullableText(item.rejectionReason ?? null, 64),
      rejectionStage: optionalEnum(item.rejectionStage ?? null, [
        "validation",
        "routing",
      ]),
      svgAuthorModel: nullableText(item.svgAuthorModel ?? null, 128),
      usageMissingReasons: (() => {
        const reasons = item.usageMissingReasons ?? [];
        if (!Array.isArray(reasons) || reasons.length > 8) throw invalid();
        return reasons.map((reason) => text(reason, 64));
      })(),
      completeness: optionalEnum(item.completeness, ["complete", "partial"]),
      metrics: metrics(item.metrics),
    };
  });
}

export function parseUsage(raw: unknown): UsageReport {
  const value = object(raw),
    totals = object(value.totals),
    lifetime = object(value.lifetimeGovernance),
    policy = object(value.diagnosticsPolicy);
  const start = integer(value.startUnixSeconds, 1_000_000_000_000),
    end = integer(value.endUnixSeconds, 1_000_000_000_000);
  if (
    !readBusinessDay(value) ||
    end <= start ||
    end - start > 31 * 86400 ||
    start % 3600 ||
    end % 3600 ||
    lifetime.scope !== "key_only_all_time" ||
    policy.days !== 30 ||
    policy.maximum !== 10000 ||
    policy.mayOmitUnderLoad !== true ||
    !Array.isArray(value.buckets) ||
    value.buckets.length !== (end - start) / 3600 ||
    !Array.isArray(value.rows) ||
    value.rows.length > 100
  )
    throw invalid();
  function latency(raw: unknown): number | null {
    if (raw == null) return null;
    if (
      typeof raw !== "number" ||
      !Number.isFinite(raw) ||
      raw < 0 ||
      raw > Number.MAX_SAFE_INTEGER
    )
      throw invalid();
    return raw;
  }
  const resultTotals = {
    averageFirstEventMilliseconds: latency(
      totals.averageFirstEventMilliseconds,
    ),
    p95FirstEventMilliseconds: latency(totals.p95FirstEventMilliseconds),
    averageTotalMilliseconds: latency(totals.averageTotalMilliseconds),
    admitted: integer(totals.admitted),
    recordedRejections: integer(totals.recordedRejections),
    inFlight: integer(totals.inFlight),
    unknown: integer(totals.unknown),
    usageUnknown: integer(totals.usageUnknown ?? totals.unknown),
    unknownReasons: Object.fromEntries(
      Object.entries(object(totals.unknownReasons ?? {})).map(
        ([reason, count]) => [text(reason, 64), integer(count)],
      ),
    ),
    complete: integer(totals.complete),
    partial: integer(totals.partial),
    unavailable: integer(totals.unavailable),
    failed: integer(totals.failed),
    cancelled: integer(totals.cancelled),
    historicalWithoutTime: integer(totals.historicalWithoutTime),
    unresolvedExposureMicros: requiredMetric(totals.unresolvedExposureMicros),
    metrics: metrics(totals.metrics),
  };
  if (
    (totals.usageUnknown !== undefined &&
      (resultTotals.usageUnknown > resultTotals.admitted ||
        Object.values(resultTotals.unknownReasons).reduce(
          (sum, count) => sum + count,
          0,
        ) !== resultTotals.usageUnknown)) ||
    resultTotals.complete + resultTotals.partial + resultTotals.unavailable !==
      resultTotals.admitted ||
    resultTotals.inFlight + resultTotals.unknown > resultTotals.admitted ||
    resultTotals.failed + resultTotals.cancelled > resultTotals.admitted
  )
    throw invalid();
  const buckets = value.buckets.map((raw, index) => {
    const item = object(raw);
    const at = integer(item.atUnixSeconds, 1_000_000_000_000);
    if (at !== start + index * 3600) throw invalid();
    return {
      atUnixSeconds: at,
      inputTokens: metric(item.inputTokens ?? null),
      outputTokens: metric(item.outputTokens ?? null),
      ...apiPrice(item),
      estimatedMicros: metric(item.estimatedMicros ?? null),
      priceIncomplete: nullableBoolean(item.priceIncomplete) ?? false,
      admitted: integer(item.admitted),
      recordedRejections: integer(item.recordedRejections),
      unresolved: integer(item.unresolved),
    };
  });
  if (
    buckets.reduce((sum, item) => sum + item.admitted, 0) !==
      resultTotals.admitted ||
    buckets.reduce((sum, item) => sum + item.recordedRejections, 0) !==
      resultTotals.recordedRejections ||
    buckets.reduce((sum, item) => sum + item.unresolved, 0) !==
      resultTotals.inFlight + resultTotals.unknown
  )
    throw invalid();
  const rows = parseRows(value.rows, start, end);
  const rawRejections = value.rejectionCounts ?? [];
  if (!Array.isArray(rawRejections) || rawRejections.length > 256)
    throw invalid();
  const rejectionCounts = rawRejections.map((raw) => {
    const item = object(raw);
    return {
      failure: text(item.failure, 64),
      reason: nullableText(item.reason, 64),
      count: integer(item.count, 10_000),
    };
  });
  const next = nullableText(value.nextCursor, 512);
  if (next && !/^[A-Za-z0-9_-]+$/.test(next)) throw invalid();
  const rawKeyTokens = value.keyTokens;
  let keyTokens: UsageKeyTokens[] | undefined;
  if (rawKeyTokens != null) {
    if (!Array.isArray(rawKeyTokens) || rawKeyTokens.length > 256)
      throw invalid();
    keyTokens = rawKeyTokens.map((raw) => {
      const row = object(raw);
      if (typeof row.incomplete !== "boolean") throw invalid();
      return {
        keyID: text(row.keyID),
        inputTokens: metric(row.inputTokens),
        outputTokens: metric(row.outputTokens),
        incomplete: row.incomplete,
      };
    });
    if (new Set(keyTokens.map((row) => row.keyID)).size !== keyTokens.length)
      throw invalid();
  }
  return {
    businessDay: readBusinessDay(value),
    timezone: value.timezone as string,
    startUnixSeconds: start,
    endUnixSeconds: end,
    totals: resultTotals,
    lifetimeGovernance: {
      keyID: nullableText(lifetime.keyID),
      inFlight: integer(lifetime.inFlight),
      unknown: integer(lifetime.unknown),
      exposureMicros: requiredMetric(lifetime.exposureMicros),
    },
    buckets,
    rejectionCounts,
    keyTokens,
    rows,
    nextCursor: next,
  };
}
export function defaults(offsetMinutes = 0): UsageFilters {
  return {
    start: businessDate(Date.now() / 1000 - 6 * 86400, offsetMinutes),
    end: businessDate(Date.now() / 1000, offsetMinutes),
    key: "",
    model: "",
    mode: "",
    failure: "",
    state: "",
    failedOnly: false,
  };
}
export function usageParameters(
  filters: UsageFilters,
  cursor: string | null = null,
): URLSearchParams {
  function day(value: string) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
      throw new ManagementError(400, "invalid_range");
    const epoch = Date.parse(value + "T00:00:00Z");
    if (
      !Number.isFinite(epoch) ||
      epoch < 0 ||
      new Date(epoch).toISOString().slice(0, 10) !== value
    )
      throw new ManagementError(400, "invalid_range");
    return epoch / 1000 - (filters.offsetMinutes ?? 0) * 60;
  }
  const currentHour = Math.floor(Date.now() / 3600000) * 3600;
  const start =
      filters.window?.start ??
      (filters.range === "24h" ? currentHour - 86400 : day(filters.start)),
    end =
      filters.window?.end ??
      (filters.range === "24h" ? currentHour : day(filters.end) + 86400);
  if (end <= start || end - start > 31 * 86400)
    throw new ManagementError(400, "invalid_range");
  const parameters = new URLSearchParams({
    start: String(start),
    end: String(end),
    limit: "10",
  });
  for (const name of [
    "key",
    "model",
    "mode",
    "failure",
    "state",
    "account",
    "client",
    "clientVersion",
    "transport",
    "fault",
    "reasoningEffort",
    "outcome",
  ] as const)
    if (filters[name]?.trim()) parameters.set(name, filters[name]!.trim());
  if (filters.failedOnly) parameters.set("failedOnly", "true");
  if (filters.rejectedOnly) {
    parameters.set("rejectedOnly", "true");
    if (filters.rejectionGroup)
      parameters.set("rejectionGroup", filters.rejectionGroup);
  }
  if (cursor) parameters.set("after", cursor);
  return parameters;
}
export async function fetchUsage(
  filters: UsageFilters,
  cursor: string | null,
  signal?: AbortSignal,
): Promise<UsageReport> {
  return parseUsage(
    await request("/api/usage?" + usageParameters(filters, cursor), { signal }),
  );
}
export async function fetchExportPage(
  filters: UsageFilters,
  cursor: string | null,
  signal: AbortSignal,
) {
  const params = usageParameters(filters, cursor);
  params.set("pageOnly", "true");
  params.set("limit", "100");
  const value = object(await request("/api/usage?" + params, { signal }));
  if (!Array.isArray(value.rows) || value.rows.length > 100) throw invalid();
  const next = nullableText(value.nextCursor, 512);
  if (next && (next === cursor || value.rows.length !== 100)) throw invalid();
  return {
    rows: parseRows(
      value.rows,
      Number(params.get("start")),
      Number(params.get("end")),
    ),
    nextCursor: next,
  };
}

export type Dimension =
  | "model"
  | "account"
  | "key"
  | "client"
  | "clientVersion"
  | "transport"
  | "fault";
export async function fetchBreakdown(
  filters: UsageFilters,
  by: Dimension,
  signal?: AbortSignal,
) {
  const params = usageParameters(filters);
  params.delete("limit");
  params.set("by", by);
  const value = object(
    await request("/api/usage/breakdown?" + params, { signal }),
  );
  if (value.by !== by || !Array.isArray(value.rows) || value.rows.length > 52)
    throw invalid();
  return value.rows.map((raw) => {
    const item = object(raw);
    const requests = integer(item.requests),
      succeeded = integer(item.succeeded, requests),
      failed = integer(item.failed, requests),
      cancelled = integer(item.cancelled, requests);
    const name = nullableText(item.name);
    if (
      !requests ||
      succeeded + failed + cancelled > requests ||
      typeof item.other !== "boolean" ||
      (item.other && name !== null)
    )
      throw invalid();
    return {
      name,
      other: item.other,
      groups: integer(item.groups, requests),
      requests,
      succeeded,
      failed,
      cancelled,
      incomplete: integer(item.incomplete, requests),
      lastUnixSeconds: integer(item.lastUnixSeconds),
      metrics: metrics(item.metrics),
    };
  });
}
export type BreakdownRow = Awaited<ReturnType<typeof fetchBreakdown>>[number];

export async function fetchUsageOptions(
  signal?: AbortSignal,
): Promise<UsageOptions> {
  const value = object(await request("/api/usage/options", { signal }));
  function list(raw: unknown, maximum: number, length: number) {
    if (!Array.isArray(raw) || raw.length > maximum) throw invalid();
    const result = raw.map((item) => text(item, length));
    if (new Set(result).size !== result.length) throw invalid();
    return result;
  }
  const defaultReasoningEfforts = Object.fromEntries(
    Object.entries(object(value.defaultReasoningEfforts ?? {})).map(
      ([model, effort]) => {
        const value = metadataValue(effort);
        if (value === null) throw invalid();
        return [text(model, 128), value];
      },
    ),
  );
  return {
    businessDay: readBusinessDay({
      ...value,
      timezone: value.timezone ?? "UTC",
    }),
    defaultReasoningEfforts,
    keys: list(value.keys, 256, 256),
    keyOptions:
      value.keyOptions === undefined
        ? undefined
        : (() => {
            if (
              !Array.isArray(value.keyOptions) ||
              value.keyOptions.length > 256
            )
              throw invalid();
            return value.keyOptions.map((raw) => {
              const item = object(raw);
              return {
                archived:
                  item.archived === undefined
                    ? false
                    : typeof item.archived === "boolean"
                      ? item.archived
                      : (() => {
                          throw invalid();
                        })(),
                id: text(item.id),
                displayName: nullableText(item.displayName ?? null, 256),
                principal: nullableText(item.principal, 64),
              };
            });
          })(),
    models: list(value.models, 48, 128),
    failures: list(value.failures, 32, 64),
  };
}

export interface KeyUsage {
  tokens?: string;
  tokenUsageIncomplete?: boolean;
  keyID: string;
  displayName?: string | null;
  principal: string | null;
  admitted: number;
  failed: number;
  pending: number;
  apiPicos?: string | null;
  apiPriced?: number;
  estimatedMicros: string | null;
  lastUsedAtUnixSeconds: number | null;
}
export async function fetchKeyUsage(signal?: AbortSignal) {
  const value = object(await request("/api/usage/keys", { signal }));
  const start = integer(value.startUnixSeconds),
    end = integer(value.endUnixSeconds);
  if (
    !readBusinessDay(value) ||
    (start + readBusinessDay(value).offsetMinutes * 60) % 86400 ||
    end - start !== 86400 ||
    !Array.isArray(value.keys) ||
    value.keys.length > 256
  )
    throw invalid();
  const keys: KeyUsage[] = value.keys.map((raw) => {
    const item = object(raw);
    return {
      keyID: text(item.keyID),
      displayName: nullableText(item.displayName ?? null, 256),
      principal: nullableText(item.principal, 64),
      tokens:
        item.tokens === undefined
          ? undefined
          : (metric(item.tokens) ?? undefined),
      tokenUsageIncomplete: item.tokenUsageIncomplete !== false,
      admitted: integer(item.admitted),
      failed: integer(item.failed),
      pending: integer(item.pending),
      ...(item.apiPriced === undefined ? {} : apiPrice(item)),
      estimatedMicros: metric(item.estimatedMicros),
      lastUsedAtUnixSeconds:
        item.lastUsedAtUnixSeconds === null
          ? null
          : integer(item.lastUsedAtUnixSeconds),
    };
  });
  return { keys, end };
}

function metadataValue(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== "string" || !/^[a-z0-9_-]{1,32}$/.test(raw))
    throw invalid();
  return raw;
}

function performanceGroup(raw: unknown) {
  const row = object(raw);
  const requests = integer(row.requests, 10_000),
    succeeded = integer(row.succeeded, requests);
  const metric = (key: string, count: number) => {
    const value = row[key];
    if (count === 0 && value === null) return null;
    if (
      !count ||
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < 0
    )
      throw invalid();
    return value;
  };
  const tokenSamples = integer(row.tokenSamples, succeeded),
    textSamples = integer(row.textSamples, succeeded),
    totalSamples = integer(row.totalSamples, succeeded),
    rateSamples = integer(row.rateSamples, succeeded),
    generationSamples = integer(row.generationSamples ?? 0, succeeded);
  const cacheSamples = integer(row.cacheSamples ?? 0, requests);
  const cacheHitPercent =
    row.cacheHitPercent === undefined && cacheSamples === 0
      ? null
      : metric("cacheHitPercent", cacheSamples);
  if (cacheHitPercent !== null && cacheHitPercent > 100) throw invalid();
  return {
    name: nullableText(row.name),
    requests,
    succeeded,
    cacheSamples,
    cacheHitPercent,
    tokenSamples,
    textSamples,
    totalSamples,
    rateSamples,
    tokenMedian: metric("tokenMedian", tokenSamples),
    tokenP95: metric("tokenP95", tokenSamples),
    textMedian: metric("textMedian", textSamples),
    totalMedian: metric("totalMedian", totalSamples),
    rateMedian: metric("rateMedian", rateSamples),
    generationSamples,
    generationMedian:
      row.generationMedian === undefined && generationSamples === 0
        ? null
        : metric("generationMedian", generationSamples),
  };
}
export type PerformanceGroup = ReturnType<typeof performanceGroup>;
export async function fetchPerformance(
  filters: UsageFilters,
  signal?: AbortSignal,
) {
  const params = usageParameters(filters);
  params.delete("limit");
  const data = object(
    await request("/api/usage/performance?" + params, { signal }),
  );
  const overall = performanceGroup(data.overall);
  function breakdown(raw: unknown) {
    const value = object(raw),
      count = integer(value.count, overall.requests);
    if (!Array.isArray(value.rows) || value.rows.length !== Math.min(64, count))
      throw invalid();
    return { count, rows: value.rows.map(performanceGroup) };
  }
  if (typeof data.truncated !== "boolean") throw invalid();
  const intervalSeconds = integer(data.intervalSeconds ?? 3600);
  const points = data.trend ?? [];
  if (
    ![3600, 86400].includes(intervalSeconds) ||
    !Array.isArray(points) ||
    points.length > 48
  )
    throw invalid();
  let previous = -1;
  const trend = points.map((raw) => {
    const entry = object(raw),
      atUnixSeconds = integer(entry.atUnixSeconds);
    if (
      atUnixSeconds <= previous ||
      atUnixSeconds < Number(params.get("start")) ||
      atUnixSeconds >= Number(params.get("end"))
    )
      throw invalid();
    previous = atUnixSeconds;
    return { atUnixSeconds, values: performanceGroup(entry.values) };
  });
  return {
    overall,
    truncated: data.truncated,
    intervalSeconds,
    trend,
    keys:
      data.keys === undefined ? { count: 0, rows: [] } : breakdown(data.keys),
    models: breakdown(data.models),
    accounts: breakdown(data.accounts),
  };
}

const costCounts = [
  "admitted",
  "priced",
  "missingUsage",
  "media",
  "missingPrice",
  "unsupportedTier",
  "unreportedTier",
  "missingWrites",
  "longContext",
  "standard",
  "fast",
  "ultrafast",
] as const;
const costMetrics = [
  "ordinaryPicos",
  "cacheReadPicos",
  "cacheWritePicos",
  "outputPicos",
  "apiPicos",
  "cacheReadSavingsPicos",
  "cacheWritePremiumPicos",
  "longContextPremiumPicos",
  "cachedTokens",
  "write30mTokens",
  "write12hTokens",
] as const;

function costTotals(raw: unknown) {
  const value = object(raw);
  const counts = {} as Record<(typeof costCounts)[number], number>;
  const metrics = {} as Record<(typeof costMetrics)[number], string>;
  for (const name of costCounts) counts[name] = integer(value[name], 100000);
  for (const name of costMetrics) {
    metrics[name] = costDecimal(value[name]);
  }
  return { ...counts, ...metrics };
}

export type CostTotals = ReturnType<typeof costTotals>;

function apiPrice(item: Record<string, unknown>) {
  const apiPicos = item.apiPicos == null ? null : costDecimal(item.apiPicos);
  const apiPriced = integer(item.apiPriced ?? 0);
  if ((apiPriced === 0) !== (apiPicos === null)) throw invalid();
  return { apiPicos, apiPriced };
}

function costDecimal(value: unknown) {
  const raw = text(value, 40);
  if (!/^\d+$/.test(raw)) throw invalid();
  return raw;
}

function costRepricing(raw: unknown) {
  const value = object(raw);
  function weights(raw: unknown): [string, string, string, string] {
    if (!Array.isArray(raw) || raw.length !== 4) throw invalid();
    return [
      costDecimal(raw[0]),
      costDecimal(raw[1]),
      costDecimal(raw[2]),
      costDecimal(raw[3]),
    ];
  }
  const rates = value.defaultRates;
  if (rates !== null && (!Array.isArray(rates) || rates.length !== 3))
    throw invalid();
  const defaultRates: [string, string, string] | null =
    rates === null
      ? null
      : [costDecimal(rates[0]), costDecimal(rates[1]), costDecimal(rates[2])];
  return {
    requests: integer(value.requests, 100000),
    weights: weights(value.weights),
    longContextWeights: weights(value.longContextWeights),
    defaultRates,
  };
}
export type CostRepricing = ReturnType<typeof costRepricing>;

export async function fetchForecastWeek(
  end: number,
  offset: number,
  signal: AbortSignal,
) {
  const value = object(
    await request("/api/usage/daily?days=7&end=" + end + "&forecast=true", {
      signal,
    }),
  );
  if (value.forecastOverLimit === true) return "over_limit" as const;
  if (
    readBusinessDay(value).offsetMinutes !== offset ||
    !Array.isArray(value.buckets) ||
    value.buckets.length !== 7
  )
    throw invalid();
  if (value.forecastHistory !== true) return null;
  let picos = 0n,
    priced = 0,
    admitted = 0;
  for (const [index, raw] of value.buckets.entries()) {
    const bucket = object(raw);
    if (bucket.atUnixSeconds !== end - (7 - index) * 86400) throw invalid();
    const count = integer(bucket.requests);
    const price = apiPrice(object(bucket.metrics));
    if (price.apiPriced > count) throw invalid();
    picos += BigInt(price.apiPicos ?? "0");
    priced += price.apiPriced;
    admitted += count;
  }
  return priced && picos > 0n
    ? { daily: Number(picos) / 7e12, priced, admitted }
    : null;
}

export async function fetchCostReport(
  filters: UsageFilters,
  signal?: AbortSignal,
) {
  const params = usageParameters(filters);
  params.delete("limit");
  const value = object(await request("/api/usage/cost?" + params, { signal }));
  const startUnixSeconds = integer(value.startUnixSeconds);
  const endUnixSeconds = integer(value.endUnixSeconds);
  if (
    startUnixSeconds !== Number(params.get("start")) ||
    endUnixSeconds < startUnixSeconds ||
    endUnixSeconds > Number(params.get("end")) ||
    typeof value.archived !== "boolean" ||
    typeof value.historicalWithoutTime !== "boolean"
  )
    throw invalid();

  function groups<T>(
    raw: unknown,
    parse: (entry: Record<string, unknown>) => T,
  ) {
    if (!Array.isArray(raw) || raw.length > 128) throw invalid();
    return raw.map((group) => {
      const entry = object(group);
      return {
        name: nullableText(entry.name),
        totals: costTotals(entry.totals),
        ...parse(entry),
      };
    });
  }

  return {
    priceVersion: text(value.priceVersion, 64),
    startUnixSeconds,
    endUnixSeconds,
    archived: value.archived,
    historicalWithoutTime: value.historicalWithoutTime,
    totals: costTotals(value.totals),
    byModel: groups(value.byModel, (entry) => ({
      repricing: costRepricing(entry.repricing),
    })),
    byKey: groups(value.byKey, () => ({})),
  };
}
