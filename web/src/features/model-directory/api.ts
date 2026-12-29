import { z } from "../../shared/schema";
import { ManagementError, request } from "../../shared/management";
const profile = z.object({
  id: z.string().min(1).max(128),
  state: z.enum(["enabled", "retired", "candidate", "incomplete"]),
  reasoningEfforts: z.array(z.string().max(32)).max(9),
  visionInput: z.boolean().optional(),
  imageGeneration: z.boolean().optional(),
  previousVisionInput: z.boolean().nullable().optional(),
  defaultReasoningEffort: z.string().max(32).nullable(),
  supportedReasoningEfforts: z.array(z.string().max(32)).max(9).optional(),
  profileDefaultReasoningEffort: z.string().max(32).nullable().optional(),
  configuredReasoningEfforts: z.array(z.string()).max(9).nullish(),
  configuredDefaultReasoningEffort: z.string().max(32).nullable().optional(),
  resetReasoningRequired: z.boolean().optional(),
  contextWindow: z.number().nullable().optional(),
  maxContextWindow: z.number().nullable().optional(),
});
const model = profile.extend({
  account: z.string().max(64).nullish(),
  routeAccounts: z.array(z.string().max(64)).max(64).optional(),
  profileUpdate: profile.optional(),
  inputMicrosPerMillion: z.number().int().min(0).max(500_000_000).optional(),
  outputMicrosPerMillion: z.number().int().min(0).max(500_000_000).optional(),
});
const historySchema = z.object({
  revision: z.number().int().nonnegative(),
  history: z
    .array(
      z.object({
        revision: z.number().int().nonnegative(),
        saved: z.number().int(),
        models: z.array(model).max(32),
      }),
    )
    .max(5),
});
export async function fetchHistory(revision: number, signal: AbortSignal) {
  const result = historySchema.safeParse(
    await request("/api/models/history", { signal }),
  );
  if (!result.success) throw new ManagementError(0, "invalid_response");
  if (result.data.revision !== revision)
    throw new ManagementError(409, "conflict");
  return result.data.history;
}

const strategy = z.enum([
  "balanced",
  "quota_progress",
  "soonest_reset",
  "priority",
]);
export type Strategy = z.infer<typeof strategy> | "inherit";
const directory = z.object({
  autoDiscovery: z.boolean().optional(),
  historyCount: z.number().int().min(0).max(5).nullish(),
  observationsDegraded: z.boolean().optional(),
  revision: z.number().int().nonnegative(),
  routing: z
    .object({
      strategy: z.union([z.literal("inherit"), strategy]),
      effective: strategy,
      inherited: strategy,
      priority: z.array(z.string().max(64)).max(64),
    })
    .optional(),
  observationTtlSeconds: z.number().int().positive().optional(),
  observations: z
    .record(
      z.string().max(64),
      z.object({
        revision: z.number().int(),
        observedAt: z.number().int().positive(),
        models: z.array(z.string().max(128)).max(128),
      }),
    )
    .optional(),
  active: z.array(model).max(32),
  retired: z.array(model).max(32),
  candidates: z.array(model).max(128),
  imageModels: z.array(z.string().max(128)).max(16),
  imageGeneration: z
    .object({
      defaultModel: z.string().min(1).max(128),
      models: z
        .array(
          z.object({
            id: z.string().min(1).max(128),
            hostModel: z.string().max(128).optional(),
            inputMicrosPerMillion: z.number().int().min(0).max(500_000_000),
            outputMicrosPerMillion: z.number().int().min(0).max(500_000_000),
          }),
        )
        .max(16),
    })
    .nullable()
    .optional(),
  imageConcurrency: z.number().int().min(1).max(8).optional(),
  account: z.string().nullable(),
  candidateModels: z.array(z.string().max(128)).max(128).nullish(),
  candidateAccountRevision: z.number().int().nullish(),
  candidateRevision: z.string().uuid().nullable().optional(),
  fetchedAt: z.number().nullable(),
});
export type Model = z.infer<typeof model>;
export type Directory = z.infer<typeof directory>;
export function parse(value: unknown): Directory {
  const parsed = directory.safeParse(value);
  if (!parsed.success) throw new ManagementError(0, "invalid_response");
  return parsed.data;
}

export async function fetchDirectory(signal?: AbortSignal) {
  return parse(await request("/api/models", { signal }));
}

export async function updateImageConfiguration(
  body: {
    revision: number;
    enabled: boolean;
    defaultModel?: string;
    models?: unknown[];
    imageConcurrency: number;
  },
  csrf: string,
  signal?: AbortSignal,
) {
  return parse(
    await request("/api/models/images", {
      method: "PUT",
      csrf,
      body,
      signal,
    }),
  );
}
const previewSchema = z.object({
  autoResetInSeconds: z.number().int().positive().max(21600).optional(),
  quotaProgress: z
    .array(
      z.object({
        durationSeconds: z.number().int().positive(),
        deviation: z.number().min(-100).max(100),
      }),
    )
    .min(1)
    .max(2)
    .optional(),
  selected: z.string().max(64).nullable(),
  reason: z.string().max(48),
  candidates: z
    .array(
      z.object({
        id: z.string().max(64),
        active: z.number().int().nonnegative(),
        reason: z.string().max(48),
        until: z.number().int().nullable(),
      }),
    )
    .max(64),
});
export type Preview = z.infer<typeof previewSchema>;
export async function previewRoute(
  body: {
    revision: number;
    key: string;
    kind: string;
    model: string;
    effort?: string;
  },
  csrf: string,
  signal: AbortSignal,
) {
  const result = previewSchema.safeParse(
    await request("/api/models/preview", {
      method: "POST",
      csrf,
      body,
      signal,
    }),
  );
  if (!result.success) throw new ManagementError(0, "invalid_response");
  return result.data;
}

