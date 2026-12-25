// MIG-0732 U02a: render Hono-authorized X ID merge/revert read views, without any destructive write.
import * as React from "react";
import { useSearchParams } from "react-router-dom";
import type { AdminXIdMergesResponse, AdminXMergeRequestRow } from "@flamenode/contracts";
import { createXIdMergesApi, xMergeReadPath, xMergeQueryFromSearchParams, type XIdMergeMutationOutcome, type XMergeView } from "../../api/xidMerges.js";
import { useApiResult } from "../useApiResult.js";
import { NotFoundView } from "../NotFoundView.js";
import { ConsolePageHeader } from "../../components/shared/ConsolePageHeader.js";
import { FnTable } from "../../components/shared/FnTable.js";
import { OpsLink } from "../../components/shared/OpsLink.js";
import { XIdAdminTabs } from "../../components/xid/XIdAdminTabs.js";

// MIG-0644 is merged on main, but its S3/Workerd/provider and independent acceptance
// gates are still IN_PROGRESS. Keep destructive Ops controls inert until the task is DONE.
const X_ID_MERGE_WRITES_ENABLED = false;

type XIdMergeMutationNotice = { kind: "success" | "error"; message: string };
type XIdMergeMutations = {
  create: (source: string, target: string) => void;
  approve: (id: string) => void;
  reject: (id: string) => void;
  execute: (id: string, confirm: string) => void;
  approveRevert: (id: string, confirm: string) => void;
  rejectRevert: (id: string) => void;
};

// CURRENT formatUnix: minute precision, zero-padded date and explicit JST.
const mergeTimeFormatter = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit",
});

export function formatMergeTime(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "-";
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? "-" : mergeTimeFormatter.format(date);
}

export function mergeStatusTone(status: string, view: XMergeView): string {
  if (view === "reverts") {
    return status === "pending" ? "fn-badge-danger" :
      status === "done" ? "fn-badge-accent" : "fn-badge-soft";
  }
  return status === "done" ? "fn-badge-accent" :
    status === "approved" ? "fn-badge-warning" :
    status === "rejected" ? "fn-badge-soft" : "fn-badge-danger";
}

