import type { AuditLogSettings } from "@flamenode/server-core/audit/types";
import type { ServerCoreDb } from "@flamenode/server-core/db";
import type { SessionUser, AuthSession } from "./auth/session.ts";

export type Bindings = {
  DB: D1Database;
  BUCKET?: R2Bucket;
  KV?: KVNamespace;
  BUILD_COMMIT_SHA?: string;
  WORKER_ADMIN_TOKEN?: string;
  /** Manage icon signing (MIG-0624); the binding is an owner-approved step tracked in MIG-0628. */
  AUTH_SECRET?: string;
  PUBLIC_VISIBILITY_GUARD_MODE?: string;
  FORCE_STATIC_ONLY?: string;
  YOUTUBE_DAILY_QUOTA_LIMIT?: string;
  /** Configured application origin for write origin verification. */
  NEXT_PUBLIC_SITE_URL?: string;
  /** "1" allows loopback origins (local preview only). */
  FLAMENODE_LOCAL_PREVIEW?: string;
  /** MIG-0605 U02: "1" / "true" / "yes" enables the admin spreadsheet routes (CURRENT ADMIN_SPREADSHEET_ENABLED). */
  ADMIN_SPREADSHEET_ENABLED?: string;
  /** MIG-0605 U02: optional page size (clamped to the S2 row cap). */
  ADMIN_SPREADSHEET_PAGE_SIZE?: string;
};

export type Variables = {
  user: SessionUser | null;
  session: AuthSession | null;
  sessionState: "none" | "unavailable" | "user";
  /** Internal fixed classification; never an ID or provider error. */
  sessionInvalidActiveXId?: boolean;
  /** True when writeGuardMiddleware({ activeX }) already evaluated CostGuard. */
  costGuardEvaluated: boolean;
  /** Active X and approved X IDs read in the same user query. */
  activeX: { activeXId: string | null; approvedXIds: string[] };
  /** Set by costGuardMiddleware from its single system_settings read. */
  auditSettings: AuditLogSettings;
  /** Set once per write request by dbMiddleware (after writeGuard); routes reach server-core only through it. */
  db: ServerCoreDb;
  /** Set by writeGuardMiddleware from its single user read ({ [userId]: json }). */
  actorSnapshotJsonById: Record<string, string>;
  /** MIG-0636: one pre-read supplies selected identity and full user CAS snapshot. */
  xidSelected: { before: Record<string, unknown>; canonicalXId: string };
  /** Request-local executed D1 read counter (#954 / #901 seam). */
  d1ExecutedReads?: number;
  /** X identity that authorized SA-090/091; used as the audit actor by the mutation handler. */
  xidLinkRequestActorXUserId: string | null;
};

export type AppEnv = {
  Bindings: Bindings;
  Variables: Variables;
};
