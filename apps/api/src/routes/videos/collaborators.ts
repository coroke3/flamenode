/**
 * MIG-0650 U02: SA-082/083/084 Hono collaborator permission writes.
 *
 * Mounted on /api/videos via createVideosRoutes:
 *   PUT    /api/videos/:videoId/collaborators/:xUserId  SA-082
 *   DELETE /api/videos/:videoId/collaborators/:xUserId  SA-083
 *   POST   /api/videos/:videoId/collaborators/batch     SA-084
 *
 * Guard: origin -> session -> writeGuard (requiredRole: null, TOS) ->
 * CostGuard("edit_video") -> Drizzle, matching CURRENT writeGuard({ feature: "edit_video" }).
 * D-0603-1 / D-13-41: permission rows, notification_outbox rows,
 * static_rebuild_queue rows, and strict audit share one atomic D1 batch, while
 * request-time Queue wake dispatch is omitted on Hono (`NOOP_WAKE_HOST`, wake=0;
 * DOCUMENTED DIFFERENCE D-0603-1).
 */
import type { VideoCollabResult } from "@flamenode/contracts";
import {
  parseVideoCollaboratorDeleteInput,
  permissionBatchSchema,
  upsertSchema,
  type CollaboratorPermissionIntent,
} from "@flamenode/domain/video";
import { normalizeXId } from "@flamenode/domain/xid";
import { isValidAdminVideoMemberPathId } from "@flamenode/domain/video/adminMemberHttpInput";
import { validateNotificationPayload } from "@flamenode/domain/notifications/payload";
import { mutateWithAudit } from "@flamenode/server-core/audit/mutate";
import { generateId } from "@flamenode/server-core/id";
import type { QueueWakeHost } from "@flamenode/server-core/ports";
import { buildStaticRebuildQueueBatch } from "@flamenode/server-core/staticRebuild/enqueue";
import { loadAuthorizedPermissionVideo } from "@flamenode/server-core/video/permissionAccess";
import { buildPermissionMutationBatch } from "@flamenode/server-core/video/permissionMutationBatch";
import { preparePermissionNotificationBulkBatch } from "@flamenode/server-core/video/permissionNotificationBatch";
import { buildPermissionGrantNotificationInputs } from "@flamenode/server-core/video/permissionNotificationInputs";
import { buildPermissionWriteAudits } from "@flamenode/server-core/video/permissionPlan";
import { preparePermissionWrite } from "@flamenode/server-core/video/permissionPreparation";
import { permissionRebuildTargets } from "@flamenode/server-core/video/permissionRebuildTargets";
import { loadNotifiableRecipientLinks } from "@flamenode/server-core/video/permissionRecipients";
import { resolvePermissionSubjectXUserId } from "@flamenode/server-core/video/permissionSubject";
import { buildPermissionGrantDm } from "@flamenode/server-core/video/permissionGrantDm";
import { loadVideoRebuildEventSnapshot } from "@flamenode/server-core/video/rebuildEventIds";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { AppEnv } from "../../env.ts";
import { sessionMiddleware } from "../../auth/session.ts";
import { dbMiddleware } from "../../middleware/db.ts";
import { costGuardMiddleware } from "../../middleware/costGuard.ts";
import { originGuardMiddleware, writeGuardMiddleware } from "../../middleware/writeOrigin.ts";
import {
  auditPreloaded,
  BODY_TOO_LARGE_MESSAGE,
  MAX_ADMIN_JSON_BODY_BYTES,
  readAdminJsonBody,
} from "../admin/body.ts";

type Ctx = Context<AppEnv>;
type AuthorizedVideo = NonNullable<Awaited<ReturnType<typeof loadAuthorizedPermissionVideo>>>;
type Result = VideoCollabResult;
type Status = 200 | 400 | 403 | 404 | 413 | 500 | 503;
type WriteInput = {
  videoId: string;
  privilegeMode: string;
  notify: boolean;
  intents: readonly CollaboratorPermissionIntent[];
  successMessage?: string;
};

/** The caller owns the authenticated edit_video middleware and Queue host. */
export type VideoCollaboratorHost = {
  writeGuard: MiddlewareHandler<AppEnv>;
  loadWakeHost: (c: Ctx) => Promise<QueueWakeHost>;
};


/**
 * Default host wiring mounted by createVideosRoutes (commit c7e9717b):
 * origin (without D1) -> session -> identity/TOS -> CostGuard(edit_video) -> Drizzle.
 * All denied requests receive no-store, including a failed origin/session.
 */
