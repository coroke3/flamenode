/** MIG-0725 U03/U04: X ID link request queue with canonical MIG-0605 SA-090/091 review controls. */
import * as React from "react";
import { sliceCodeUnitsSafe, type ManageXLinkRequest, type ManageXLinkRequestsResponse } from "@flamenode/contracts";
import type { OpsFetch, OpsResult } from "../../api/read.js";
import {
  approveXIdLinkRequest,
  isExactReviewRequestId,
  readManageXLinkRequests,
  rejectXIdLinkRequest,
  type XIdLinkReviewWriteResult,
} from "../../api/manageXLinkRequests.js";
import { ConsolePageHeader } from "../../components/shared/ConsolePageHeader.js";
import { ManageXIcon } from "../../components/shared/ManageXIcon.js";
import { FnTable } from "../../components/shared/FnTable.js";
import { NotFoundView } from "../NotFoundView.js";
import { AUTH_UNAVAILABLE, useOpsAuthority } from "../guard.js";
import { useApiResult, type OpsDataState } from "../useApiResult.js";

const DEFAULT_FETCH: OpsFetch = (path, init) => fetch(path, init);
const fullDate = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit",
});

function formatRequestedAt(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const date = new Date(value * 1000);
  return Number.isFinite(date.getTime()) ? fullDate.format(date) : "—";
}

function safeIconUrl(raw: string | null): string | null {
  if (!raw || /[\u0000-\u0020\u007f\\]/.test(raw)) return null;
  // WHATWG treats "/\\evil.example" as an external network-path URL.
  // Check for both slash forms before passing any source to an <img>.
  if (raw.startsWith("/") && !raw.startsWith("//")) return raw;
  if (!raw.startsWith("https://")) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname && !url.username && !url.password
      ? raw : null;
  } catch {
    return null;
  }
}

/** Preserve the existing display normalization, but never link an unrepresentable ID. */
function xIdPreviewSegment(normalized: string): string | null {
  if (!normalized || normalized === "." || normalized === "..") return null;
  try { return encodeURIComponent(normalized); }
  catch { return null; }
}

function XIdPreview({ id, name, icon, compact = false }: {
  id: string; name?: string | null; icon?: string | null; compact?: boolean;
}): React.ReactElement {
  const normalized = id.replace(/^@/, "");
  const segment = xIdPreviewSegment(normalized);
  const safeIcon = safeIconUrl(icon ?? null);
  return <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
    <ManageXIcon
      iconUrl={safeIcon} label={name ?? normalized} size={compact ? 24 : 36}
      className="x-link-request-avatar" fallbackClassName="x-link-request-avatar-fallback"
      style={{ border: "1px solid var(--border-subtle)", background: "var(--bg-elevated)", flexShrink: 0 }}
    />
    <span>
      <strong>{name ? name + " " : ""}@{normalized}</strong>
      {segment === null ? <span className="fn-td-muted">プロフィールリンクを表示できません</span> : (
        <span style={{ display: "flex", gap: 8, fontSize: 11 }}>
          <a href={"https://x.com/" + segment} target="_blank"
            rel="noopener noreferrer">Xで確認</a>
          <a href={"/user/" + segment} target="_blank"
            rel="noopener noreferrer">FlameNode</a>
        </span>
      )}
    </span>
  </span>;
}

