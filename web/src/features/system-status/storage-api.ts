import { request } from "../../shared/management";
import { z } from "../../shared/schema";
const backupSchema = z.object({
  enabled: z.boolean(),
  inventoryAvailable: z.boolean().optional(),
  running: z.boolean().optional(),
  nextRunUnixSeconds: z.number().int().nonnegative().optional(),
  estimatedReclaimBytes: z.number().nonnegative().optional(),
  bundles: z
    .array(
      z.object({
        id: z.uuid(),
        createdUnixSeconds: z.number().int().positive(),
        bytes: z.number().positive(),
        verifiedUnixSeconds: z.number().int().positive().optional(),
      }),
    )
    .max(1024)
    .optional()
    .catch(undefined),
  lastSuccessUnixSeconds: z.number().nullable().optional(),
  lastVerificationUnixSeconds: z.number().int().nonnegative().optional(),
  lastVerificationSucceeded: z.boolean().optional(),
  lastFailureUnixSeconds: z.number().int().nonnegative().optional(),
  lastFailure: z
    .enum([
      "directory_unavailable",
      "insufficient_space",
      "snapshot_failed",
      "verification_failed",
      "retention_failed",
      "cancelled",
    ])
    .optional()
    .catch(undefined),
  lastSkippedUnixSeconds: z.number().int().nonnegative().optional(),
  totalBytes: z.number().nonnegative().optional(),
  retainedCount: z.number().int().nonnegative(),
});
const resourceSchema = z.object({
  unixSeconds: z.number().int().nonnegative(),
  processResidentBytes: z.number().nonnegative().optional(),
  hostAvailableBytes: z.number().nonnegative().optional(),
  hostTotalBytes: z.number().positive().optional(),
  hostCPUPercent: z.number().min(0).max(100).optional(),
  diskAvailableBytes: z.number().nonnegative().optional(),
  hostLoadAverage1m: z.number().nonnegative().optional(),
});
export type ResourceSample = z.infer<typeof resourceSchema>;
export async function fetchStorage(
  signal: AbortSignal,
): Promise<ReturnType<typeof parseStorage>> {
  const value = (await request("/api/runtime/storage", { signal })) as Record<
    string,
    unknown
  >;
  return parseStorage(value);
}
export function parseStorage(value: Record<string, unknown>): Record<
  string,
  unknown
> & {
  admissionAllowed: boolean;
  optionalWorkAllowed: boolean;
  pressure: string;
  resources?: ResourceSample[];
  backup?: z.infer<typeof backupSchema>;
} {
  if (
    typeof value.admissionAllowed !== "boolean" ||
    typeof value.optionalWorkAllowed !== "boolean" ||
    typeof value.pressure !== "string"
  )
    throw new Error("invalid storage response");
  return {
    ...value,
    admissionAllowed: value.admissionAllowed,
    optionalWorkAllowed: value.optionalWorkAllowed,
    pressure: value.pressure,
    resources: z.array(resourceSchema).max(121).safeParse(value.resources).data,
    backup: value.backup == null ? undefined : backupSchema.parse(value.backup),
  };
}