export function createDefaultVideoCollaboratorHost(
  options: { session?: MiddlewareHandler<AppEnv> } = {},
): VideoCollaboratorHost {
  const originOptions = (c: Ctx) => ({
    loadSiteUrl: () => c.env.NEXT_PUBLIC_SITE_URL ?? null,
    allowLocalPreview: () => c.env.FLAMENODE_LOCAL_PREVIEW === "1",
  });
  const stack: MiddlewareHandler<AppEnv>[] = [
    (c, next) => originGuardMiddleware(originOptions(c))(c, next),
    options.session ?? (sessionMiddleware() as unknown as MiddlewareHandler<AppEnv>),
    (c, next) => writeGuardMiddleware({
      ...originOptions(c),
      requiredRole: null,
      // No approved Active X requirement for permission management itself.
      // CostGuard must still execute before the handler, even for admins.
    })(c, next),
    costGuardMiddleware("edit_video") as MiddlewareHandler<AppEnv>,
    dbMiddleware,
  ];
  return {
    writeGuard: async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      const run = async (index: number): Promise<Response | void> => {
        if (index === stack.length) return next();
        let inner: Response | void = undefined;
        const own = await stack[index]!(c, async () => {
          inner = await run(index + 1);
        });
        return own ?? inner;
      };
      return run(0);
    },
    // D-0603-1 / D-13-41: Hono routes persist outbox/queue rows in the D1 batch
    // and omit request-time Queue wake dispatch (wake=0).
    loadWakeHost: async () => ({
      readEnv: () => null,
      readWaitUntil: () => null,
      readKv: () => null,
    }),
  };
}

function response(c: Ctx, status: Status, body: Result) {
  c.header("Cache-Control", "private, no-store");
  return c.json(body, status);
}
function failure(c: Ctx, status: Exclude<Status, 200>, message: string) {
  return response(c, status, { ok: false, message });
}

function configuredEditUrl(c: Ctx, videoId: string): string {
  // Never trust an origin, hostname or edit URL supplied in request JSON.
  const raw = c.env.NEXT_PUBLIC_SITE_URL;
  if (!raw) throw new Error("site_origin_unavailable");
  const url = new URL(raw);
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username || url.password || url.search || url.hash ||
    (url.pathname !== "/" && url.pathname !== "")
  ) throw new Error("site_origin_unavailable");
  if (
    url.protocol === "http:" &&
    c.env.FLAMENODE_LOCAL_PREVIEW !== "1"
  ) throw new Error("site_origin_unavailable");
  return new URL("/dashboard/edit/" + encodeURIComponent(videoId), url.origin).href;
}

function videoIdMatches(body: Record<string, unknown>, pathId: string): boolean {
  return body.video_id === undefined || body.video_id === pathId;
}

function hasCompleteWriteContext(c: Ctx): boolean {
  const actor = c.get("user");
  return Boolean(
    actor &&
    c.get("db") &&
    c.get("auditSettings") &&
    c.get("actorSnapshotJsonById")?.[actor.id],
  );
}

/**
 * The D1 transaction is already committed when mutateWithAudit asks for the
 * Queue port. A missing runtime binding must not convert a successful write
 * into an HTTP 500 (and induce a dangerous client retry).
 */
async function loadWakeHostBestEffort(host: VideoCollaboratorHost, c: Ctx): Promise<QueueWakeHost> {
  try {
    return await host.loadWakeHost(c);
  } catch {
    // sendQueueWakeBestEffort handles a null environment as dispatch-disabled.
    // The durable notification/static rebuild rows stay pending for recovery.
    return {
      readEnv: () => null,
      readWaitUntil: () => null,
      readKv: () => null,
    };
  }
}

/**
 * This helper uses ONLY the request-scoped Drizzle handle supplied by the
 * authenticated write stack. It must never fetch a second D1 binding.
 */