export function isMergeRevertExpired(deadline: number | null, now: number): boolean {
  // CURRENT treats an absent, zero, or non-finite deadline/clock as expired; equality is not expired.
  if (deadline == null || !Number.isFinite(deadline) || deadline === 0 || !Number.isFinite(now)) {
    return true;
  }
  return deadline < now;
}
// Do not silently normalize a persisted ID into a different destination.
function mergePath(id: string): string | undefined {
  if (!id || id !== id.trim() || id.length > 128) return undefined;
  try { return "/admin/x-id-merges?impact=" + encodeURIComponent(id); }
  catch { return undefined; }
}
function auditPath(id: string): string | undefined {
  if (!id || id !== id.trim()) return undefined;
  try { return "/admin/audit?table=x_identity_requests&record=" + encodeURIComponent(id); }
  catch { return undefined; }
}
function videoPath(id: string): string | undefined {
  // Dot segments and literal encoded slashes cannot reliably preserve router identity.
  if (!id || id === "." || id === ".." || /%2f/i.test(id) || /[\u0000-\u001f\u007f]/.test(id)) return undefined;
  try { return "/admin/videos/" + encodeURIComponent(id); }
  catch { return undefined; }
}
function MergeAuditLink({ id }: { id: string }): React.ReactElement {
  const href = auditPath(id);
  return href
    ? <OpsLink href={href} className="fn-btn fn-btn-ghost fn-btn-sm">監査</OpsLink>
    : <span className="fn-muted fn-text-sm">監査リンクを表示できません</span>;
}
export function AdminXIdMerges(): React.ReactElement {
  const [params] = useSearchParams();
  const { view, impact, ambiguousImpact } = xMergeQueryFromSearchParams(params);
  const [refreshKey, setRefreshKey] = React.useState(0);
  const [mutationPending, setMutationPending] = React.useState(false);
  const [mutationNotice, setMutationNotice] = React.useState<XIdMergeMutationNotice | null>(null);
  const mutationInFlight = React.useRef(false);
  const api = React.useMemo(
    () => createXIdMergesApi((input, init) => fetch(input, init), X_ID_MERGE_WRITES_ENABLED),
    [],
  );
  const read = React.useCallback((signal: AbortSignal) => ambiguousImpact
    ? Promise.resolve({ status: "unavailable" as const })
    : api.get(view, impact, signal), [api, view, impact, ambiguousImpact]);
  const readKey = ambiguousImpact ? "ambiguous-x-merge-impact" :
    xMergeReadPath(view, impact) ?? "invalid-x-merge-impact";
  // Mutation readback must retire the previous receipt, even if the new GET fails.
  // This page's explicit retry also starts a new receipt; other Ops readers keep
  // their existing same-key refresh policy.
  const result = useApiResult(read, JSON.stringify([readKey, refreshKey]));
  const runMutation = React.useCallback(async (
    operation: () => Promise<XIdMergeMutationOutcome>,
  ): Promise<void> => {
    if (!X_ID_MERGE_WRITES_ENABLED || mutationInFlight.current) return;
    mutationInFlight.current = true;
    setMutationPending(true);
    setMutationNotice(null);
    let refresh = false;
    try {
      const outcome = await operation();
      if (outcome.status === "anonymous") {
        window.location.assign("/entry");
        return;
      }
      if (outcome.status === "forbidden") {
        window.location.assign("/dashboard");
        return;
      }
      if (outcome.status === "ok") {
        setMutationNotice({ kind: "success", message: outcome.data.message ?? "更新しました。" });
        refresh = true;
      } else if (outcome.status === "rejected") {
        setMutationNotice({ kind: "error", message: outcome.message ?? "入力を確認してください。" });
      } else if (outcome.status === "stale") {
        setMutationNotice({ kind: "error", message: outcome.message ?? "申請状態が変わっています。最新状態を再取得します。" });
        refresh = true;
      } else {
        setMutationNotice({
          kind: "error",
          message: "操作結果を確定できません。最新状態を再取得します。" +
            (outcome.status === "unavailable" && outcome.message ? " " + outcome.message : ""),
        });
        refresh = true;
      }
    } catch {
      setMutationNotice({ kind: "error", message: "操作結果を確定できません。最新状態を再取得します。" });
      refresh = true;
    } finally {
      mutationInFlight.current = false;
      setMutationPending(false);
      if (refresh) setRefreshKey(value => value + 1);
    }
  }, []);
  const mutations = React.useMemo<XIdMergeMutations>(() => ({
    create: (source, target) => { void runMutation(() => api.createRequest(source, target)); },
    approve: id => { void runMutation(() => api.approveRequest(id)); },
    reject: id => { void runMutation(() => api.rejectRequest(id)); },
    execute: (id, confirm) => { void runMutation(() => api.executeRequest(id, confirm)); },
    approveRevert: (id, confirm) => { void runMutation(() => api.approveRevert(id, confirm)); },
    rejectRevert: id => { void runMutation(() => api.rejectRevert(id)); },
  }), [api, runMutation]);
  React.useEffect(() => {
    if (result.status === "anonymous") window.location.assign("/entry");
    if (result.status === "forbidden") window.location.assign("/dashboard");
  }, [result.status]);
  if (ambiguousImpact) return <div role="alert">
    <p>影響確認の条件が重複しています。条件を解除してから再選択してください。</p>
    <OpsLink href={view === "reverts" ? "/admin/x-id-merges?view=reverts" : "/admin/x-id-merges"}
      className="fn-btn" prefetch={false}>影響確認の条件を解除</OpsLink>
  </div>;
  if (result.status === "loading" || result.status === "anonymous" || result.status === "forbidden") {
    return <p role="status" aria-busy="true">{mutationPending ? "操作を処理中..." : "読み込み中..."}</p>;
  }
  if (result.status === "notFound") return <NotFoundView />;
  if (result.status !== "ok") return <div role="alert"><p>データを取得できませんでした。</p>
    {mutationNotice ? <p>{mutationNotice.message}</p> : null}
    <button type="button" className="fn-btn" onClick={() => setRefreshKey(value => value + 1)}>再読み込み</button>
  </div>;
  return <AdminXIdMergesContent
    data={result.data}
    mutations={mutations}
    mutationsEnabled={X_ID_MERGE_WRITES_ENABLED}
    mutationPending={mutationPending}
    mutationNotice={mutationNotice}
  />;
}

