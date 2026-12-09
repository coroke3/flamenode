import * as React from "react";
import { parseCanonicalXId } from "@flamenode/domain/xid";
import { upsertVideoCollaborator, applyVideoCollaboratorPermissionsBatch, type VideoCollaboratorWriteResult } from "../api/videoCollaborators.js";
import { buildVideoEditPermissionGrantedNotification, type NotificationUrlEnv } from "../lib/videoPermissionNotification.js";

const styles = { addPanel: "vcollab-addPanel", badge: "vcollab-badge", badgeAccent: "vcollab-badgeAccent", badgeOk: "vcollab-badgeOk", badgeWarn: "vcollab-badgeWarn", badges: "vcollab-badges", calloutWarn: "vcollab-calloutWarn", candidateBtn: "vcollab-candidateBtn", candidateList: "vcollab-candidateList", dialog: "vcollab-dialog", dialogBackdrop: "vcollab-dialogBackdrop", dialogBody: "vcollab-dialogBody", dialogFooter: "vcollab-dialogFooter", dialogMessage: "vcollab-dialogMessage", dialogNote: "vcollab-dialogNote", dialogTitle: "vcollab-dialogTitle", feedbackErr: "vcollab-feedbackErr", feedbackOk: "vcollab-feedbackOk", fieldRow: "vcollab-fieldRow", intro: "vcollab-intro", previewBox: "vcollab-previewBox", root: "vcollab-root", row: "vcollab-row", rowActions: "vcollab-rowActions", rowHead: "vcollab-rowHead", rowIdentity: "vcollab-rowIdentity", rowList: "vcollab-rowList", rowStatus: "vcollab-rowStatus", rowSub: "vcollab-rowSub", section: "vcollab-section", sectionHint: "vcollab-sectionHint", sectionTitle: "vcollab-sectionTitle" } as const;

type VideoCollabResult = {
  ok: boolean;
  message?: string;
  sessionLost?: true;
  accessDenied?: "forbidden" | "not_found";
};

function unwrapWriteResult(r: VideoCollaboratorWriteResult): VideoCollabResult {
  if (r.status === "unavailable") throw new Error("mutation result unknown");
  if (r.status === "anonymous") return { ok: false, sessionLost: true, message: "ログインが必要です。" };
  if (r.status === "forbidden") return { ok: false, accessDenied: "forbidden", message: r.message };
  if (r.status === "not_found") return { ok: false, accessDenied: "not_found", message: r.message };
  if (r.status === "invalid") return { ok: false, message: r.message };
  // Only the admitted HTTP status above can classify session loss or access denial. A
  // JSON result may contain unknown fields; never propagate those flags.
  return { ok: r.data.ok, message: r.data.message };
}

/**
 * 作品の「編集できる人」(video_members.can_edit) を管理する UI。
 * 公開メンバー (is_public_member=1) とは画面で役割を分け、内部テーブルは共通。
 * 実際の所有者判定は can_edit=1 に加えて、認証ユーザーと承認済み X ID の
 * x_user_account_links が必要。未連携状態は「権限付与済み」として区別する。
 */

export interface VideoCollabSubject {
  x_user_id: string | null;
  user_id: string | null;
  display_name: string;
  can_edit: number;
  is_public_member: number;
  /** x_user_account_links に認証ユーザー紐付けがある */
  has_discord_link?: boolean;
}

export interface VideoPublicMemberCandidate {
  x_user_id: string | null;
  display_name: string;
  role: string | null;
  can_edit: number;
}

interface Props {
  videoId: string;
  videoTitle: string;
  subjects: VideoCollabSubject[];
  publicMembers?: VideoPublicMemberCandidate[];
  /** Server Action が再検証する privilegeMode。URL の ?privileged= と一致させる。 */
  editPrivilegeMode?: "normal" | "admin" | "event";
  /**
   * Opaque, non-secret lifecycle key from the host's committed authenticated
   * context. Rotate on account / Active X / session-authority changes; keep
   * stable for ordinary refetches. This key is NOT authorization or a token.
   * The host must still omit this manager on denial or truncated receipts.
   */
  authorityKey: string;
  /** Trusted public config from the host, never the request/browser origin.
   * Require an explicit runtime mode before allowing grants.
   */
  notificationUrlEnv: NotificationUrlEnv & { NODE_ENV: "production" | "development" | "test" };
  /** Inject route-level refetch; never optimistically change owner privileges. */
  onRefresh: () => void;
  /** Optional owner-scoped callback to retire the enclosing private read on 401. */
  onSessionLost?: () => void;
  /** Optional owner-scoped callback to retire the enclosing private read on 403/404. */
  onAccessDenied?: (reason: "forbidden" | "not_found", message?: string) => void;
  /** Optional host-owned write registry keyed by authority and video across remounts. */
  writeRegistry?: PermissionWriteRegistry;
}