async function executePermissionWrite(
  c: Ctx, host: VideoCollaboratorHost, input: WriteInput, authorized?: AuthorizedVideo,
) {
  const actor = c.get("user");
  const db = c.get("db");
  // A missing preloaded context implies the supplied writeGuard is incomplete.
  // Reject before making any video/permission D1 reads.
  if (!hasCompleteWriteContext(c) || !actor || !db) {
    return failure(c, 503, "書込認証を確認できませんでした。");
  }

  try {
    const video = authorized ?? await loadAuthorizedPermissionVideo(
      db,
      { id: actor.id, role: actor.role ?? null },
      input.videoId,
      input.privilegeMode,
    );
    if (!video) {
      return failure(c, 404, "対象作品が見つからない、または権限がありません。");
    }
    const preparation = await preparePermissionWrite(db, {
      videoId: video.id,
      actorId: actor.id,
      intents: input.intents,
      notify: input.notify,
      now: Math.floor(Date.now() / 1000),
      makeMemberId: () => generateId("vm"),
      fuseGrantProfiles: true,
    });
    if (preparation.kind === "error") return failure(c, 400, preparation.message);
    if (preparation.kind === "terminal") {
      // Even a successful no-op must bind its receipt to the already
      // authorized video. Do not attach identity to failure responses.
      return response(c, preparation.result.ok ? 200 : 400,
        preparation.result.ok
          ? { ...preparation.result, videoId: video.id }
          : preparation.result);
    }

    const { xids, grantXids, existingRows, currentHiddenEditorCount, plan } = preparation;
    const notificationStatements: ReturnType<typeof buildPermissionMutationBatch>["statements"] = [];
    const notificationExpected: Array<number | null> = [];
    const audits = buildPermissionWriteAudits({
      videoId: video.id,
      actorUserId: actor.id,
      privilegeMode: video.privilegeMode,
      existingRows,
      plan,
    });

    let notificationWakeSource: "manage" | undefined;
    if (plan.notifyXids.length > 0) {
      const editUrl = configuredEditUrl(c, video.id);
      const links = await loadNotifiableRecipientLinks(db, plan.notifyXids);
      const recipients = buildPermissionGrantNotificationInputs({
        links,
        actorUserId: actor.id,
        videoId: video.id,
        videoTitle: video.title,
        eventId: video.primary_event_id,
        buildPayload: ({ videoId, videoTitle }) =>
          buildPermissionGrantDm({ videoId, videoTitle, editUrl }),
      });
      for (let offset = 0; offset < recipients.length; offset += 200) {
        const part = preparePermissionNotificationBulkBatch(
          recipients.slice(offset, offset + 200),
          validateNotificationPayload,
        );
        if (part.statement) {
          notificationStatements.push(db.run(part.statement));
          notificationExpected.push(...part.expectedChanges);
          notificationWakeSource = "manage";
        }
      }
    }

    const events = await loadVideoRebuildEventSnapshot(db, video.id, video.primary_event_id);
    if (!events.ok) return failure(c, 400, events.message);
    // This is still the same first permission CAS statement. The video
    // witness protects primary_event_id; public fanout also needs the raw
    // linked-event witness before any permission/audit/outbox/queue DML.
    const mutation = buildPermissionMutationBatch(db, {
      videoId: video.id, xids, grantXids, existingRows, currentHiddenEditorCount, plan,
      expectedVideo: video,
      expectedLinkedEventIds: video.visibility_status === "public"
        ? events.linkedEventIds : undefined,
    });
    const statements = [...mutation.statements, ...notificationStatements];
    const expected = [...mutation.expectedChanges, ...notificationExpected];
    const queue = await buildStaticRebuildQueueBatch(db, permissionRebuildTargets({
      hasNewXUsers: plan.newXUsers.length > 0,
      visibilityStatus: video.visibility_status,
      eventIds: events.eventIds,
      actorUserId: actor.id,
    }));
    statements.push(...queue.statements);
    expected.push(...queue.expectedChanges);

    // CAS + permission DML + outbox + rebuild records + strict audit share
    // exactly ONE atomic D1 batch. Queue wakes fire only after commit.
    await mutateWithAudit(db, {
      mutationStatements: statements,
      expectedMutationChanges: expected,
      audits,
      preloaded: auditPreloaded(c),
      notificationWakeSource,
      staticRebuildWakeSource: queue.statements.length > 0 ? "manage" : undefined,
    }, () => loadWakeHostBestEffort(host, c));

    return response(c, 200, {
      ok: true,
      // Authoritative target identity, not the untrusted request JSON.
      // The UNMOUNTED Ops SA-084 client requires this to confirm a write.
      videoId: video.id,
      message: input.successMessage ??
        ("編集権限を反映しました（付与 " + plan.grantedNames.length +
         " / 解除 " + plan.revokedNames.length +
         " / 変更なし " + plan.unchanged + "）"),
      granted: plan.grantedNames,
      revoked: plan.revokedNames,
      unchanged: plan.unchanged,
    });
  } catch {
    // No DB details, token, payload or request data in error logs/responses.
    return failure(c, 500, "編集権限・通知・監査の更新に失敗しました。最新状態を確認して再試行してください。");
  }
}

const JSON_CONTENT_TYPE_RE = /^[ \t]*application\/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?[ \t]*$/i;

function hasJsonContentType(c: Ctx): boolean {
  const contentType = c.req.header("content-type");
  return typeof contentType === "string" && JSON_CONTENT_TYPE_RE.test(contentType);
}

