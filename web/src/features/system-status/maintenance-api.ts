import { request } from "../../shared/management";
import { z } from "../../shared/schema";
import type { fetchStorage } from "./storage-api";

const count = z.number().int().nonnegative();
const version = z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}(-rc\.\d{1,9})?$/);
const maintenance = z.object({
  version: version.nullable().catch(null),
  revision: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable()
    .catch(null),
  schemaVersion: count,
  uptimeSeconds: count,
  drain: z.object({
    adminPaused: z.boolean(),
    hostPaused: z.boolean(),
    pending: count,
  }),
});
const latest = z.object({
  tag: z.string().regex(/^v\d{1,9}\.\d{1,9}\.\d{1,9}$/),
});
export type Maintenance = z.infer<typeof maintenance>;
export type StorageSample = Awaited<ReturnType<typeof fetchStorage>>;
export const maintenanceKey = ["runtime", "maintenance"] as const;
const path = "/api/runtime/maintenance";
export async function fetchMaintenance(signal: AbortSignal) {
  return maintenance.parse(await request(path, { signal }));
}
export async function changeMaintenance(enabled: boolean, csrf: string) {
  return maintenance.parse(
    await request(path, { method: "PUT", body: { enabled }, csrf }),
  );
}
export async function checkUpdate(csrf: string) {
  return latest.parse(
    await request("/api/runtime/check-update", {
      method: "POST",
      body: {},
      csrf,
    }),
  ).tag;
}

export function versionComparison(installed: string | null, tag: string) {
  if (!installed) return "最新正式版";
  const current = installed.split("-")[0].split(".").map(Number);
  const candidate = tag.slice(1).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (current[i] < candidate[i]) return "有新版本";
    if (current[i] > candidate[i]) return "当前版本领先于正式版";
  }
  return installed.includes("-rc.") ? "已发布正式版" : "已是最新正式版";
}

export const pressureLabels = {
  normal: "正常",
  degraded: "存储受限",
  blocked: "已阻止准入",
  unknown: "未知",
};
export function pressure(sample: StorageSample) {
  return z
    .enum(["normal", "degraded", "blocked", "unknown"])
    .catch("unknown")
    .parse(sample.pressure);
}

// Keep an explicit allowlist even when the storage endpoint gains new fields.
export function systemReport(status: Maintenance, sample: StorageSample) {
  const backup = sample.backup;
  return JSON.stringify(
    {
      ...maintenance.parse(status),
      storage: {
        pressure: pressure(sample),
        coreAvailable: z
          .boolean()
          .optional()
          .catch(undefined)
          .parse(sample.coreAvailable),
        admissionAllowed: sample.admissionAllowed,
        optionalWorkAllowed: sample.optionalWorkAllowed,
        databaseBytes: count
          .optional()
          .catch(undefined)
          .parse(sample.databaseBytes),
        walBytes: count.optional().catch(undefined).parse(sample.walBytes),
        reserveBytes: count
          .optional()
          .catch(undefined)
          .parse(sample.reserveBytes),
      },
      backup: backup && {
        enabled: backup.enabled,
        retainedCount:
          backup.inventoryAvailable === false ? null : backup.retainedCount,
        verifiedThisRun: backup.lastVerificationSucceeded ?? null,
        lastFailure: backup.lastFailure,
      },
    },
    null,
    2,
  );
}
