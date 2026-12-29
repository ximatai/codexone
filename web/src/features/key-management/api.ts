import { ManagementError, request } from "../../shared/management";
export {
  ManagementError,
  fetchSession,
  login,
  logout,
} from "../../shared/management";
export type { AdminSession } from "../../shared/management";
export interface KeyLimits {
  tokens: number | null;
  active: number | null;
}
export interface ManagedKey {
  id: string;
  displayName?: string | null;
  principal: string;
  revision: number;
  enabled: boolean;
  stealth?: boolean;
  fastMode?: boolean;
  cliUsage?: { monthlyBudgetCents: number | null };
  models: string[] | null;
  reasoningEfforts?: Record<string, string[]>;
  visionInput?: boolean;
  imageGeneration?: boolean;
  imageModels?: string[] | null;
  limits: KeyLimits;
  createdAtUnixSeconds: number;
  expiresAtUnixSeconds?: number | null;
  archivedAtUnixSeconds?: number | null;
}
export interface ImagePermissions {
  reasoningEfforts?: Record<string, string[]>;
  visionInput?: boolean;
  imageGeneration?: boolean;
  imageModels?: string[] | null;
}
export interface KeyDraft extends ImagePermissions {
  stealth?: boolean;
  catalogRevision?: number;
  displayName?: string | null;
  principal: string;
  models: string[] | null;
  limits: KeyLimits;
}
export interface KeyOptions {
  supportsWebsockets?: boolean;
  catalogRevision?: number;
  models: string[];
  imageModels: string[];
  reasoningEfforts?: Record<string, string[]>;
}
export interface KeyCreated {
  key: ManagedKey;
  secret: string;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ManagementError(0, "invalid_response");
  return value as Record<string, unknown>;
}
function models(value: unknown, allowEmpty = false): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 32 ||
    (!allowEmpty && value.length === 0) ||
    !value.every(
      (id: unknown) =>
        typeof id === "string" &&
        id.length > 0 &&
        new TextEncoder().encode(id).length <= 128,
    ) ||
    new Set(value).size !== value.length
  )
    throw new ManagementError(0, "invalid_response");
  return value as string[];
}
function effortRanges(value: unknown): Record<string, string[]> {
  const entries = Object.entries(record(value));
  if (entries.length > 32) throw new ManagementError(0, "invalid_response");
  return Object.fromEntries(
    entries.map(([model, efforts]) => [model, models(efforts, true)]),
  );
}
function boundedNumber(
  value: unknown,
  minimum = 1,
  maximum = 1_000_000_000_000,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  )
    throw new ManagementError(0, "invalid_response");
  return value;
}
function boolean(value: unknown): boolean {
  if (typeof value !== "boolean")
    throw new ManagementError(0, "invalid_response");
  return value;
}
function limit(value: unknown): number | null {
  return value === null ? null : boundedNumber(value);
}
export function formatKeyLimit(value: number | null): string {
  return value === null ? "不限" : value.toLocaleString();
}
export function parseKey(value: unknown): ManagedKey {
  const data = record(value);
  const budget =
    data.cliUsage === undefined
      ? undefined
      : record(data.cliUsage).monthlyBudgetCents;
  if (data.cliUsage !== undefined && budget === undefined)
    throw new ManagementError(0, "invalid_response");
  if (
    typeof data.id !== "string" ||
    !/^[A-Za-z0-9._-]{1,64}$/.test(data.id) ||
    typeof data.principal !== "string" ||
    !/^[A-Za-z0-9._-]{1,64}$/.test(data.principal) ||
    typeof data.enabled !== "boolean"
  )
    throw new ManagementError(0, "invalid_response");
  const limits = record(data.limits);
  return {
    id: data.id,
    ...(data.expiresAtUnixSeconds === undefined
      ? {}
      : {
          expiresAtUnixSeconds:
            data.expiresAtUnixSeconds === null
              ? null
              : boundedNumber(data.expiresAtUnixSeconds),
        }),
    ...(data.displayName === undefined
      ? {}
      : {
          displayName:
            data.displayName === null
              ? null
              : typeof data.displayName === "string"
                ? data.displayName
                : (() => {
                    throw new ManagementError(0, "invalid_response");
                  })(),
        }),
    principal: data.principal,
    enabled: data.enabled,
    ...(data.stealth === undefined ? {} : { stealth: boolean(data.stealth) }),
    ...(budget === undefined
      ? {}
      : {
          cliUsage: {
            monthlyBudgetCents:
              budget === null ? null : boundedNumber(budget, 1, 999_999_999),
          },
        }),
    fastMode: data.fastMode === undefined ? false : boolean(data.fastMode),
    revision: boundedNumber(data.revision, 1, 1_000_000),
    createdAtUnixSeconds: boundedNumber(data.createdAtUnixSeconds, 0),
    archivedAtUnixSeconds:
      data.archivedAtUnixSeconds == null
        ? null
        : boundedNumber(data.archivedAtUnixSeconds),
    models:
      data.models === null
        ? null
        : models(data.models, data.imageGeneration === true),
    ...(data.reasoningEfforts === undefined
      ? {}
      : {
          reasoningEfforts: effortRanges(data.reasoningEfforts),
        }),
    visionInput:
      data.visionInput === undefined ? false : boolean(data.visionInput),
    imageGeneration:
      data.imageGeneration === undefined
        ? false
        : boolean(data.imageGeneration),
    imageModels:
      data.imageModels === null ? null : models(data.imageModels ?? [], true),
    limits: {
      tokens: limit(limits.tokens),
      active: limit(limits.active),
    },
  };
}
function parseCreated(value: unknown): KeyCreated {
  const data = record(value);
  if (
    typeof data.secret !== "string" ||
    !/^co1_[A-Za-z0-9_-]{43}$/.test(data.secret)
  )
    throw new ManagementError(0, "invalid_response");
  return { key: parseKey(data.key), secret: data.secret };
}
export async function fetchOptions(signal?: AbortSignal): Promise<KeyOptions> {
  const value = record(await request("/api/keys/options", { signal }));
  return {
    ...(value.supportsWebsockets === undefined
      ? {}
      : { supportsWebsockets: boolean(value.supportsWebsockets) }),
    models: models(value.models, true),
    imageModels: models(value.imageModels ?? [], true),
    reasoningEfforts: effortRanges(value.reasoningEfforts ?? {}),
    ...(value.catalogRevision == null
      ? {}
      : {
          catalogRevision: boundedNumber(
            value.catalogRevision,
            0,
            Number.MAX_SAFE_INTEGER,
          ),
        }),
  };
}
export async function fetchKeys(
  signal?: AbortSignal,
  archived: boolean | "all" = false,
): Promise<ManagedKey[]> {
  if (archived === "all") {
    const [current, history] = await Promise.all([
      fetchKeys(signal, false),
      fetchKeys(signal, true),
    ]);
    return [
      ...new Map([...current, ...history].map((key) => [key.id, key])).values(),
    ];
  }
  let after: string | null = null;
  const result = new Map<string, ManagedKey>();
  for (let page = 0; page < 5; page++) {
    const value = record(
      await request(
        "/api/keys" +
          (archived
            ? "?archived=true" +
              (after ? "&after=" + encodeURIComponent(after) : "")
            : after
              ? "?after=" + encodeURIComponent(after)
              : ""),
        { signal },
      ),
    );
    if (!Array.isArray(value.keys) || value.keys.length > 64)
      throw new ManagementError(0, "invalid_response");
    for (const item of value.keys) {
      const key = parseKey(item);
      result.set(key.id, key);
    }
    if (value.nextCursor === null) return [...result.values()];
    if (
      typeof value.nextCursor !== "string" ||
      !/^[A-Za-z0-9._-]{1,64}$/.test(value.nextCursor) ||
      value.nextCursor === after
    )
      throw new ManagementError(0, "invalid_response");
    after = value.nextCursor;
  }
  throw new ManagementError(0, "invalid_response");
}
export async function createKey(
  draft: KeyDraft,
  csrf: string,
  signal?: AbortSignal,
): Promise<KeyCreated> {
  return parseCreated(
    await request("/api/keys", { method: "POST", body: draft, csrf, signal }),
  );
}
export async function updateKey(
  key: ManagedKey,
  enabled: boolean,
  allowedModels: string[] | null,
  limits: KeyLimits,
  csrf: string,
  signal?: AbortSignal,
  capabilities: ImagePermissions & { catalogRevision?: number } = key,
): Promise<ManagedKey> {
  return parseKey(
    record(
      await request("/api/keys/" + encodeURIComponent(key.id), {
        method: "PUT",
        body: {
          revision: key.revision,
          enabled,
          models: allowedModels,
          limits,
          reasoningEfforts: capabilities.reasoningEfforts,
          catalogRevision: capabilities.catalogRevision,
          visionInput: capabilities.visionInput ?? false,
          imageGeneration: capabilities.imageGeneration ?? false,
          imageModels:
            capabilities.imageModels === undefined
              ? []
              : capabilities.imageModels,
        },
        csrf,
        signal,
      }),
    ).key,
  );
}
export async function rotateKey(
  key: ManagedKey,
  csrf: string,
  signal?: AbortSignal,
): Promise<KeyCreated> {
  return parseCreated(
    await request("/api/keys/" + encodeURIComponent(key.id) + "/rotate", {
      method: "POST",
      body: { revision: key.revision },
      csrf,
      signal,
    }),
  );
}