async function parseBody(c: Ctx) {
  if (!hasJsonContentType(c)) {
    return { ok: false as const, response: failure(c, 400, "入力エラー") };
  }
  let read: Awaited<ReturnType<typeof readAdminJsonBody>>;
  try {
    read = await readAdminJsonBody(c.req.raw);
  } catch {
    // An interrupted/locked request body is invalid input, not a provider
    // diagnostic. Keep the exception out of Hono's generic error handler.
    return { ok: false as const, response: failure(c, 400, "入力エラー") };
  }
  if (read.kind === "too_large") {
    return { ok: false as const, response: failure(c, 413, BODY_TOO_LARGE_MESSAGE) };
  }
  if (read.kind !== "ok") {
    return { ok: false as const, response: failure(c, 400, "入力エラー") };
  }
  return { ok: true as const, value: read.value };
}

async function parseDeleteBody(c: Ctx) {
  const request = c.req.raw;
  if (request.body === null) {
    return { ok: true as const, value: {} as Record<string, unknown> };
  }
  const declared = request.headers.get("content-length");
  const declaredLength = declared !== null ? Number(declared) : NaN;
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ADMIN_JSON_BODY_BYTES) {
    return { ok: false as const, response: failure(c, 413, BODY_TOO_LARGE_MESSAGE) };
  }
  if (!hasJsonContentType(c) && Number.isFinite(declaredLength) && declaredLength > 0) {
    return { ok: false as const, response: failure(c, 400, "入力エラー") };
  }
  const MAX_DELETE_CHUNKS = 4096;
  const chunks: Uint8Array[] = [];
  let total = 0;
  let chunkCount = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunkCount++;
      if (chunkCount > MAX_DELETE_CHUNKS) {
        await reader.cancel().catch(() => undefined);
        return { ok: false as const, response: failure(c, 400, "入力エラー") };
      }
      total += value.byteLength;
      if (total > MAX_ADMIN_JSON_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { ok: false as const, response: failure(c, 413, BODY_TOO_LARGE_MESSAGE) };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false as const, response: failure(c, 400, "入力エラー") };
  } finally {
    reader?.releaseLock();
  }
  if (total === 0) {
    return { ok: true as const, value: {} as Record<string, unknown> };
  }
  if (!hasJsonContentType(c)) {
    return { ok: false as const, response: failure(c, 400, "入力エラー") };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ok: true as const, value: parsed as Record<string, unknown> }
      : { ok: false as const, response: failure(c, 400, "入力エラー") };
  } catch {
    return { ok: false as const, response: failure(c, 400, "入力エラー") };
  }
}

/**
 * Mounted SA-082..084 collaborator permission routes:
 *   PUT    /:videoId/collaborators/:xUserId  SA-082
 *   DELETE /:videoId/collaborators/:xUserId  SA-083
 *   POST   /:videoId/collaborators/batch     SA-084
 */