function Row({ row, children }: { row: ManageXLinkRequest; children?: React.ReactNode }): React.ReactElement {
  const type = row.request_type === "new_link" || row.request_type === "existing_link"
    ? "X ID連携" : row.request_type;
  const discordIcon = safeIconUrl(row.discord_image);
  return <tr>
    <td style={{ fontSize: 11, overflowWrap: "anywhere" }}>{row.id}</td>
    <td><XIdPreview id={row.requested_x_id} name={row.requested_x_name}
      icon={row.requested_icon_url} /></td>
    <td>
      <span className="fn-badge fn-badge-soft">{type}</span>
      {row.target_x_user_id ? <div style={{ marginTop: 8 }}>
        <XIdPreview id={row.target_x_user_id} icon={row.target_icon_url} compact />
      </div> : null}
    </td>
    <td><span style={{ display: "flex", alignItems: "center", gap: 8 }}>
      {discordIcon ? <img src={discordIcon} alt="" width={32} height={32}
        referrerPolicy="no-referrer" style={{ borderRadius: "50%", objectFit: "cover" }} /> : null}
      <span><strong>{row.discord_name ?? "Discord user"}</strong>
        <span style={{ display: "block", fontSize: 11, overflowWrap: "anywhere" }}>
          {row.requested_by_auth_user_id}
        </span>
      </span>
    </span></td>
    <td><time>{formatRequestedAt(row.requested_at)}</time></td>
    {children}
  </tr>;
}

type ReviewActions = {
  // Opaque, nonempty host-verified authorization generation. Never reuse a
  // retired value after reauthentication, authority change, or adapter absence.
  authorizationEpoch: string;
  approve: (requestId: string) => Promise<XIdLinkReviewWriteResult>;
  reject: (requestId: string, reason: string) => Promise<XIdLinkReviewWriteResult>;
  // The host must check the supplied lease before publishing an async refresh.
  onRefresh: (authorizationEpoch: string, isCurrent: () => boolean) => void | Promise<void>;
  onAnonymous: () => void;
  // Host revalidates authority; do not treat a forbidden result as sign-out.
  onForbidden: () => void;
};

// Host supplies this only from a GET associated with the stated generation.
type AuthorizedQueue = {
  authorizationEpoch: string;
  result: OpsDataState<ManageXLinkRequestsResponse>;
};

const REVIEW_UNAVAILABLE = "処理結果を確認できません。同じ申請の再操作を停止しました。再読み込みして状態を確認してください。";

function isLinkRequest(row: ManageXLinkRequest): boolean {
  return row.request_type === "new_link" || row.request_type === "existing_link";
}

function isReviewableLinkRequest(row: ManageXLinkRequest): boolean {
  return isLinkRequest(row) && isExactReviewRequestId(row.id);
}

/**
 * Absent reviewActions means read-only (used by unit tests and static previews).
 * The mounted ManageXLinkRequests route binds canonical MIG-0605 SA-090/091
 * actions to an authorization-generation-scoped GET receipt. Ordinary
 * same-authority refresh retains the authorized snapshot; a new authority
 * never inherits it. Server-side permission, CAS and audit remain authoritative.
 */
