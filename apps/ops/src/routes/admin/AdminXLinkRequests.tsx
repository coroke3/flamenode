/** MIG-0732 U06: /admin/x-link-requests route backed by /api/admin-read/x-link-requests & SA-090/091. */
import * as React from "react";
import {
  sliceCodeUnitsSafe,
  type AdminXLinkAuditRow,
  type AdminXLinkRejectedRow,
  type AdminXLinkRequestRow,
  type AdminXLinkRequestsResponse,
} from "@flamenode/contracts";
import type { OpsFetch } from "../../api/read.js";
import {
  approveXIdLinkRequest,
  isExactReviewRequestId,
  readAdminXLinkRequests,
  rejectXIdLinkRequest,
  type XIdLinkReviewWriteResult,
} from "../../api/adminXLinkRequests.js";
import { AdminUserManagementTabs } from "../../components/admin/AdminUserManagementTabs.js";
import { ConsolePageHeader } from "../../components/shared/ConsolePageHeader.js";
import { FnTable } from "../../components/shared/FnTable.js";
import { formatRequestedAt, safeIconUrl, XIdPreview } from "../manage/ManageXLinkRequests.js";
import { NotFoundView } from "../NotFoundView.js";
import { AUTH_UNAVAILABLE } from "../guard.js";
import { useApiResult, type OpsDataState } from "../useApiResult.js";

const DEFAULT_FETCH: OpsFetch = (path, init) => fetch(path, init);
const REVIEW_UNAVAILABLE =
  "処理結果を確認できません。同じ申請の再操作を停止しました。再読み込みして状態を確認してください。";

function isReviewableLinkRequest(row: AdminXLinkRequestRow): boolean {
  return (
    (row.request_type === "new_link" || row.request_type === "existing_link") &&
    isExactReviewRequestId(row.id)
  );
}