export async function setCliUsage(
  key: Pick<ManagedKey, "id" | "revision">,
  enabled: boolean,
  monthlyBudgetCents: number | null,
  csrf: string,
  signal?: AbortSignal,
): Promise<ManagedKey> {
  return parseKey(
    record(
      await request(`/api/keys/${encodeURIComponent(key.id)}/cli-usage`, {
        method: "PUT",
        body: { revision: key.revision, enabled, monthlyBudgetCents },
        csrf,
        signal,
      }),
    ).key,
  );
}
export async function setFastMode(
  key: Pick<ManagedKey, "id" | "revision">,
  fastMode: boolean,
  csrf: string,
  signal?: AbortSignal,
): Promise<ManagedKey> {
  return parseKey(
    record(
      await request(`/api/keys/${encodeURIComponent(key.id)}/fast-mode`, {
        method: "PUT",
        body: { revision: key.revision, fastMode },
        csrf,
        signal,
      }),
    ).key,
  );
}

export async function setExpiration(
  key: ManagedKey,
  expiresAtUnixSeconds: number | null,
  csrf: string,
  signal?: AbortSignal,
): Promise<ManagedKey> {
  return parseKey(
    record(
      await request("/api/keys/" + encodeURIComponent(key.id) + "/expiration", {
        method: "PUT",
        body: { revision: key.revision, expiresAtUnixSeconds },
        csrf,
        signal,
      }),
    ).key,
  );
}
export function matchesAvailability(
  key: ManagedKey,
  filter: string,
  now = Date.now() / 1000,
): boolean {
  if (filter === "" || filter === "all") return true;
  if (filter === "archived") return key.archivedAtUnixSeconds != null;
  if (key.archivedAtUnixSeconds != null) return false;
  const expiry = expirationState(key.expiresAtUnixSeconds, now);
  if (filter === "available") return key.enabled && expiry !== "expired";
  if (filter === "expiring") return key.enabled && expiry === "soon";
  if (filter === "expired") return expiry === "expired";
  if (filter === "disabled") return !key.enabled && expiry !== "expired";
  return true;
}
export function expirationState(
  expires: number | null | undefined,
  now = Date.now() / 1000,
): "none" | "expired" | "soon" | "active" {
  if (expires == null) return "none";
  if (now >= expires) return "expired";
  return expires - now <= 7 * 86400 ? "soon" : "active";
}
export function expirationLabel(
  expires: number | null | undefined,
  now = Date.now() / 1000,
): string {
  const state = expirationState(expires, now);
  return state === "none"
    ? "永不过期"
    : state === "expired"
      ? "已到期"
      : state === "soon"
        ? "7 天内将到期"
        : "有效期内";
}

export async function setDisplayName(
  key: ManagedKey,
  displayName: string | null,
  csrf: string,
  signal?: AbortSignal,
): Promise<ManagedKey> {
  return parseKey(
    record(
      await request(
        "/api/keys/" + encodeURIComponent(key.id) + "/display-name",
        {
          method: "PUT",
          body: { revision: key.revision, displayName },
          csrf,
          signal,
        },
      ),
    ).key,
  );
}

export async function setArchived(
  key: ManagedKey,
  archived: boolean,
  csrf: string,
  signal?: AbortSignal,
): Promise<ManagedKey> {
  return parseKey(
    record(
      await request(
        `/api/keys/${encodeURIComponent(key.id)}/${archived ? "archive" : "unarchive"}`,
        {
          method: "PUT",
          body: { revision: key.revision },
          csrf,
          signal,
        },
      ),
    ).key,
  );
}