export function AdminXIdMergesContent({
  data,
  mutations,
  mutationsEnabled = false,
  mutationPending = false,
  mutationNotice = null,
}: {
  data: AdminXIdMergesResponse;
  mutations?: XIdMergeMutations;
  mutationsEnabled?: boolean;
  mutationPending?: boolean;
  mutationNotice?: XIdMergeMutationNotice | null;
}): React.ReactElement {
  const view = data.view;
  const selected = data.requests.find(row => row.id === data.selectedImpactId && !!row.source_x_user_id &&
    (row.status === "pending" || row.status === "approved")) ?? null;
  const writesDisabled = !mutationsEnabled || mutationPending;
  return <div>
    <ConsolePageHeader title="X ID統合管理"
      description="統合申請の影響確認、承認、実行と、期限内の差し戻しを扱います。復元JSONは画面へ表示しません。" />
    <XIdAdminTabs active="merges" />
    <nav aria-label="X ID統合管理ビュー" style={{ marginTop: 12, display: "flex", gap: 6, flexWrap: "wrap" }}>
      <OpsLink href="/admin/x-id-merges" className={"fn-btn fn-btn-sm " + (view === "requests" ? "fn-btn-primary" : "fn-btn-ghost")}>統合申請</OpsLink>
      <OpsLink href="/admin/x-id-merges?view=reverts" className={"fn-btn fn-btn-sm " + (view === "reverts" ? "fn-btn-primary" : "fn-btn-ghost")}>差し戻し申請</OpsLink>
    </nav>
    {mutationNotice ? <p role={mutationNotice.kind === "success" ? "status" : "alert"}
      style={{ marginTop: 12 }}>{mutationNotice.message}</p> : null}
    {mutations ? (
      <p role="status" className="fn-muted fn-text-sm" style={{ marginTop: 12 }}>
        {mutationsEnabled
          ? "操作は管理APIで権限・競合・監査・公開境界を再検証し、完了後に最新状態を再取得します。"
          : "管理APIはmainに実装済みです。MIG-0644のS3/Workerd/provider計測と独立受入れが完了するまで、統合・差し戻しの書き込み操作は停止しています。"}
      </p>
    ) : (
      <p role="status" className="fn-muted fn-text-sm" style={{ marginTop: 12 }}>
        この移行版は閲覧・影響確認のみです。書き込み操作は管理API移行と安全性確認の完了後に有効化します。
      </p>
    )}
    {view === "requests" ? <>
      {mutations ? <CreateMergeRequestForm onCreate={mutations.create} disabled={writesDisabled} /> : null}
      {selected ? <MergeImpactPreview row={selected} /> : null}
      <MergeRequestList data={data} mutations={mutations} disabled={writesDisabled} />
    </> : <MergeRevertList data={data} mutations={mutations} disabled={writesDisabled} />}
  </div>;
}

function MergeImpactPreview({ row }: { row: AdminXMergeRequestRow }): React.ReactElement {
  const countRows = row.impact.filter(item => item.count > 0);
  const visible = row.preview.slice(0, 50);
  const truncated = row.preview.length > visible.length;
  return <section className="fn-card" aria-label="統合前の確認" style={{ marginTop: 18 }}>
    <div className="fn-card-body">
      <h2 style={{ margin: 0, fontSize: 16 }}>統合前の確認: @{row.source_x_user_id ?? "?"} → @{row.target_x_user_id ?? "?"}</h2>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: 8, marginTop: 10 }}>
        <div style={{ padding: "9px 10px", border: "1px solid color-mix(in srgb, var(--accent-danger) 38%, var(--border-subtle))", borderRadius: "var(--radius-sm)", overflowWrap: "anywhere" }}>
          <strong style={{ display: "block", fontSize: 11, color: "var(--text-muted)" }}>統合元（実行後は無効化）</strong>
          <span style={{ display: "block", marginTop: 3 }}>@{row.source_x_user_id ?? "?"}</span>
          <span className="fn-muted" style={{ display: "block", marginTop: 2, fontSize: 11 }}>{row.source_name ?? "名称未設定"}</span>
        </div>
        <div style={{ padding: "9px 10px", border: "1px solid color-mix(in srgb, var(--accent-primary) 42%, var(--border-subtle))", borderRadius: "var(--radius-sm)", overflowWrap: "anywhere" }}>
          <strong style={{ display: "block", fontSize: 11, color: "var(--text-muted)" }}>統合先（実行後も利用）</strong>
          <span style={{ display: "block", marginTop: 3 }}>@{row.target_x_user_id ?? "?"}</span>
          <span className="fn-muted" style={{ display: "block", marginTop: 2, fontSize: 11 }}>{row.target_name ?? "名称未設定"}</span>
        </div>
      </div>
      <p className="fn-muted fn-text-sm">実行時に統合元の参照を統合先へ付け替え、統合元は通常の選択対象から外れる無効状態にします。作品レコードは削除せず、作品投稿者・合作メンバー・チャプター・予約枠・審査案件の参照を更新します。</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <span className="fn-badge fn-badge-danger">統合元: 無効化（alias・監査・差し戻し用に内部保持）</span>
        <span className="fn-badge fn-badge-accent">統合先: 継続利用</span>
        <span className="fn-badge fn-badge-neutral">作品一覧: {visible.length}{truncated ? "+" : ""}件</span>
      </div>
      <p className="fn-muted fn-text-sm">表示は現在のDBから取得した確認用です。実行時に再取得し、競合や不整合があれば全体を中止します。</p>
      {countRows.length > 0 ? (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", fontSize: 12 }} role="group" aria-label="統合対象の件数">
          {countRows.map(item => <span className="fn-badge fn-badge-neutral" key={item.key}>{item.label}: {item.count.toLocaleString()}件</span>)}
        </div>
      ) : null}
      {visible.length ? <FnTable style={{ minWidth: 680 }}>
        <thead><tr><th>対象作品（先頭50件）</th><th>統合元の対象</th><th>公開状態</th><th>実行後</th></tr></thead>
        <tbody>{visible.map(item => {
          const changes = [
            item.creator_change ? "投稿者" : "",
            item.member_rows > 0 ? "メンバー " + item.member_rows : "",
            item.chapter_rows > 0 ? "チャプター " + item.chapter_rows : "",
            item.slot_rows > 0 ? "予約枠 " + item.slot_rows : "",
            item.interaction_rows > 0 ? "リアクション " + item.interaction_rows : "",
            item.moderation_rows > 0 ? "審査案件 " + item.moderation_rows : "",
          ].filter(Boolean);
          const href = videoPath(item.id);
          return <tr key={item.id}>
            <td>
              {href ? <OpsLink href={href}>{item.title || item.id}</OpsLink> :
                <><span>{item.title || item.id}</span><div className="fn-muted fn-text-sm">作品リンクを表示できません</div></>}
              <div className="fn-muted" style={{ fontSize: 11 }}>{item.id}</div>
            </td>
            <td>{changes.length ? changes.join(" / ") : "関連参照"}</td>
            <td>{item.visibility_status}</td><td>各対象欄のX IDを統合先へ変更</td>
          </tr>;
        })}</tbody>
      </FnTable> : <p className="fn-muted fn-text-sm">作品への直接参照はありません。認証ユーザー、スタッフ、予約枠、aliasなどの影響は件数で確認できます。</p>}
      {truncated ? <p role="status">作品一覧は先頭50件まで表示しています。実行時は一覧外の対象も同じ原子処理で更新します。</p> : null}
    </div>
  </section>;
}

