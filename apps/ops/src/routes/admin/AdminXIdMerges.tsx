/** MIG-0732 U07: Read-only /admin/x-id-merges route backed by /api/admin-read/x-id-merges. */
import * as React from "react";
import { useSearchParams } from "react-router-dom";
import type {
  AdminXIdMergesResponse,
  AdminXMergeRequestRow,
  AdminXMergeRevertRow,
} from "@flamenode/contracts";
import type { OpsFetch } from "../../api/read.js";
import {
  normalizeMergesView,
  readAdminXIdMerges,
  type AdminXIdMergesViewMode,
} from "../../api/adminXIdMerges.js";
import { AdminUserManagementTabs } from "../../components/admin/AdminUserManagementTabs.js";
import { ConsolePageHeader } from "../../components/shared/ConsolePageHeader.js";
import { FnTable } from "../../components/shared/FnTable.js";
import { OpsLink } from "../../components/shared/OpsLink.js";
import { NotFoundView } from "../NotFoundView.js";
import { AUTH_UNAVAILABLE } from "../guard.js";
import { useApiResult, type OpsDataState } from "../useApiResult.js";

const DEFAULT_FETCH: OpsFetch = (path, init) => fetch(path, init);
const fullDate = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

function formatUnixSec(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  const date = new Date(value * 1000);
  return Number.isFinite(date.getTime()) ? fullDate.format(date) : "—";
}

function formatXLabel(id: string | null, name?: string | null): string {
  if (!id) return "—";
  const clean = id.replace(/^@/, "");
  return name ? `${name} (@${clean})` : `@${clean}`;
}

function impactHref(id: string): string {
  const params = new URLSearchParams({ view: "requests", impact: id });
  return "/admin/x-id-merges?" + params.toString();
}

