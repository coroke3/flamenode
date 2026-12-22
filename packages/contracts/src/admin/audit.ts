import { z } from "zod";

/**
 * SA-009: audit log settings patch schema.
 * Matches CURRENT src/lib/actions/audit-admin.ts settingsPatchSchema.
 */
const STRICT_INT_RE = /^-?(?:0|[1-9]\d*)$/;

const strictInt = (min: number, max: number) =>
  z.preprocess((val) => {
    if (typeof val === "number") return val;
    if (typeof val === "string" && STRICT_INT_RE.test(val)) {
      const n = Number(val);
      return Number.isSafeInteger(n) ? n : val;
    }
    return val;
  }, z.number().finite().int().min(min).max(max));

export const AuditSettingsPatchSchema = z.object({
  normal_retention_days: strictInt(7, 365).optional(),
  restorable_retention_days: strictInt(14, 1095).optional(),
  long_audit_retention_days: strictInt(30, 3650).optional(),
  max_payload_bytes: strictInt(1000, 1000000).optional(),
  compact_after_days: strictInt(1, 365).optional(),
});

export type AuditSettingsPatch = z.infer<typeof AuditSettingsPatchSchema>;

/**
 * SA-010: audit restore dry run input schema.
 * Matches CURRENT src/lib/actions/audit-admin.ts dryRunSchema.
 */
export const AuditDryRunSchema = z.object({
  audit_id: z.string().trim().min(1).max(128),
  reason: z.string().trim().min(1).max(500),
});

export type AuditDryRun = z.infer<typeof AuditDryRunSchema>;

export interface UpdateAuditLogSettingsResult {
  ok: boolean;
  message?: string;
}

export interface AuditDiff {
  current: Record<string, unknown> | null;
  target: Record<string, unknown> | null;
  conflicts: string[];
}

export interface AuditLogDryRunResult {
  ok: boolean;
  message?: string;
  diff?: AuditDiff;
}