export function createVideoCollaboratorRoutes(host: VideoCollaboratorHost): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.put("/:videoId/collaborators/:xUserId", host.writeGuard, async (c) => {
    const body = await parseBody(c);
    if (!body.ok) return body.response;
    const videoId = c.req.param("videoId");
    // HTTP resource identity must not change under legacy FormData trimming.
    if (!isValidAdminVideoMemberPathId(videoId)) {
      return failure(c, 400, "対象作品が指定されていません。");
    }
    const pathXUserId = c.req.param("xUserId");
    if (!videoIdMatches(body.value, videoId)) return failure(c, 400, "video_id が一致しません。");
    if (
      body.value.x_user_id !== undefined &&
      (typeof body.value.x_user_id !== "string" ||
        normalizeXId(body.value.x_user_id) !== normalizeXId(pathXUserId))
    ) {
      return failure(c, 400, "x_user_id が一致しません。");
    }
    const parsed = upsertSchema.safeParse({
      ...body.value,
      video_id: videoId,
      x_user_id: pathXUserId,
    });
    if (!parsed.success) return failure(c, 400, parsed.error.issues[0]?.message ?? "入力エラー");
    // Unlike the CURRENT FormData action, PUT has a required X identity
    // in the URL. Do not let an empty normalized path fall back to user_id.
    if (!parsed.data.x_user_id) return failure(c, 400, "共同編集者の X ID が必要です。");

    const actor = c.get("user");
    const db = c.get("db");
    if (!hasCompleteWriteContext(c) || !actor || !db) {
      return failure(c, 503, "書込認証を確認できませんでした。");
    }
    if (body.value.edit_privilege_mode !== undefined && typeof body.value.edit_privilege_mode !== "string") {
      return failure(c, 400, "入力エラー");
    }
    try {
      const video = await loadAuthorizedPermissionVideo(
        db, { id: actor.id, role: actor.role ?? null }, videoId,
        body.value.edit_privilege_mode ?? "",
      );
      if (!video) return failure(c, 404, "対象作品が見つからない、または権限がありません。");
      const subject = await resolvePermissionSubjectXUserId(
        db, parsed.data.x_user_id || null, parsed.data.user_id?.trim() || null,
      );
      if (!subject.ok) return failure(c, 400, subject.message);
      // The authorized video is request-local; reuse it, do not repeat the
      // potentially expensive D1 authorization query for the same write.
      return executePermissionWrite(c, host, {
        videoId, privilegeMode: video.privilegeMode,
        notify: parsed.data.notify,
        intents: [{ x_user_id: subject.xUserId, display_name: parsed.data.display_name,
          intent: parsed.data.can_edit ? "on" : "off" }],
        successMessage: parsed.data.can_edit
          ? "作品編集への参加を付与しました。" : "作品編集への参加を無効化しました。",
      }, video);
    } catch {
      return failure(c, 500, "合作権限の読込・更新に失敗しました。");
    }
  });
  routes.delete("/:videoId/collaborators/:xUserId", host.writeGuard, async (c) => {
    const body = await parseDeleteBody(c);
    if (!body.ok) return body.response;
    const bodyValue = body.value;
    const videoId = c.req.param("videoId");
    // HTTP resource identity must not change under legacy FormData trimming.
    if (!isValidAdminVideoMemberPathId(videoId)) {
      return failure(c, 400, "対象作品が指定されていません。");
    }
    const pathXUserId = c.req.param("xUserId");
    if (!videoIdMatches(bodyValue, videoId)) return failure(c, 400, "video_id が一致しません。");
    if (
      bodyValue.x_user_id !== undefined &&
      (typeof bodyValue.x_user_id !== "string" ||
        normalizeXId(bodyValue.x_user_id) !== normalizeXId(pathXUserId))
    ) {
      return failure(c, 400, "x_user_id が一致しません。");
    }
    const parsed = parseVideoCollaboratorDeleteInput({
      video_id: videoId, x_user_id: pathXUserId,
    });
    if (!parsed.ok) return failure(c, 400, parsed.message);
    const actor = c.get("user");
    const db = c.get("db");
    if (!hasCompleteWriteContext(c) || !actor || !db) {
      return failure(c, 503, "書込認証を確認できませんでした。");
    }
    if (bodyValue.edit_privilege_mode !== undefined && typeof bodyValue.edit_privilege_mode !== "string") {
      return failure(c, 400, "入力エラー");
    }
    try {
      const privilegeMode = bodyValue.edit_privilege_mode ?? (c.req.query("edit_privilege_mode") ?? "");
      const video = await loadAuthorizedPermissionVideo(
        db, { id: actor.id, role: actor.role ?? null }, parsed.videoId, privilegeMode,
      );
      if (!video) return failure(c, 404, "対象作品が見つからない、または権限がありません。");
      const subject = await resolvePermissionSubjectXUserId(db, parsed.xUserId, null);
      if (!subject.ok) return failure(c, 400, subject.message);
      return executePermissionWrite(c, host, {
        videoId: parsed.videoId, privilegeMode: video.privilegeMode, notify: false,
        intents: [{ x_user_id: subject.xUserId, display_name: "@" + subject.xUserId, intent: "off" }],
        successMessage: "作品編集への参加を解除しました。",
      }, video);
    } catch {
      return failure(c, 500, "合作権限の読込・解除に失敗しました。");
    }
  });
  routes.post("/:videoId/collaborators/batch", host.writeGuard, async (c) => {
    const body = await parseBody(c);
    if (!body.ok) return body.response;
    const videoId = c.req.param("videoId");
    // HTTP resource identity must not change under legacy FormData trimming.
    if (!isValidAdminVideoMemberPathId(videoId)) {
      return failure(c, 400, "対象作品が指定されていません。");
    }
    if (!videoIdMatches(body.value, videoId)) return failure(c, 400, "video_id が一致しません。");
    const parsed = permissionBatchSchema.safeParse({ ...body.value, video_id: videoId });
    if (!parsed.success) return failure(c, 400, parsed.error.issues[0]?.message ?? "入力エラー");
    return executePermissionWrite(c, host, {
      videoId, privilegeMode: parsed.data.edit_privilege_mode ?? "",
      notify: parsed.data.notify, intents: parsed.data.intents,
    });
  });
  return routes;
}