export function AdminXIdMergesView({
  data,
}: {
  data: AdminXIdMergesResponse;
}): React.ReactElement {
  const selectedRow: AdminXMergeRequestRow | undefined = data.selectedImpactId
    ? data.requests.find((r) => r.id === data.selectedImpactId)
    : undefined;
  const previewTruncated = (selectedRow?.preview.length ?? 0) > 50;
  const visiblePreview = selectedRow ? selectedRow.preview.slice(0, 50) : [];

  return (
    <div className="admin-x-id-merges">
      <AdminUserManagementTabs active="merges" />
      <ConsolePageHeader
        title="X ID統合申請"
        description="X IDの統合申請・影響範囲プレビュー・ロールバック履歴を確認します（実行操作は次段ユニットで接続予定）。"
      />

      <nav className="fn-console-resource-tabs" aria-label="統合表示切替">
        <OpsLink
          href="/admin/x-id-merges?view=requests"
          className={`fn-btn fn-btn-sm ${data.view === "requests" ? "fn-btn-primary" : "fn-btn-ghost"}`}
          aria-current={data.view === "requests" ? "page" : undefined}
        >
          統合申請一覧
        </OpsLink>
        <OpsLink
          href="/admin/x-id-merges?view=reverts"
          className={`fn-btn fn-btn-sm ${data.view === "reverts" ? "fn-btn-primary" : "fn-btn-ghost"}`}
          aria-current={data.view === "reverts" ? "page" : undefined}
        >
          ロールバック履歴
        </OpsLink>
      </nav>

      {data.view === "requests" ? (
        <>
          <section aria-label="X ID統合申請一覧">
            <h2>統合申請（{data.requests.length}件）</h2>
            {data.requests.length === 0 ? (
              <p className="fn-td-muted">統合申請はありません。</p>
            ) : (
              <FnTable>
                <thead>
                  <tr>
                    <th>申請ID</th>
                    <th>統合元 → 統合先</th>
                    <th>状態</th>
                    <th>スナップショット</th>
                    <th>取消期限</th>
                    <th>更新日時</th>
                    <th>影響確認</th>
                  </tr>
                </thead>
                <tbody>
                  {data.requests.map((row) => {
                    const expired =
                      row.revert_deadline_at != null && row.revert_deadline_at < data.now;
                    const canPreview =
                      Boolean(row.source_x_user_id) &&
                      (row.status === "pending" || row.status === "approved");
                    return (
                      <tr key={row.id}>
                        <td style={{ fontSize: 11, overflowWrap: "anywhere" }}>{row.id}</td>
                        <td>
                          {formatXLabel(row.source_x_user_id, row.source_name)}
                          {" → "}
                          {formatXLabel(row.target_x_user_id, row.target_name)}
                        </td>
                        <td>
                          <span className="fn-badge fn-badge-soft">{row.status}</span>
                        </td>
                        <td>{row.has_restore_snapshot ? "あり" : "なし"}</td>
                        <td>
                          <time>{formatUnixSec(row.revert_deadline_at)}</time>
                          {expired ? (
                            <span className="fn-badge fn-badge-warn" style={{ marginLeft: 6 }}>
                              期限切れ
                            </span>
                          ) : null}
                        </td>
                        <td>
                          <time>{formatUnixSec(row.updated_at)}</time>
                        </td>
                        <td>
                          {canPreview ? (
                            <OpsLink href={impactHref(row.id)} className="fn-btn fn-btn-ghost fn-btn-sm">
                              {row.id === data.selectedImpactId ? "表示中" : "影響プレビュー"}
                            </OpsLink>
                          ) : (
                            <span className="fn-td-muted">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </FnTable>
            )}
          </section>

          {selectedRow && (selectedRow.impact.length > 0 || visiblePreview.length > 0) ? (
            <section aria-label="統合影響プレビュー">
              <h2>影響プレビュー: {selectedRow.id}</h2>
              {selectedRow.impact.length > 0 ? (
                <FnTable>
                  <thead>
                    <tr>
                      <th>対象テーブル/項目</th>
                      <th>件数</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedRow.impact.map((item) => (
                      <tr key={item.key}>
                        <td>{item.label}</td>
                        <td>{item.count}</td>
                      </tr>
                    ))}
                  </tbody>
                </FnTable>
              ) : null}
              {visiblePreview.length > 0 ? (
                <>
                  <h3>
                    影響を受ける作品（{visiblePreview.length}件
                    {previewTruncated ? "以上・先頭50件表示" : ""}）
                  </h3>
                  <FnTable>
                    <thead>
                      <tr>
                        <th>作品ID</th>
                        <th>タイトル</th>
                        <th>公開状態</th>
                        <th>投稿者変更</th>
                        <th>メンバー</th>
                        <th>チャプター</th>
                        <th>枠</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visiblePreview.map((v) => (
                        <tr key={v.id}>
                          <td style={{ fontSize: 11, overflowWrap: "anywhere" }}>{v.id}</td>
                          <td>{v.title}</td>
                          <td>{v.visibility_status}</td>
                          <td>{v.creator_change}</td>
                          <td>{v.member_rows}</td>
                          <td>{v.chapter_rows}</td>
                          <td>{v.slot_rows}</td>
                        </tr>
                      ))}
                    </tbody>
                  </FnTable>
                </>
              ) : null}
            </section>
          ) : null}
        </>
      ) : (
        <section aria-label="ロールバック履歴">
          <h2>ロールバック申請（{data.reverts.length}件）</h2>
          {data.reverts.length === 0 ? (
            <p className="fn-td-muted">ロールバック履歴はありません。</p>
          ) : (
            <FnTable>
              <thead>
                <tr>
                  <th>申請ID</th>
                  <th>状態</th>
                  <th>親申請ID</th>
                  <th>取消期限</th>
                  <th>スナップショット</th>
                </tr>
              </thead>
              <tbody>
                {data.reverts.map((row: AdminXMergeRevertRow) => {
                  const expired =
                    row.revert_deadline_at != null && row.revert_deadline_at < data.now;
                  return (
                    <tr key={row.id}>
                      <td style={{ fontSize: 11, overflowWrap: "anywhere" }}>{row.id}</td>
                      <td>
                        <span className="fn-badge fn-badge-soft">{row.status}</span>
                      </td>
                      <td style={{ fontSize: 11, overflowWrap: "anywhere" }}>
                        {row.parent_request_id ?? "—"}
                      </td>
                      <td>
                        <time>{formatUnixSec(row.revert_deadline_at)}</time>
                        {expired ? (
                          <span className="fn-badge fn-badge-warn" style={{ marginLeft: 6 }}>
                            期限切れ
                          </span>
                        ) : null}
                      </td>
                      <td>{row.has_restore_snapshot ? "あり" : "なし"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </FnTable>
          )}
        </section>
      )}
    </div>
  );
}

export function AdminXIdMerges({
  fetchFn = DEFAULT_FETCH,
}: {
  fetchFn?: OpsFetch;
} = {}): React.ReactElement {
  const [searchParams] = useSearchParams();
  const view: AdminXIdMergesViewMode = normalizeMergesView(searchParams.get("view"));
  const impactId = searchParams.get("impact") ?? "";

  const result: OpsDataState<AdminXIdMergesResponse> = useApiResult(
    (signal) => readAdminXIdMerges(fetchFn, { view, impactId }, signal),
    JSON.stringify(["admin-x-id-merges", view, impactId]),
  );

  if (result.status === "notFound") {
    return <NotFoundView />;
  }
  if (result.status === "anonymous") {
    return <p role="alert">{AUTH_UNAVAILABLE}</p>;
  }
  if (result.status === "loading") {
    return <p aria-busy="true">読み込み中...</p>;
  }
  if (result.status !== "ok") {
    return <div role="alert">X ID統合申請を取得できませんでした。再読み込みしてください。</div>;
  }

  return <AdminXIdMergesView data={result.data} />;
}