const compatibility = z.discriminatedUnion("status", [
  z.object({ status: z.literal("key_unavailable") }),
  z.object({
    status: z.literal("measured"),
    revision: z.number().int().nonnegative(),
    keyRevision: z.number().int().positive(),
    catalogBytes: z.number().int().nonnegative().nullable(),
    automaticLimitBytes: z.number().int().positive(),
    sizeStatus: z.enum([
      "within_limit",
      "near_limit",
      "over_limit",
      "unavailable",
    ]),
    discoveryVersion: z.string().max(64),
    discoveryVersionSource: z.enum(["configuration", "built_in"]),
    dataFallbackVersion: z.string().max(64),
    dataFallbackVersionSource: z.enum([
      "configuration",
      "built_in",
      "snapshot",
    ]),
    protocol: z.object({
      clientVersion: z.string().max(64),
      upstreamTransport: z.enum(["http", "websocket"]),
      responses: z.object({
        http: z.boolean(),
        sse: z.boolean(),
        websocket: z.boolean(),
      }),
      continuation: z.object({
        previousResponseId: z.boolean(),
        incrementalTools: z.boolean(),
        stickyTurnState: z.boolean(),
      }),
      compaction: z.object({
        streamingV2: z.boolean(),
        compactEndpoint: z.boolean(),
        websocketPrewarm: z.boolean(),
      }),
      usage: z.object({ usageMe: z.boolean() }),
      headerPolicy: z.literal("bounded"),
    }),
    fastRequested: z.boolean(),
    models: z
      .array(
        z.object({
          id: z.string().max(128),
          profileSource: z.enum([
            "inline",
            "inline_override",
            "snapshot",
            "discovery",
            "missing",
          ]),
          snapshot: z
            .object({
              source: z.string().max(64),
              revision: z.string().max(64),
              capturedAt: z.number().int(),
              stale: z.boolean(),
              clientVersions: z.array(z.string().max(64)).max(8),
            })
            .nullable(),
          reasoningEfforts: z.array(z.string().max(32)).max(9),
          defaultEffort: z.string().max(32).nullable(),
          defaultValid: z.boolean().nullable(),
          effortUpdates: z.boolean().nullable(),
          fastAdvertised: z.boolean().nullable(),
          supportedInApi: z.boolean().nullable(),
          pickerVisible: z.boolean().nullable(),
        }),
      )
      .max(32),
  }),
]);

export async function inspectCatalog(
  key: string,
  revision: number,
  csrf: string,
  signal: AbortSignal,
) {
  const result = compatibility.safeParse(
    await request("/api/models/compatibility", {
      method: "POST",
      csrf,
      body: { key, revision },
      signal,
    }),
  );
  if (!result.success) throw new ManagementError(0, "invalid_response");
  return result.data;
}

export type MeasuredCatalog = Extract<
  z.infer<typeof compatibility>,
  { status: "measured" }
>;
const at = z.number().int().positive().max(1e12);
const modelEvidence = z
  .object({
    asOf: at,
    accounts: z
      .array(
        z.object({
          id: z.string().min(1).max(64),
          successAt: at.nullable(),
          performance: z
            .object({
              requests: z.number().int().nonnegative(),
              succeeded: z.number().int().nonnegative(),
              rateLimited: z.number().int().nonnegative(),
              tokenP95: z.number().nonnegative().nullable(),
              rateMedian: z.number().nonnegative().nullable(),
            })
            .optional(),
          failure: z
            .object({
              at,
              usagePending: z.boolean(),
              reason: z.enum([
                "quota_exhausted",
                "overloaded",
                "model_unavailable",
                "connection_failed",
                "authentication_rejected",
                "rate_limited",
                "upstream_unavailable",
                "upstream_rejected",
                "invalid_upstream_response",
                "deadline_exceeded",
                "other",
              ]),
            })
            .nullable(),
        }),
      )
      .max(64),
  })
  .refine(({ asOf, accounts }) => {
    const fresh = (value: number) => value >= asOf - 86400 && value < asOf;
    return (
      new Set(accounts.map((a) => a.id)).size === accounts.length &&
      accounts.every(
        ({ successAt, failure }) =>
          (successAt !== null || failure !== null) &&
          (successAt === null || fresh(successAt)) &&
          (!failure || fresh(failure.at)),
      )
    );
  });

export type ModelEvidence = z.infer<typeof modelEvidence>;
export async function fetchModelEvidence(
  key: string,
  model: string,
  signal: AbortSignal,
) {
  const params = new URLSearchParams({ key, model });
  const result = modelEvidence.safeParse(
    await request("/api/usage/model-evidence?" + params, { signal }),
  );
  if (!result.success) throw new ManagementError(0, "invalid_response");
  return result.data;
}