export function AdminXLinkRequestsView({
  data,
  onApprove,
  onReject,
  onRefresh,
  onForbidden,
  onAnonymous,
}: {
  data: AdminXLinkRequestsResponse;
  onApprove?: (requestId: string) => Promise<XIdLinkReviewWriteResult>;
  onReject?: (requestId: string, reason: string) => Promise<XIdLinkReviewWriteResult>;
  onRefresh?: () => void;
  onForbidden?: () => void;
  onAnonymous?: () => void;
}): React.ReactElement {
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [lockedIds, setLockedIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const [reasons, setReasons] = React.useState<Record<string, string>>({});
  const [notice, setNotice] = React.useState<{ ok: boolean; text: string } | null>(null);

  const runAction = async (
    requestId: string,
    kind: "approve" | "reject",
  ): Promise<void> => {
    if (busyId !== null || lockedIds.has(requestId)) return;
    const fn = kind === "approve" ? onApprove : onReject;
    if (!fn) return;
    setBusyId(requestId);
    setNotice(null);
    try {
      const result =
        kind === "approve"
          ? await (fn as (id: string) => Promise<XIdLinkReviewWriteResult>)(requestId)
          : await (fn as (id: string, reason: string) => Promise<XIdLinkReviewWriteResult>)(
              requestId,
              sliceCodeUnitsSafe(reasons[requestId] ?? "", 200),
            );
      if (result.status === "anonymous") {
        onAnonymous?.();
        return;
      }
      if (result.status === "forbidden") {
        onForbidden?.();
        return;
      }
      if (result.status === "unavailable") {
        setLockedIds((prev) => new Set(prev).add(requestId));
        setNotice({ ok: false, text: REVIEW_UNAVAILABLE });
        return;
      }
      if (result.data.ok) {
        setNotice({
          ok: true,
          text:
            result.data.message ??
            (kind === "approve" ? "申請を承認しました。" : "申請を却下しました。"),
        });
        onRefresh?.();
      } else {
        setNotice({ ok: false, text: result.data.message ?? "処理できませんでした。" });
      }
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="admin-x-link-requests">
      <AdminUserManagementTabs active="link-requests" />
      <ConsolePageHeader
        title="X ID連携申請"
        description="保留中の Discord と X ID の連携申請を確認し、承認・却下を行います。"
      />
      {notice ? (
        <div role={notice.ok ? "status" : "alert"} className={notice.ok ? "fn-alert-ok" : "fn-alert-error"}>
          {notice.text}
        </div>
      ) : null}

      <section aria-label="保留中の連携申請">
        <h2>保留中の申請（{data.pending.length}件）</h2>
        {data.pending.length === 0 ? (
          <p className="fn-td-muted">保留中の申請はありません。</p>
        ) : (
          <FnTable>
            <thead>
              <tr>
                <th>申請ID</th>
                <th>申請X ID</th>
                <th>種別</th>
                <th>申請者</th>
                <th>申請日時</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {data.pending.map((row) => {
                const typeLabel =
                  row.request_type === "new_link" || row.request_type === "existing_link"
                    ? "X ID連携"
                    : row.request_type;
                const discordIcon = safeIconUrl(row.discord_image);
                const canReview = Boolean(onApprove && onReject && isReviewableLinkRequest(row));
                const disabled = busyId !== null || lockedIds.has(row.id);
                return (
                  <tr key={row.id}>
                    <td style={{ fontSize: 11, overflowWrap: "anywhere" }}>{row.id}</td>
                    <td>
                      <XIdPreview
                        id={row.requested_x_id}
                        name={row.requested_x_name}
                        icon={row.requested_icon_url}
                      />
                    </td>
                    <td>
                      <span className="fn-badge fn-badge-soft">{typeLabel}</span>
                      {row.target_x_user_id ? (
                        <div style={{ marginTop: 8 }}>
                          <XIdPreview
                            id={row.target_x_user_id}
                            icon={row.target_icon_url}
                            compact
                          />
                        </div>
                      ) : null}
                    </td>
                    <td>
                      <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        {discordIcon ? (
                          <img
                            src={discordIcon}
                            alt=""
                            width={32}
                            height={32}
                            referrerPolicy="no-referrer"
                            style={{ borderRadius: "50%", objectFit: "cover" }}
                          />
                        ) : null}
                        <span>
                          <strong>{row.discord_name ?? "Discord user"}</strong>
                          <span style={{ display: "block", fontSize: 11, overflowWrap: "anywhere" }}>
                            {row.requested_by_auth_user_id}
                          </span>
                        </span>
                      </span>
                    </td>
                    <td>
                      <time>{formatRequestedAt(row.requested_at)}</time>
                    </td>
                    <td>
                      {canReview ? (
                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          <button
                            type="button"
                            className="fn-btn fn-btn-primary fn-btn-sm"
                            disabled={disabled}
                            onClick={() => void runAction(row.id, "approve")}
                          >
                            承認
                          </button>
                          <input
                            type="text"
                            aria-label={`却下理由 (${row.id})`}
                            placeholder="却下理由（任意）"
                            maxLength={200}
                            disabled={disabled}
                            value={reasons[row.id] ?? ""}
                            onChange={(e) =>
                              setReasons((prev) => ({ ...prev, [row.id]: e.target.value }))
                            }
                          />
                          <button
                            type="button"
                            className="fn-btn fn-btn-ghost fn-btn-sm"
                            disabled={disabled}
                            onClick={() => void runAction(row.id, "reject")}
                          >
                            却下
                          </button>
                        </div>
                      ) : (
                        <span className="fn-td-muted">操作不可</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </FnTable>
        )}
      </section>

      <section aria-label="最近の却下履歴">
        <h2>最近の却下履歴（{data.recentRejected.length}件）</h2>
        {data.recentRejected.length === 0 ? (
          <p className="fn-td-muted">却下履歴はありません。</p>
        ) : (
          <FnTable>
            <thead>
              <tr>
                <th>申請ID</th>
                <th>申請X ID</th>
                <th>申請者ID</th>
                <th>種別</th>
                <th>申請日時</th>
              </tr>
            </thead>
            <tbody>
              {data.recentRejected.map((row: AdminXLinkRejectedRow) => (
                <tr key={row.id}>
                  <td style={{ fontSize: 11, overflowWrap: "anywhere" }}>{row.id}</td>
                  <td>{row.requested_x_id ?? "—"}</td>
                  <td style={{ fontSize: 11, overflowWrap: "anywhere" }}>
                    {row.requested_by_auth_user_id}
                  </td>
                  <td>{row.request_type}</td>
                  <td>
                    <time>{formatRequestedAt(row.requested_at)}</time>
                  </td>
                </tr>
              ))}
            </tbody>
          </FnTable>
        )}
      </section>

      <section aria-label="関連する監査ログ">
        <h2>最近の関連監査ログ（{data.recentAudit.length}件）</h2>
        {data.recentAudit.length === 0 ? (
          <p className="fn-td-muted">関連する監査ログはありません。</p>
        ) : (
          <FnTable>
            <thead>
              <tr>
                <th>日時</th>
                <th>テーブル</th>
                <th>操作</th>
                <th>対象ID</th>
                <th>変更キー</th>
              </tr>
            </thead>
            <tbody>
              {data.recentAudit.map((row: AdminXLinkAuditRow) => (
                <tr key={row.id}>
                  <td>
                    <time>{formatRequestedAt(row.created_at)}</time>
                  </td>
                  <td>{row.table_name}</td>
                  <td>{row.operation}</td>
                  <td style={{ fontSize: 11, overflowWrap: "anywhere" }}>
                    {row.target_id ?? "—"}
                  </td>
                  <td>{row.changedKeys.join(", ") || "—"}</td>
                </tr>
              ))}
            </tbody>
          </FnTable>
        )}
      </section>
    </div>
  );
}

export function AdminXLinkRequests({
  fetchFn = DEFAULT_FETCH,
}: {
  fetchFn?: OpsFetch;
} = {}): React.ReactElement {
  const [generation, setGeneration] = React.useState(0);
  const [forbidden, setForbidden] = React.useState(false);

  const result: OpsDataState<AdminXLinkRequestsResponse> = useApiResult(
    (signal) => readAdminXLinkRequests(fetchFn, signal),
    JSON.stringify(["admin-x-link-requests", generation]),
  );

  if (forbidden || result.status === "notFound") {
    return <NotFoundView />;
  }
  if (result.status === "anonymous") {
    return <p role="alert">{AUTH_UNAVAILABLE}</p>;
  }
  if (result.status === "loading") {
    return <p aria-busy="true">読み込み中...</p>;
  }
  if (result.status !== "ok") {
    return <div role="alert">X ID連携申請を取得できませんでした。再読み込みしてください。</div>;
  }

  return (
    <AdminXLinkRequestsView
      data={result.data}
      onApprove={(id) => approveXIdLinkRequest(fetchFn, id)}
      onReject={(id, reason) => rejectXIdLinkRequest(fetchFn, id, reason)}
      onRefresh={() => setGeneration((g) => g + 1)}
      onForbidden={() => setForbidden(true)}
      onAnonymous={() => {
        if (typeof window !== "undefined") {
          window.location.assign("/entry?next=%2Fadmin%2Fx-link-requests");
        }
      }}
    />
  );
}
