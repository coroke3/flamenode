/**
 * MIG-0659 U02: ops-channel webhook outbox statement for the Hono X ID request routes.
 *
 * Mirrors CURRENT buildOpsChannelWebhookStatement -> buildNotificationOutboxStatement with
 * `force: true` for type `discord_webhook` only: no dedupe pre-read (force), one `user` existence
 * read for the recipient, the row is inserted with ON CONFLICT DO NOTHING in the caller's batch.
 * The statement stays unexecuted until the caller adds it to mutateWithAudit.
 */
import { eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { notificationOutbox, users } from "@flamenode/db/schema";
import type { ServerCoreDb } from "../db.ts";
import {
  assertValidWebhookPayload,
  sanitizeDiscordThreadName,
} from "./xidRequestChannel.ts";

export type OpsWebhookTarget = "account" | "event" | "system";

export type OpsChannelWebhookStatement = Readonly<{
  statement: BatchItem<"sqlite">;
  row: typeof notificationOutbox.$inferSelect;
}>;

const ALLOWED_OPS_WEBHOOK_TARGETS = new Set<OpsWebhookTarget>(["account", "event", "system"]);
const FORBIDDEN_PAYLOAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PAYLOAD_KEYS.has(key)) return false;
  }
  return true;
}

export async function buildOpsChannelWebhookStatement(
  db: ServerCoreDb,
  input: {
    target: OpsWebhookTarget;
    threadName: string;
    actorUserId: string;
    payload: Record<string, unknown>;
    dedupeKey: string;
    eventId?: string | null;
    recipientExists?: boolean;
  },
): Promise<OpsChannelWebhookStatement> {
  if (!ALLOWED_OPS_WEBHOOK_TARGETS.has(input.target)) {
    throw new Error("ops_webhook_invalid_target");
  }
  if (!isSafePlainRecord(input.payload)) {
    throw new Error("ops_webhook_invalid_payload");
  }
  if (typeof input.dedupeKey !== "string") {
    throw new Error("ops_webhook_invalid_dedupe_key");
  }
  const payload = {
    ...input.payload,
    webhook_target: input.target,
    thread_name: sanitizeDiscordThreadName(input.threadName, `[通知] ${input.target}`),
  };
  let payloadJson: string;
  try {
    const serialized = JSON.stringify(payload);
    if (typeof serialized !== "string") {
      throw new Error("ops_webhook_payload_not_serializable");
    }
    payloadJson = serialized;
  } catch {
    throw new Error("ops_webhook_payload_not_serializable");
  }
  assertValidWebhookPayload("discord_webhook", payload);
  const createdAt = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw new Error("ops_webhook_invalid_timestamp");
  }
  const recipientId = input.recipientExists !== undefined
    ? (input.recipientExists ? input.actorUserId : null)
    : ((
        await db.select({ id: users.id }).from(users).where(eq(users.id, input.actorUserId)).limit(1)
      )[0]?.id ?? null);
  const row: typeof notificationOutbox.$inferSelect = {
    id: crypto.randomUUID(),
    recipient_user_id: recipientId,
    type: "discord_webhook",
    payload_json: payloadJson,
    delivery_route: "channel",
    correlation_id: null,
    status: "pending",
    attempt_count: 0,
    processing_started_at: null,
    lease_token: null,
    lease_expires_at: null,
    next_attempt_at: null,
    last_error: null,
    processed_at: null,
    event_id: input.eventId ?? null,
    dedupe_key: input.dedupeKey.trim() || null,
    created_at: createdAt,
  };
  return {
    statement: db.insert(notificationOutbox).values(row).onConflictDoNothing(),
    row,
  };
}