type GrantDialogState = {
  subject: VideoCollabSubject | NewSubjectDraft;
  displayName: string;
};

type NewSubjectDraft = {
  x_user_id: string;
  user_id?: string | null;
  display_name: string;
};

type RevokeDialogState = {
  subject: VideoCollabSubject;
};

function subjectKey(s: Pick<VideoCollabSubject, "x_user_id" | "user_id">): string {
  return s.x_user_id ? `x:${s.x_user_id}` : `u:${s.user_id ?? ""}`;
}

function resolvedSubjectXId(s: {
  x_user_id?: string | null;
}): string | null {
  return parseCanonicalXId(s.x_user_id);
}

function hasResolvableSubject(s: {
  x_user_id?: string | null;
}): boolean {
  // 共同編集所有者の正本は X ID。Server Action と同じcanonical parserを使い、
  // UIだけが無効なX IDを「付与可能」と見せる状態を作らない。
  return resolvedSubjectXId(s) !== null;
}

function hasAccountLink(subject: VideoCollabSubject): boolean {
  return Boolean(subject.user_id?.trim() || subject.has_discord_link);
}

/** 一覧行は最大2バッジまで */
function CompactEditorBadges({
  subject,
}: {
  subject: VideoCollabSubject;
}): React.ReactElement {
  const linked = hasAccountLink(subject);
  const hasX = Boolean(subject.x_user_id?.trim());
  return (
    <div className={styles.badges}>
      <span className={`${styles.badge} ${linked ? styles.badgeOk : styles.badgeWarn}`}>
        {linked ? "編集可能" : "権限付与済み"}
      </span>
      {!linked && hasX ? (
        <span className={`${styles.badge} ${styles.badgeWarn}`}>X ID連携待ち</span>
      ) : null}
    </div>
  );
}

function SubjectBadges({ subject }: { subject: VideoCollabSubject }): React.ReactElement {
  const isPublic = subject.is_public_member === 1;
  const linked = hasAccountLink(subject);
  const hasX = Boolean(subject.x_user_id?.trim());

  return (
    <div className={styles.badges}>
      {isPublic ? (
        <span className={`${styles.badge} ${styles.badgeAccent}`}>公開メンバー</span>
      ) : (
        <span className={`${styles.badge} ${styles.badgeWarn}`}>非公開編集者</span>
      )}
      <span className={`${styles.badge} ${linked ? styles.badgeOk : styles.badgeWarn}`}>
        {linked ? "編集可能" : "権限付与済み"}
      </span>
      {linked ? (
        <span className={`${styles.badge} ${styles.badgeOk}`}>アカウント連携済み</span>
      ) : hasX ? (
        <span className={`${styles.badge} ${styles.badgeWarn}`}>X ID連携待ち</span>
      ) : (
        <span className={styles.badge}>X ID未設定</span>
      )}
    </div>
  );
}