export function ManageXLinkRequestsBody({ data: readOnlyData, reviewActions: proposedActions, authorizedQueue }: {
  data: ManageXLinkRequestsResponse;
  reviewActions?: ReviewActions;
  authorizedQueue?: AuthorizedQueue;
}): React.ReactElement {
  const reviewModeCommitted = React.useRef(false);
  const committedEpoch = React.useRef<string | undefined>(undefined);
  const retiredEpochs = React.useRef(new Set<string>());
  const reviewMode = reviewModeCommitted.current || proposedActions !== undefined || authorizedQueue !== undefined;
  const validActions = typeof proposedActions?.authorizationEpoch === "string" &&
    proposedActions.authorizationEpoch.trim() ? proposedActions : undefined;
  const epoch = validActions?.authorizationEpoch;
  const queueData = epoch !== undefined && !retiredEpochs.current.has(epoch) &&
    authorizedQueue && authorizedQueue.authorizationEpoch === epoch &&
    authorizedQueue.result.status === "ok" ? authorizedQueue.result.data : null;
  const reviewActions = queueData !== null ? validActions : undefined;
  const data = queueData ?? readOnlyData;
  const [pending, setPending] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const [rejectingId, setRejectingId] = React.useState<string | null>(null);
  const [reason, setReason] = React.useState("");
  const [authLost, setAuthLost] = React.useState<"anonymous" | "forbidden" | null>(null);
  const [acknowledged, setAcknowledged] = React.useState<ReadonlySet<string>>(() => new Set());
  const acknowledgedRef = React.useRef(new Set<string>());
  const [quarantined, setQuarantined] = React.useState<ReadonlySet<string>>(() => new Set());
  const quarantinedRef = React.useRef(new Set<string>());
  const inFlight = React.useRef<{ rowId: string; generation: object } | null>(null);
  const denied = React.useRef(false);
  const generation = React.useRef<object | null>(null);
  const lastAuthorizedEpoch = React.useRef<string | undefined>(undefined);
  const actionsRef = React.useRef(reviewActions);

  React.useLayoutEffect(() => {
    // A committed adapter/epoch transition invalidates receipts even if the
    // very same adapter object later returns (A -> B -> A or A -> absent -> A).
    // Retirement is a committed transition, not a render or StrictMode cleanup.
    // Once review mode has been used, falling back to the untagged read-only
    // prop would expose stale private rows while the host revalidates.
    if (reviewMode) reviewModeCommitted.current = true;
    if (committedEpoch.current !== epoch) {
      if (committedEpoch.current !== undefined) retiredEpochs.current.add(committedEpoch.current);
      committedEpoch.current = epoch;
    }
    const token = {};
    generation.current = token;
    actionsRef.current = reviewActions;
    const outstanding = inFlight.current;
    if (outstanding && outstanding.generation !== token) {
      // The abandoned write may already have committed. Keep the global
      // single-flight lock until it settles, and fence that request from replay
      // for this mounted candidate. The future host must reconcile by authorized
      // read/CAS; do not infer non-commit or retry from an obsolete receipt.
      quarantinedRef.current.add(outstanding.rowId);
      setQuarantined(new Set(quarantinedRef.current));
    }
    setMessage(null);
    setRejectingId(null);
    setReason("");
    if (reviewActions && epoch !== undefined && epoch !== lastAuthorizedEpoch.current) {
      // Only a new authority AND its successful GET may clear a denial.
      lastAuthorizedEpoch.current = epoch;
      denied.current = false;
      setAuthLost(null);
      // Retain no-replay protection for previously acknowledged global IDs,
      // without carrying their success messages into the next generation.
      for (const id of acknowledgedRef.current) quarantinedRef.current.add(id);
      setQuarantined(new Set(quarantinedRef.current));
      acknowledgedRef.current.clear();
      setAcknowledged(new Set());
    }
    return () => { generation.current = null; actionsRef.current = undefined; };
  }, [reviewActions, epoch, reviewMode]);

  React.useLayoutEffect(() => {
    if (rejectingId !== null && !data.rows.some(row => row.id === rejectingId && isReviewableLinkRequest(row))) {
      setRejectingId(null);
      setReason("");
    }
  }, [data.rows, rejectingId]);

  function closeReject(): void {
    setRejectingId(null);
    setReason("");
  }

  // Synchronous row-local fence: a later GET or adapter generation in this
  // mounted queue cannot prove an uncertain POST failed to commit. Other
  // pending request IDs remain actionable; no automatic replay or refresh.
  function quarantineUncertain(rowId: string): void {
    quarantinedRef.current.add(rowId);
    setQuarantined(new Set(quarantinedRef.current));
    closeReject();
    setMessage(REVIEW_UNAVAILABLE);
  }

  async function run(row: ManageXLinkRequest, action: "approve" | "reject"): Promise<void> {
    const adapter = actionsRef.current;
    const token = generation.current;
    if (!adapter || !token || denied.current || inFlight.current ||
        !isReviewableLinkRequest(row) || acknowledgedRef.current.has(row.id) ||
        quarantinedRef.current.has(row.id)) return;
    // Synchronous global queue fence: the old finally may release only its own
    // operation, never a newer one. Context rotation is not server cancellation.
    const operation = { rowId: row.id, generation: token };
    inFlight.current = operation;
    setPending(true);
    setMessage(null);
    const operationEpoch = adapter.authorizationEpoch;
    const isCurrent = () => generation.current === token && actionsRef.current === adapter &&
      adapter.authorizationEpoch === operationEpoch && !denied.current;
    try {
      const result = action === "approve"
        ? await adapter.approve(row.id)
        : await adapter.reject(row.id, sliceCodeUnitsSafe(reason.trim(), 500));
      if (!isCurrent()) return;
      if (result.status === "anonymous" || result.status === "forbidden") {
        // A private queue must not survive an authoritative write denial.
        // Latch before notifying the host, and never reuse the rejected epoch.
        denied.current = true;
        setAuthLost(result.status);
        if (result.status === "anonymous") adapter.onAnonymous();
        else adapter.onForbidden();
        return;
      }
      if (result.status !== "ok") {
        quarantineUncertain(row.id);
        return;
      }
      setMessage(result.data.message ?? (result.data.ok ? "処理しました。" : "処理に失敗しました。"));
      if (result.data.ok) {
        // Do not allow another write for an acknowledged pending record if a
        // refresh fails or returns the old queue. Do not replay the POST.
        acknowledgedRef.current.add(row.id);
        setAcknowledged(new Set(acknowledgedRef.current));
        closeReject();
        try {
          await adapter.onRefresh(operationEpoch, isCurrent);
        } catch {
          if (isCurrent()) setMessage((current) => (current ?? "処理しました。") + " 一覧の再取得に失敗しました。再読み込みしてください。");
        }
      }
    } catch {
      if (isCurrent() && !denied.current) quarantineUncertain(row.id);
    } finally {
      if (inFlight.current === operation) {
        inFlight.current = null;
        if (generation.current !== null) setPending(false);
      }
    }
  }

  if (authLost === "forbidden") {
    return <div role="alert">X ID連携申請を処理できませんでした。権限を再確認してください。</div>;
  }
  if (authLost || (reviewMode && queueData === null)) {
    return <div role="status" aria-busy="true">読み込み中...</div>;
  }

  return <div className="manage-x-link-requests">
    <ConsolePageHeader title="X ID 申請"
      description={reviewActions ? "X ID連携申請を承認・却下します。統合操作は管理者画面に限定されます。" : "X ID連携申請の内容を確認します。承認・却下操作は移行検証中です。"}
      backHref="/manage" backLabel="イベント運営トップへ" accent>
      <span className="fn-badge fn-badge-soft">{data.rows.length}件</span>
    </ConsolePageHeader>
    <section className="fn-console-section">
      {message ? <p role="status" className="fn-text-sm">{message}</p> : null}
      {data.rows.length === 0
        ? <p className="fn-muted fn-text-sm">承認待ちの X ID 連携申請はありません。</p>
        : <FnTable className="approval-queue-table approval-queue-table-xid">
          <thead><tr><th>申請 ID</th><th>X ID</th><th>種別</th><th>申請者</th><th>申請日時</th>{reviewActions ? <th>操作</th> : null}</tr></thead>
          <tbody>{data.rows.map((row) => <Row key={row.id} row={row}>
            {reviewActions ? <td>
              {isReviewableLinkRequest(row) ? <>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button type="button" className="fn-btn fn-btn-primary fn-btn-sm"
                    disabled={pending || acknowledged.has(row.id) || quarantined.has(row.id)}
                    onClick={() => { void run(row, "approve"); }}>承認</button>
                  <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm"
                    disabled={pending || acknowledged.has(row.id) || quarantined.has(row.id)}
                    onClick={() => {
                      setRejectingId(rejectingId === row.id ? null : row.id);
                      setReason("");
                    }}>却下</button>
                </div>
                {quarantined.has(row.id) ? <p className="fn-text-sm">
                  再操作停止中。再読み込みして申請の状態を確認してください。
                </p> : null}
                {rejectingId === row.id && !acknowledged.has(row.id) && !quarantined.has(row.id) ? <div style={{
                  marginTop: 8, display: "flex", flexDirection: "column", gap: 6, maxWidth: 280,
                }}>
                  <textarea className="fn-input" placeholder="却下理由 (任意・履歴に残る)"
                    aria-label="却下理由" rows={2} maxLength={500} disabled={pending}
                    value={reason} onChange={(event) => setReason(sliceCodeUnitsSafe(event.target.value, 500))} />
                  <div style={{ display: "flex", gap: 6 }}>
                    <button type="button" className="fn-btn fn-btn-danger fn-btn-sm"
                      disabled={pending} onClick={() => { void run(row, "reject"); }}>理由を添えて却下</button>
                    <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm"
                      disabled={pending} onClick={closeReject}>キャンセル</button>
                  </div>
                </div> : null}
              </> : isLinkRequest(row) ? <p className="fn-text-sm">申請IDを確認できないため操作できません。</p> : "—"}
            </td> : null}
          </Row>)}</tbody>
        </FnTable>}
    </section>
  </div>;
}