function CreateMergeRequestForm({ onCreate, disabled }: {
  onCreate: XIdMergeMutations["create"];
  disabled: boolean;
}): React.ReactElement {
  return <section className="fn-card" style={{ marginTop: 18 }} aria-label="統合申請の作成">
    <div className="fn-card-body">
      <h2 style={{ margin: 0, fontSize: 14 }}>管理者が統合申請を作成</h2>
      <form onSubmit={event => {
        event.preventDefault();
        if (disabled) return;
        const form = new FormData(event.currentTarget);
        onCreate(String(form.get("from_x_user_id") ?? ""), String(form.get("to_x_user_id") ?? ""));
      }} style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
        <input name="from_x_user_id" className="fn-input fn-input-sm" placeholder="統合元 X ID" required disabled={disabled} />
        <input name="to_x_user_id" className="fn-input fn-input-sm" placeholder="統合先 X ID" required disabled={disabled} />
        <button type="submit" className="fn-btn fn-btn-primary fn-btn-sm" disabled={disabled}>申請作成</button>
      </form>
    </div>
  </section>;
}

function MergeRequestList({ data, mutations, disabled }: {
  data: AdminXIdMergesResponse;
  mutations?: XIdMergeMutations;
  disabled: boolean;
}): React.ReactElement {
  return <section style={{ marginTop: 22 }} aria-label="統合申請一覧">
    <FnTable><thead><tr><th>状態</th><th>統合元 → 統合先</th><th>影響範囲</th><th>更新</th><th>監査・操作</th></tr></thead>
      <tbody>{data.requests.map(row => {
        const canPreview = !!row.source_x_user_id && (row.status === "pending" || row.status === "approved");
        const changedImpact = row.impact.filter(item => item.count > 0);
        const previewHref = canPreview && row.id !== data.selectedImpactId ? mergePath(row.id) : undefined;
        return <tr key={row.id}>
          <td><span className={"fn-badge " + mergeStatusTone(row.status, "requests")}>{row.status}</span></td>
          <td><div>@{row.source_x_user_id ?? "?"} → @{row.target_x_user_id ?? "?"}</div>
            <span className="fn-muted fn-text-sm">{row.source_name ?? "?"} → {row.target_name ?? "?"}</span></td>
          <td>{canPreview && row.id !== data.selectedImpactId ?
            (previewHref ? <OpsLink href={previewHref} className="fn-btn fn-btn-ghost fn-btn-sm">影響範囲を確認</OpsLink> :
              <span className="fn-muted fn-text-sm">影響範囲リンクを表示できません</span>) :
            row.impact.length ? <details>
              <summary>{row.impact.reduce((sum, item) => sum + item.count, 0).toLocaleString()} 行 / {changedImpact.length ? changedImpact.map(item => item.label + ": " + item.count).join(" / ") : "影響行はありません。"}</summary>
              <ul style={{ margin: "6px 0 0", paddingLeft: 16, fontSize: 12 }}>
                {row.impact.map(item => <li key={item.key}><code>{item.key}</code>: {item.count}</li>)}
              </ul>
            </details> :
            <span className="fn-muted fn-text-sm">{!row.source_x_user_id && (row.status === "pending" || row.status === "approved")
              ? "統合元が不明のため影響範囲を確認できません。" : "完了・却下済み、または未計算"}</span>}
            {row.status === "done" && row.revert_deadline_at ? <div className="fn-muted fn-text-sm">差し戻し期限: {formatMergeTime(row.revert_deadline_at)}</div> : null}
          </td>
          <td>{formatMergeTime(row.updated_at)}</td>
          <td><div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            {mutations && row.status === "pending" ? <>
              <button type="button" className="fn-btn fn-btn-primary fn-btn-sm" disabled={disabled}
                onClick={() => mutations.approve(row.id)}>承認</button>
              <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" disabled={disabled}
                onClick={() => mutations.reject(row.id)}>却下</button>
            </> : null}
            {mutations && row.status === "approved" ? (
              <form onSubmit={event => {
                event.preventDefault();
                if (disabled) return;
                const form = new FormData(event.currentTarget);
                mutations.execute(row.id, String(form.get("confirm") ?? ""));
              }} style={{ display: "flex", gap: 4 }}>
                <input name="confirm" className="fn-input fn-input-sm" placeholder="MERGE" required
                  style={{ width: 92 }} disabled={disabled} />
                <button type="submit" className="fn-btn fn-btn-danger fn-btn-sm" disabled={disabled}>実行</button>
              </form>
            ) : null}
            <MergeAuditLink id={row.id} />
          </div></td>
        </tr>;
      })}
      {!data.requests.length ? <tr><td colSpan={5}>統合申請はありません。</td></tr> : null}
      </tbody>
    </FnTable>
  </section>;
}