function PermissionDialog({
  open,
  title,
  message,
  note,
  preview,
  actions,
  onCancel,
}: {
  open: boolean;
  title: string;
  message: string;
  note?: React.ReactNode;
  preview?: string;
  actions: { label: string; variant: "primary" | "ghost" | "danger"; onClick: () => void }[];
  onCancel: () => void;
}): React.ReactElement | null {
  React.useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div
      className={styles.dialogBackdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        className={styles.dialog}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="collab-dialog-title"
      >
        <div className={styles.dialogBody}>
          <p id="collab-dialog-title" className={styles.dialogTitle}>
            {title}
          </p>
          <p className={styles.dialogMessage}>{message}</p>
          {note ? (
            <div className={styles.dialogNote}>{note}</div>
          ) : null}
          {preview ? <div className={styles.previewBox}>{preview}</div> : null}
        </div>
        <div className={styles.dialogFooter}>
          <button type="button" className="fn-btn fn-btn-ghost" onClick={onCancel}>
            キャンセル
          </button>
          {actions.map((action) => (
            <button
              key={action.label}
              type="button"
              className={
                action.variant === "danger"
                  ? "fn-btn fn-btn-danger"
                  : action.variant === "primary"
                    ? "fn-btn fn-btn-primary"
                    : "fn-btn fn-btn-ghost"
              }
              onClick={action.onClick}
            >
              {action.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function VideoCollabPermsManager(props: Props): React.ReactElement {
  // Do not enable candidate write controls without a host-owned identity.
  if (!props.authorityKey?.trim()) {
    return <p role="alert" className={styles.feedbackErr}>権限情報を確認できません。ページを再読み込みしてください。</p>;
  }
  // Reject missing/invalid config for grants without removing the ability to
  // revoke an existing permission. This is a preview-integrity gate, not authz.
  let preview: ReturnType<typeof buildVideoEditPermissionGrantedNotification> | null = null;
  const env = props.notificationUrlEnv;
  if (env && ["production", "development", "test"].includes(env.NODE_ENV)) {
    try {
      preview = buildVideoEditPermissionGrantedNotification({
        videoId: props.videoId, videoTitle: props.videoTitle,
      }, env);
    } catch {
      // Do not display a guessed link or expose the bad config in the UI.
    }
  }
  // Only a different resource or authority retires the write lifecycle.
  // Preview configuration is presentation state, not a new permission read.
  return (
    <VideoCollabPermsManagerForOwner
      key={JSON.stringify([props.videoId, props.editPrivilegeMode ?? "normal", props.authorityKey])}
      {...props}
      notificationPreview={preview?.content ?? null}
      notificationPreviewUrl={preview?.url ?? null}
    />
  );
}

// Keep the uncertain-write fence synchronous as well as visible. Finishing a
// request must not clear an unknown outcome; a fresh manager lifecycle is required.
export function createPermissionWriteFence() {
  let inFlight = false;
  let reloadRequired = false;
  return {
    begin() {
      if (inFlight || reloadRequired) return false;
      inFlight = true;
      return true;
    },
    finish() { inFlight = false; },
    requireReload() { reloadRequired = true; },
    needsReload() { return reloadRequired; },
  };
}

export type PermissionWriteRegistryState =
  | { status: "idle"; seq: number }
  | { status: "pending"; seq: number }
  | { status: "needs_read"; seq: number }
  | { status: "access_denied"; seq: number; reason: "forbidden" | "not_found"; message?: string }
  | { status: "session_lost"; seq: number }
  | { status: "unknown"; seq: number };

export const IDLE_PERMISSION_WRITE_STATE: PermissionWriteRegistryState = Object.freeze({
  status: "idle",
  seq: 0,
});

function writeRegistryKey(authorityKey: string, videoId: string): string {
  return JSON.stringify([authorityKey, videoId]);
}

/**
 * Host-owned registry keyed by (authorityKey, videoId) across route and
 * privilege-mode remounts. Keeps pending and unknown outcomes fenced, and
 * requires settlement plus a subsequent authorized non-truncated read before
 * reopening writes. Unknown outcomes stay fenced until document reload /
 * reconciliation with the writer.
 */
export function createPermissionWriteRegistry() {
  const entries = new Map<string, PermissionWriteRegistryState>();
  const listeners = new Map<string, Set<() => void>>();

  const notify = (key: string) => {
    const subs = listeners.get(key);
    if (!subs) return;
    for (const listener of [...subs]) listener();
  };

  const getEntry = (key: string): PermissionWriteRegistryState =>
    entries.get(key) ?? IDLE_PERMISSION_WRITE_STATE;

  const setEntry = (key: string, next: PermissionWriteRegistryState) => {
    entries.set(key, next);
    notify(key);
  };

  return {
    getState(authorityKey: string, videoId: string): PermissionWriteRegistryState {
      return getEntry(writeRegistryKey(authorityKey, videoId));
    },
    subscribe(authorityKey: string, videoId: string, listener: () => void): () => void {
      const key = writeRegistryKey(authorityKey, videoId);
      let subs = listeners.get(key);
      if (!subs) {
        subs = new Set();
        listeners.set(key, subs);
      }
      subs.add(listener);
      return () => {
        subs?.delete(listener);
        if (subs && subs.size === 0) listeners.delete(key);
      };
    },
    begin(authorityKey: string, videoId: string): number | null {
      const key = writeRegistryKey(authorityKey, videoId);
      const current = getEntry(key);
      if (current.status !== "idle") return null;
      const seq = current.seq + 1;
      setEntry(key, { status: "pending", seq });
      return seq;
    },
    settleSuccess(authorityKey: string, videoId: string, writeToken: number): void {
      const key = writeRegistryKey(authorityKey, videoId);
      const current = getEntry(key);
      if (current.status !== "pending" || current.seq !== writeToken) return;
      setEntry(key, { status: "needs_read", seq: writeToken });
    },
    settleKnownDenial(
      authorityKey: string,
      videoId: string,
      writeToken: number,
      canReopenImmediately: boolean,
    ): void {
      const key = writeRegistryKey(authorityKey, videoId);
      const current = getEntry(key);
      if (current.status !== "pending" || current.seq !== writeToken) return;
      setEntry(key, {
        status: canReopenImmediately ? "idle" : "needs_read",
        seq: writeToken,
      });
    },
    settleAccessDenied(
      authorityKey: string,
      videoId: string,
      writeToken: number,
      reason: "forbidden" | "not_found",
      message?: string,
    ): void {
      const key = writeRegistryKey(authorityKey, videoId);
      const current = getEntry(key);
      if (current.status !== "pending" || current.seq !== writeToken) return;
      setEntry(key, {
        status: "access_denied",
        seq: writeToken,
        reason,
        ...(message !== undefined ? { message } : {}),
      });
    },
    settleSessionLost(authorityKey: string, videoId: string, writeToken: number): void {
      const key = writeRegistryKey(authorityKey, videoId);
      const current = getEntry(key);
      if (current.status !== "pending" || current.seq !== writeToken) return;
      setEntry(key, { status: "session_lost", seq: writeToken });
    },
    settleUnknown(authorityKey: string, videoId: string, writeToken?: number): void {
      const key = writeRegistryKey(authorityKey, videoId);
      const current = getEntry(key);
      if (current.status === "unknown") return;
      if (writeToken !== undefined && current.seq !== writeToken) return;
      setEntry(key, { status: "unknown", seq: Math.max(current.seq, writeToken ?? current.seq) });
    },
    /** Capture a token only for reads started AFTER settlement. */
    captureReadToken(authorityKey: string, videoId: string): number | null {
      const current = getEntry(writeRegistryKey(authorityKey, videoId));
      if (current.status === "needs_read" || current.status === "access_denied") {
        return current.seq;
      }
      return null;
    },
    /** Reopen writes only after a complete, authorized, non-truncated read started post-settlement. */
    confirmAuthorizedRead(authorityKey: string, videoId: string, readToken: number | null): void {
      if (readToken === null) return;
      const key = writeRegistryKey(authorityKey, videoId);
      const current = getEntry(key);
      if (
        (current.status === "needs_read" || current.status === "access_denied") &&
        current.seq === readToken
      ) {
        setEntry(key, { status: "idle", seq: current.seq });
      }
    },
  };
}

export type PermissionWriteRegistry = ReturnType<typeof createPermissionWriteRegistry>;

function VideoCollabPermsManagerForOwner({
  videoId,
  videoTitle,
  subjects,
  publicMembers = [],
  editPrivilegeMode = "normal",
  authorityKey,
  onRefresh,
  onSessionLost,
  onAccessDenied,
  writeRegistry,
  notificationPreview,
  notificationPreviewUrl,
}: Props & { notificationPreview: string | null; notificationPreviewUrl: string | null }): React.ReactElement {
  const activeRef = React.useRef(false);
  const refreshRef = React.useRef(onRefresh);
  const sessionLostCallbackRef = React.useRef(onSessionLost);
  const accessDeniedCallbackRef = React.useRef(onAccessDenied);
  React.useLayoutEffect(() => {
    activeRef.current = true;
    return () => { activeRef.current = false; };
  }, []);
  React.useLayoutEffect(() => {
    refreshRef.current = onRefresh;
    sessionLostCallbackRef.current = onSessionLost;
    accessDeniedCallbackRef.current = onAccessDenied;
  }, [onRefresh, onSessionLost, onAccessDenied]);
  const subscribeRegistry = React.useCallback(
    (listener: () => void) =>
      writeRegistry ? writeRegistry.subscribe(authorityKey, videoId, listener) : () => {},
    [writeRegistry, authorityKey, videoId],
  );
  const getRegistryState = React.useCallback(
    () => (writeRegistry ? writeRegistry.getState(authorityKey, videoId) : IDLE_PERMISSION_WRITE_STATE),
    [writeRegistry, authorityKey, videoId],
  );
  const registryState = React.useSyncExternalStore(
    subscribeRegistry,
    getRegistryState,
    () => IDLE_PERMISSION_WRITE_STATE,
  );
  const [pending, setPending] = React.useState(false);
  const [writeFence] = React.useState(createPermissionWriteFence);
  const [reloadRequired, setReloadRequired] = React.useState(false);
  const [sessionLost, setSessionLost] = React.useState(false);
  const [accessDenied, setAccessDenied] = React.useState<{
    reason: "forbidden" | "not_found";
    message?: string;
  } | null>(null);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [grantDialog, setGrantDialog] = React.useState<GrantDialogState | null>(null);
  const [revokeDialog, setRevokeDialog] = React.useState<RevokeDialogState | null>(null);
  // Retire old confirmations before the changed preview can reach the DOM,
  // without resetting the in-flight, unknown-result or session-loss fence.
  // A title-only change with the same canonical URL preserves the dialog.
  const [dialogPreviewUrl, setDialogPreviewUrl] = React.useState(notificationPreviewUrl);
  if (dialogPreviewUrl !== notificationPreviewUrl) {
    setDialogPreviewUrl(notificationPreviewUrl);
    setGrantDialog(null);
    setRevokeDialog(null);
  }

  const editors = subjects.filter((s) => s.can_edit === 1);
  const publicEditors = editors.filter((s) => s.is_public_member === 1);
  const hiddenEditors = editors.filter((s) => s.is_public_member === 0);
  const unlinkedEditors = editors.filter((s) => !hasAccountLink(s));
  const grantCandidates = publicMembers.filter((p) => {
    if (p.can_edit === 1) return false;
    const candidateXId = parseCanonicalXId(p.x_user_id);
    // X IDなし/不正な公開メンバーは、押しても必ず失敗するため候補に出さない。
    if (!candidateXId) return false;
    const already = subjects.some(
      (s) =>
        s.can_edit === 1 &&
        parseCanonicalXId(s.x_user_id) === candidateXId,
    );
    return !already;
  });

  const registryPending = registryState.status === "pending";
  const registryNeedsRead = registryState.status === "needs_read";
  const registryUnknown = registryState.status === "unknown";
  const registryBlocked = registryState.status !== "idle";
  const writesDisabled = pending || reloadRequired || registryBlocked;

  const isSynchronouslyBlocked = () =>
    writeFence.needsReload() ||
    (writeRegistry ? writeRegistry.getState(authorityKey, videoId).status !== "idle" : false);

  const blockUntilReload = () => {
    writeFence.requireReload();
    setReloadRequired(true);
    setGrantDialog(null);
    setRevokeDialog(null);
  };

  const runPermissionChange = (
    action: () => Promise<VideoCollabResult>,
    successMessage: string,
    failureMessage: string,
  ) => {
    // pending の描画前に確認ボタンが再度押されても、付与・解除を重複送信しない。
    if (!activeRef.current || pending || writeFence.needsReload()) return;
    let writeToken: number | null = null;
    if (writeRegistry) {
      writeToken = writeRegistry.begin(authorityKey, videoId);
      if (writeToken === null) return;
      if (!writeFence.begin()) {
        writeRegistry.settleKnownDenial(authorityKey, videoId, writeToken, true);
        return;
      }
    } else if (!writeFence.begin()) {
      return;
    }
    setPending(true);
    setError(null);
    setMessage(null);
    void (async () => {
      try {
        if (!activeRef.current) {
          if (writeRegistry && writeToken !== null) {
            writeRegistry.settleKnownDenial(authorityKey, videoId, writeToken, true);
          }
          return;
        }
        let result: VideoCollabResult;
        try {
          result = await action();
        } catch {
          if (writeRegistry && writeToken !== null) {
            writeRegistry.settleUnknown(authorityKey, videoId, writeToken);
          }
          if (!activeRef.current) return;
          // 通信が途切れた場合は未保存と断定せず、再送前に現在の権限を確認させる。
          blockUntilReload();
          setError("編集権限の処理結果を確認できませんでした。最新の権限を確認するためページを再読み込みしてください。再読み込みまでは変更操作を停止しています。");
          return;
        }
        if (result.sessionLost === true) {
          if (writeRegistry && writeToken !== null) {
            writeRegistry.settleSessionLost(authorityKey, videoId, writeToken);
          }
          if (!activeRef.current) return;
          // Latch retirement before invoking the host; even an absent or
          // throwing host must leave the standalone manager noninteractive.
          blockUntilReload();
          setSessionLost(true);
          try { sessionLostCallbackRef.current?.(); } catch { /* Keep local denial. */ }
          return;
        }
        if (result.accessDenied) {
          if (writeRegistry && writeToken !== null) {
            writeRegistry.settleAccessDenied(
              authorityKey, videoId, writeToken, result.accessDenied, result.message,
            );
          }
          if (!activeRef.current) return;
          // Latch retirement before invoking the host; a write-side 403/404
          // must immediately retire private inventory and controls.
          blockUntilReload();
          setAccessDenied({ reason: result.accessDenied, message: result.message });
          try {
            accessDeniedCallbackRef.current?.(result.accessDenied, result.message);
          } catch { /* Keep local denial. */ }
          return;
        }
        if (!result.ok) {
          if (writeRegistry && writeToken !== null) {
            writeRegistry.settleKnownDenial(authorityKey, videoId, writeToken, activeRef.current);
          }
          if (!activeRef.current) return;
          setError(result.message ?? failureMessage);
          return;
        }
        if (writeRegistry && writeToken !== null) {
          writeRegistry.settleSuccess(authorityKey, videoId, writeToken);
        }
        // The request may already have committed on the server. Do not retry
        // or refresh a different owner; ignore its retired UI completion.
        if (!activeRef.current) return;
        const savedMessage = result.message ?? successMessage;
        setMessage(savedMessage);
        try {
          refreshRef.current();
        } catch {
          if (writeRegistry && writeToken !== null) {
            writeRegistry.settleUnknown(authorityKey, videoId, writeToken);
          }
          // 保存後の表示更新失敗で、成功した権限変更を失敗へ戻さない。
          if (activeRef.current) {
            blockUntilReload();
            setMessage(`${savedMessage} 一覧を更新できなかったため、ページを再読み込みして確認してください。再読み込みまでは変更操作を停止しています。`);
          }
        }
      } finally {
        writeFence.finish();
        if (activeRef.current) setPending(false);
      }
    })();
  };

  const submitUpsert = (draft: VideoCollabSubject | NewSubjectDraft, options: { notify: boolean }) => {
    if (!activeRef.current || isSynchronouslyBlocked() || notificationPreview === null) return;
    const xUserId = resolvedSubjectXId(draft);
    if (!xUserId) {
      setError("X ID は英数字とアンダースコア20文字以内で入力してください。");
      return;
    }
    runPermissionChange(
      async () => unwrapWriteResult(await upsertVideoCollaborator({
        videoId, xUserId, displayName: draft.display_name, canEdit: true,
        notify: options.notify, editPrivilegeMode,
      })),
      "更新しました。",
      "更新に失敗しました。",
    );
  };

  const submitRevoke = (subject: VideoCollabSubject) => {
    if (!activeRef.current || isSynchronouslyBlocked()) return;
    const xUserId = resolvedSubjectXId(subject);
    if (!xUserId) {
      setError("編集権限を解除するには有効な X ID が必要です。");
      return;
    }
    runPermissionChange(
      async () => unwrapWriteResult(await applyVideoCollaboratorPermissionsBatch({
        videoId, editPrivilegeMode, notify: false,
        intents: [{ x_user_id: xUserId, display_name: subject.display_name || "@" + xUserId, intent: "off" }],
      })),
      "解除しました。",
      "解除に失敗しました。",
    );
  };

  const openGrantDialog = (
    subject: VideoCollabSubject | NewSubjectDraft,
    displayName: string,
  ) => {
    if (!activeRef.current || isSynchronouslyBlocked()) return;
    if (!hasResolvableSubject(subject)) {
      setError("X ID は英数字とアンダースコア20文字以内で入力してください。");
      return;
    }
    if (notificationPreview === null) {
      setError("通知内容を確認できません。ページを再読み込みしてください。");
      return;
    }
    setGrantDialog({ subject, displayName });
  };

  const renderEditorRow = (s: VideoCollabSubject) => {
    const linked = hasAccountLink(s);
    return (
      <li key={subjectKey(s)} className={styles.row}>
        <div className={styles.rowHead}>
          <div className={styles.rowIdentity}>
            <strong>{s.display_name}</strong>
            <div className={styles.rowSub}>
              {s.x_user_id ? `@${s.x_user_id}` : "(X ID未設定)"}
            </div>
            <p className={styles.rowStatus}>
              {linked
                ? "編集できます"
                : "権限は付与済みです。X IDをログインアカウントへ連携すると編集できます。"}
            </p>
          </div>
          <CompactEditorBadges subject={s} />
        </div>
        <div className={styles.rowActions}>
          <button
            type="button"
            className="fn-btn fn-btn-ghost fn-btn-sm"
            disabled={writesDisabled}
            onClick={() => { if (!isSynchronouslyBlocked()) setRevokeDialog({ subject: s }); }}
          >
            変更
          </button>
        </div>
      </li>
    );
  };

  if (sessionLost || registryState.status === "session_lost") {
    return <p role="alert" className={styles.feedbackErr}>ログインが必要です。</p>;
  }
  const deniedInfo = accessDenied ?? (registryState.status === "access_denied"
    ? { reason: registryState.reason, message: registryState.message }
    : null);
  if (deniedInfo) {
    return (
      <p role="alert" className={styles.feedbackErr}>
        {deniedInfo.message ?? (deniedInfo.reason === "not_found"
          ? "対象の作品が見つかりません。"
          : "編集権限を管理する権限がありません。")}
      </p>
    );
  }

  return (
    <div id="video-collab-perms" className={styles.root}>
      <p className={styles.intro}>
        共同編集権限（can_edit）は X ID に付与します。その X ID がログインアカウントへ承認済み連携されると、
        作品所有者として一般作品権限の範囲で実際に編集できます。未連携でも権限を先に付与できますが、
        連携完了までは編集できません。付与・解除は作者所有者、または video.permissions を持つ運営・管理者のみ可能です。
        合作所有者は他者へ再委譲できません。提出主体・YouTube ID・公開状態などは通常モードでは編集できず、
        管理者またはイベント運営権限が必要です。
      </p>

      {unlinkedEditors.length > 0 ? (
        <div role="status" className={styles.calloutWarn}>
          <strong>X ID連携待ちの編集者が {unlinkedEditors.length} 人います</strong>
          <p style={{ margin: "6px 0 0", fontSize: 12, lineHeight: 1.55 }}>
            権限自体は保存済みです。対象の X ID とログインアカウントの連携が承認されると編集できるようになります。
          </p>
        </div>
      ) : null}

      <section className={styles.section} aria-labelledby="collab-editors-heading">
        <h3 id="collab-editors-heading" className={styles.sectionTitle}>
          現在編集できる人
        </h3>
        {editors.length === 0 ? (
          <p className={styles.sectionHint}>まだ作品編集に参加できる人はいません。</p>
        ) : publicEditors.length > 0 ? (
          <ul className={styles.rowList}>{publicEditors.map(renderEditorRow)}</ul>
        ) : (
          <p className={styles.sectionHint}>
            公開メンバーとして権限が付与された人はいません。非公開編集者のみの場合は下のセクションを確認してください。
          </p>
        )}
      </section>

      {hiddenEditors.length > 0 ? (
        <section className={styles.section} aria-labelledby="collab-hidden-heading">
          <h3 id="collab-hidden-heading" className={styles.sectionTitle}>
            非公開編集者
          </h3>
          <p className={styles.sectionHint}>
            作品ページには表示されません。公開メンバー欄から削除する操作とは別です。
          </p>
          <ul className={styles.rowList}>{hiddenEditors.map(renderEditorRow)}</ul>
        </section>
      ) : null}

      {grantCandidates.length > 0 ? (
        <section className={styles.section} aria-labelledby="collab-from-public-heading">
          <h3 id="collab-from-public-heading" className={styles.sectionTitle}>
            公開メンバー
          </h3>
          <p className={styles.sectionHint}>
            メンバー欄に載っているが、まだ編集権がない人です。
          </p>
          <ul className={styles.candidateList}>
            {grantCandidates.map((p) => {
              const xUserId = parseCanonicalXId(p.x_user_id)!;
              const label = `${p.display_name} @${xUserId}`;
              return (
                <li key={`pub-${xUserId}`}>
                  <button
                    type="button"
                    className={styles.candidateBtn}
                    disabled={writesDisabled}
                    onClick={() =>
                      openGrantDialog(
                        {
                          x_user_id: xUserId,
                          display_name: p.display_name,
                          user_id: null,
                          can_edit: 0,
                          is_public_member: 1,
                        },
                        p.display_name,
                      )
                    }
                  >
                    {label}
                    {p.role ? (
                      <span style={{ color: "var(--text-muted)", marginLeft: 6 }}>
                        · {p.role}
                      </span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <AddHiddenEditorForm
        key={notificationPreviewUrl ?? ""}
        pending={writesDisabled}
        onAdd={(draft) => openGrantDialog(draft, draft.display_name)}
      />

      {message ? (
        <p className={styles.feedbackOk}>
          <span aria-hidden="true">✓</span> {message}
        </p>
      ) : null}
      {error ? (
        <p className={styles.feedbackErr} role="alert">
          <span aria-hidden="true">!</span> {error}
        </p>
      ) : null}
      {!error && registryPending && !pending ? (
        <p className={styles.feedbackErr} role="status">
          <span aria-hidden="true">!</span> 前の編集権限の変更が処理中です。完了後に最新の一覧を確認するまで変更操作を停止しています。
        </p>
      ) : null}
      {!error && registryNeedsRead && !pending ? (
        <div className={styles.feedbackErr} role="alert">
          <p style={{ margin: 0 }}>
            <span aria-hidden="true">!</span> 前の編集権限の変更が完了しました。最新の一覧を再取得して確認するまで変更操作を停止しています。
          </p>
          <button
            type="button"
            className="fn-btn fn-btn-ghost fn-btn-sm"
            style={{ marginTop: 8 }}
            onClick={() => { refreshRef.current(); }}
          >
            最新の一覧を再取得
          </button>
        </div>
      ) : null}
      {!error && registryUnknown ? (
        <p className={styles.feedbackErr} role="alert">
          <span aria-hidden="true">!</span> 編集権限の処理結果を確認できませんでした。最新の権限を確認するためページを再読み込みしてください。再読み込みまでは変更操作を停止しています。
        </p>
      ) : null}

      <PermissionDialog
        open={!!grantDialog && !writesDisabled}
        title="作品編集に参加させますか？"
        message={
          grantDialog
            ? `${grantDialog.displayName} さんの X ID に、作品「${videoTitle}」の編集権限を付与します。X IDがログインアカウントに連携済みなら、許可された範囲で直ちに作品情報を編集できます。`
            : ""
        }
        note="未連携の X ID にも権限は保存できます。その場合はアカウント連携の承認後に編集可能になります。提出主体・YouTube ID・公開状態などの重要項目は、管理者またはイベント権限が必要です。"
        preview={grantDialog ? notificationPreview ?? undefined : undefined}
        actions={[
          {
            label: "付与して通知する",
            variant: "primary",
            onClick: () => {
              const target = grantDialog;
              setGrantDialog(null);
              if (target) submitUpsert(target.subject, { notify: true });
            },
          },
          {
            label: "付与のみ",
            variant: "ghost",
            onClick: () => {
              const target = grantDialog;
              setGrantDialog(null);
              if (target) submitUpsert(target.subject, { notify: false });
            },
          },
        ]}
        onCancel={() => setGrantDialog(null)}
      />

      <PermissionDialog
        open={!!revokeDialog && !writesDisabled}
        title="編集権限を変更しますか？"
        message={
          revokeDialog
            ? `${revokeDialog.subject.display_name} さんの作品編集権限を解除します。`
            : ""
        }
        note={
          revokeDialog ? (
            <>
              {revokeDialog.subject.is_public_member === 1
                ? "公開メンバーとしての表示・役割・コメントは残ります。"
                : "非公開編集者のため、権限解除後にこの一覧から削除されます。"}
              <div style={{ marginTop: 10 }}>
                <SubjectBadges subject={revokeDialog.subject} />
              </div>
            </>
          ) : undefined
        }
        actions={[
          {
            label: "解除する",
            variant: "danger",
            onClick: () => {
              const target = revokeDialog?.subject;
              setRevokeDialog(null);
              if (target) submitRevoke(target);
            },
          },
        ]}
        onCancel={() => setRevokeDialog(null)}
      />
    </div>
  );
}

function AddHiddenEditorForm({
  pending,
  onAdd,
}: {
  pending: boolean;
  onAdd: (draft: NewSubjectDraft) => void;
}): React.ReactElement {
  const [open, setOpen] = React.useState(false);
  const [name, setName] = React.useState("");
  const [xUserId, setXUserId] = React.useState("");

  if (!open) {
    return (
      <button
        type="button"
        className="fn-btn fn-btn-ghost fn-btn-sm"
        onClick={() => setOpen(true)}
        disabled={pending}
        style={{ justifySelf: "flex-start" }}
      >
        <span aria-hidden="true">＋</span> 非公開編集者を追加
      </button>
    );
  }

  const canonicalXUserId = parseCanonicalXId(xUserId);
  const canSubmit = name.trim().length > 0 && canonicalXUserId !== null;
  const showXIdError = xUserId.trim().length > 0 && canonicalXUserId === null;

  return (
    <div className={styles.addPanel}>
      <p className={styles.sectionHint} style={{ margin: 0 }}>
        公開メンバーとして表示したい場合は、上のメンバー欄に追加してください。ここは
        <strong> 表示されない編集者 </strong>
        向けです。編集権限は X ID に付与されます。
      </p>
      <div className={styles.fieldRow}>
        <input
          type="text"
          className="fn-input"
          placeholder="表示名"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={80}
        />
        <input
          type="text"
          className="fn-input"
          placeholder="X ID (@ なし・必須)"
          value={xUserId}
          onChange={(e) => setXUserId(e.target.value)}
          pattern="[A-Za-z0-9_]{1,20}"
          maxLength={20}
          aria-invalid={showXIdError || undefined}
          required
        />
      </div>
      {showXIdError ? (
        <p className={styles.feedbackErr} role="alert">
          X ID は英数字とアンダースコア20文字以内で入力してください。
        </p>
      ) : null}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <button
          type="button"
          className="fn-btn fn-btn-primary fn-btn-sm"
          disabled={!canSubmit || pending}
          onClick={() => {
            if (!canonicalXUserId) return;
            onAdd({
              display_name: name.trim(),
              x_user_id: canonicalXUserId,
              user_id: null,
            });
            setName("");
            setXUserId("");
            setOpen(false);
          }}
        >
          確認へ進む
        </button>
        <button
          type="button"
          className="fn-btn fn-btn-ghost fn-btn-sm"
          disabled={pending}
          onClick={() => {
            setOpen(false);
            setName("");
            setXUserId("");
          }}
        >
          キャンセル
        </button>
      </div>
    </div>
  );
}