export function xLinkRequestRedirect(result: OpsResult<ManageXLinkRequestsResponse> | { status: "loading" }): string | null {
  if (result.status === "anonymous") return "/entry?next=%2Fmanage%2Fx-link-requests";
  if (result.status === "forbidden") return result.reason === "manage_access_required"
    ? "/dashboard" : AUTH_UNAVAILABLE;
  return null;
}

/** OpsGate controls the surface; Hono manageGate controls privileged X link permissions. */
export function ManageXLinkRequestsView({ data, reviewActions, authorizedQueue }: {
  data: OpsDataState<ManageXLinkRequestsResponse>;
  reviewActions?: ReviewActions;
  authorizedQueue?: AuthorizedQueue;
}): React.ReactElement {
  if (data.status === "loading" || xLinkRequestRedirect(data)) {
    return <div role="status" aria-busy="true">読み込み中...</div>;
  }
  if (data.status === "notFound") return <NotFoundView />;
  if (data.status === "ok") {
    return <ManageXLinkRequestsBody
      data={data.data}
      reviewActions={reviewActions}
      authorizedQueue={authorizedQueue}
    />;
  }
  return <div role="alert">X ID連携申請を取得できませんでした。再読み込みしてください。</div>;
}

export function ManageXLinkRequests({ fetchFn = DEFAULT_FETCH }: { fetchFn?: OpsFetch }): React.ReactElement {
  const authority = useOpsAuthority();
  const authorityKey = authority?.generation ?? null;
  const [lifetime, setLifetime] = React.useState(() => ({
    fetchFn,
    authorityKey,
    generation: 1,
  }));
  let generation = lifetime.generation;
  if (lifetime.fetchFn !== fetchFn || lifetime.authorityKey !== authorityKey) {
    generation += 1;
    setLifetime({ fetchFn, authorityKey, generation });
  }
  const authorizationEpoch = `manage-x-link-requests-${generation}`;
  const [refreshKey, setRefreshKey] = React.useState(0);
  const data = useApiResult(
    (signal) => readManageXLinkRequests(fetchFn, signal),
    authorizationEpoch,
    refreshKey,
  );
  const redirect = xLinkRequestRedirect(data);
  React.useEffect(() => { if (redirect) window.location.assign(redirect); }, [redirect]);
  const reviewActions = React.useMemo<ReviewActions>(() => ({
    authorizationEpoch,
    approve: (requestId) => approveXIdLinkRequest(fetchFn, requestId),
    reject: (requestId, reason) => rejectXIdLinkRequest(fetchFn, requestId, reason),
    onRefresh: (_epoch, isCurrent) => {
      if (isCurrent()) setRefreshKey((current) => current + 1);
    },
    onAnonymous: () => {
      window.location.assign("/entry?next=%2Fmanage%2Fx-link-requests");
    },
    // Keep the forbidden latch visible and fail-closed instead of treating it as sign-out.
    onForbidden: () => {},
  }), [authorizationEpoch, fetchFn]);
  const authorizedQueue = React.useMemo<AuthorizedQueue>(
    () => ({ authorizationEpoch, result: data }),
    [authorizationEpoch, data],
  );
  return <ManageXLinkRequestsView data={data} reviewActions={reviewActions} authorizedQueue={authorizedQueue} />;
}