function MergeRevertList({ data, mutations, disabled }: {
  data: AdminXIdMergesResponse;
  mutations?: XIdMergeMutations;
  disabled: boolean;
}): React.ReactElement {
  return <section style={{ marginTop: 22 }} aria-label="差し戻し申請一覧">
    <FnTable><thead><tr><th>状態</th><th>親統合申請</th><th>期限</th><th>復元情報</th><th>監査・操作</th></tr></thead>
      <tbody>{data.reverts.map(row => {
        const expired = isMergeRevertExpired(row.revert_deadline_at, data.now);
        return <tr key={row.id}>
          <td><span className={"fn-badge " + mergeStatusTone(row.status, "reverts")}>{row.status}</span></td>
          <td className="fn-mono">{row.parent_request_id ?? "—"}</td>
          <td>{row.revert_deadline_at ? formatMergeTime(row.revert_deadline_at) : "—"}{expired ? "（期限切れ）" : ""}</td>
          <td>{row.has_restore_snapshot ? "復元情報あり" : "復元情報なし"}</td>
          <td><div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            {mutations && row.status === "pending" ? <>
              {!expired && row.has_restore_snapshot ? (
                <form onSubmit={event => {
                  event.preventDefault();
                  if (disabled) return;
                  const form = new FormData(event.currentTarget);
                  mutations.approveRevert(row.id, String(form.get("confirm") ?? ""));
                }} style={{ display: "flex", gap: 4 }}>
                  <input name="confirm" className="fn-input fn-input-sm" placeholder="REVERT" required
                    style={{ width: 92 }} disabled={disabled} />
                  <button type="submit" className="fn-btn fn-btn-danger fn-btn-sm" disabled={disabled}>差し戻す</button>
                </form>
              ) : null}
              <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" disabled={disabled}
                onClick={() => mutations.rejectRevert(row.id)}>却下</button>
            </> : null}
            <MergeAuditLink id={row.id} />
          </div></td>
        </tr>;
      })}
      {!data.reverts.length ? <tr><td colSpan={5}>差し戻し申請はありません。</td></tr> : null}
      </tbody>
    </FnTable>
  </section>;
}
