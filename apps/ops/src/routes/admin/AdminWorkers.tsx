/** MIG-0736 U02b: Worker monitoring display port, unmounted until Admin shell owner releases router. */
import * as React from "react";
import type { AdminWorkersResponse } from "@flamenode/contracts";
import type { OpsFetch } from "../../api/read.js";
import type { OpsDataState } from "../useApiResult.js";
import { DiagnosticRefreshNotice, useDiagnosticResult } from "./DiagnosticStatusResults.js";
import { getAdminWorkers, isInvalidDiagnosticReceipt, type DiagnosticReceipt } from "../../api/adminDiagnostics.js";
import { AdminSectionTabs } from "../../components/shared/AdminSectionTabs.js";
import { ConsolePageHeader } from "../../components/shared/ConsolePageHeader.js";
import { FnTable } from "../../components/shared/FnTable.js";
import { OpsLink as Link } from "../../components/shared/OpsLink.js";

type Snapshot = NonNullable<AdminWorkersResponse["snapshot"]>;
type MonitorLevel = Snapshot["jobs"][number]["level"];
type WorkerJobStatus = Snapshot["jobs"][number];
type QueueSnapshot = Snapshot["notifications"];
type PipelineSnapshot = Snapshot["pipelines"][number];
type QueueWakeFailures = Snapshot["queueWakeFailures"];

const fullDate = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit",
});
function formatUnix(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "-";
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? "-" : fullDate.format(date);
}
function formatRelative(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "";
  const diff = Date.now() / 1000 - value;
  if (diff < 60) return "今";
  if (diff < 3600) return `${Math.floor(diff / 60)}分前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}時間前`;
  if (diff < 2592000) return `${Math.floor(diff / 86400)}日前`;
  if (diff < 31536000) return `${Math.floor(diff / 2592000)}か月前`;
  return `${Math.floor(diff / 31536000)}年前`;
}
function formatCount(value: number): string {
  // Preserve CURRENT formatCount for malformed numeric aggregates.
  if (!Number.isFinite(value) || value < 0) return "0";
  if (value < 1000) return String(value);
  if (value < 10000) return `${(value / 1000).toFixed(1)}k`;
  if (value < 1000000) return `${Math.floor(value / 1000)}k`;
  if (value < 10000000) return `${(value / 1000000).toFixed(1)}M`;
  return `${Math.floor(value / 1000000)}M`;
}
// Same CURRENT static limits. Cloudflare Dashboard remains the authoritative usage source.
const PLATFORM_LIMITS = [
  { label: "Workers CPU", value: "10ms / invocation" },
  { label: "Worker subrequests", value: "50 / invocation" },
  { label: "D1 queries", value: "50 / invocation" },
  { label: "D1 rows read", value: "5,000,000 / day" },
  { label: "D1 rows written", value: "100,000 / day" },
  { label: "D1 database size", value: "500MB / database" },
  { label: "YouTube Data API", value: "10,000 units / day" },
] as const;

// Fixed identity/destination pairs in both CURRENT and Hono. The same
// registry defines the complete set of jobs and pipelines; a valid internal
// path for another row is not a valid detail destination for this row.
const MONITOR_JOB_DETAILS = new Map<string, string>([
  ["fast-jobs", "/admin/notifications"],
  ["content-jobs", "/admin/static-builds"],
  ["sync-jobs", "/admin/youtube-sync"],
  ["fast-jobs:slot-deadline-reminders", "/admin/notifications"],
  ["content-jobs:cleanup", "/admin/static-builds"],
]);
const MONITOR_PIPELINE_DETAILS = new Map<PipelineSnapshot["id"], string>([
  ["notifications", "/admin/notifications"],
  ["static", "/admin/static-builds"],
  ["youtube", "/admin/youtube-sync"],
  ["scores", "/admin/static-builds"],
]);

// CURRENT/Hono derives one fixed explanatory message from the same aggregate
// level. A schema-shaped response must not pair a critical/warn badge with
// reassuring or unrelated free text.
const MONITOR_OVERALL_MESSAGES = {
  critical: "停止・失敗・処理能力超過の可能性があります。該当項目を確認してください。",
  warn: "即時停止ではありませんが、遅延または未確認の項目があります。",
  ok: "内部記録上、バックグラウンド処理は想定範囲内です。",
} as const;

function MonitorDetailLink({ href, expectedHref, label }: {
  href: string; expectedHref: string | undefined; label: "詳細" | "管理";
}): React.ReactElement {
  return href === expectedHref
    ? <Link href={href} className="fn-btn fn-btn-ghost fn-btn-sm">{label}</Link>
    : <span className="fn-muted fn-text-sm">—</span>;
}

function badgeClass(level: MonitorLevel): string {
  if (level === "critical") return "fn-badge-danger";
  if (level === "warn" || level === "running") return "fn-badge-warning";
  if (level === "ok") return "fn-badge-accent";
  return "fn-badge-soft";
}
function levelLabel(level: MonitorLevel): string {
  if (level === "critical") return "要対応";
  if (level === "warn") return "注意";
  if (level === "running") return "実行中";
  if (level === "ok") return "正常";
  return "未確認";
}
function durationLabel(minutes: number): string {
  if (minutes <= 0) return "待ちなし";
  if (minutes < 60) return `約${minutes}分`;
  if (minutes < 24 * 60) return `約${Math.ceil(minutes / 60)}時間`;
  return `約${Math.ceil(minutes / (24 * 60))}日`;
}
function statusStyle(level: Exclude<MonitorLevel, "running">): React.CSSProperties {
  if (level === "critical") return { background: "var(--accent-danger-soft, #fee2e2)", borderColor: "var(--accent-danger, #dc2626)", color: "var(--accent-danger, #991b1b)" };
  if (level === "warn" || level === "unknown") return { background: "var(--accent-warning-soft, #fef3c7)", borderColor: "var(--accent-warning, #d97706)", color: "var(--accent-warning, #92400e)" };
  return { background: "var(--accent-success-soft, #dcfce7)", borderColor: "var(--accent-success, #16a34a)", color: "var(--accent-success, #166534)" };
}

// CURRENT and the Hono producer group global, non-deleted artifacts by these
// five target types. A missing type is valid (no generation history); a
// duplicate or unknown type is not an attributable history receipt.
const MONITOR_ARTIFACT_TYPES = new Set([
  "top", "list_recent", "list_popular", "events_index", "search_index",
]);
const MONITOR_QUEUE_WAKE_KINDS = new Set([
  "notification_available", "static_rebuild_available", "youtube_sync_pending", "youtube_playlist_sync",
]);

/** The pinned CURRENT and Hono producer derive these four rows from the
 * same snapshot's counters. A coherent aggregate level alone cannot prove
 * that a failed or stalled pipeline was classified correctly. */
function hasConsistentPipelineMetrics(snapshot: Snapshot): boolean {
  const { notifications, staticRebuilds, youtube, scores, pipelines } = snapshot;
  const isCount = (value: number) => Number.isSafeInteger(value) && value >= 0;
  const queues = [notifications, staticRebuilds];
  if (!queues.every(q => [q.pending, q.processing, q.failed, q.stuck, q.deadLetter].every(isCount)) ||
      ![youtube.eligible, youtube.pending, youtube.stale, youtube.failed,
        scores.eligible, scores.stale].every(isCount)) return false;
  const drain = (backlog: number, batch: number, cadence: number) => Math.ceil(backlog / batch) * cadence;
  const level = (backlog: number, minutes: number, warn: number, critical: number, failures = false) =>
    failures || minutes > critical ? "critical" : backlog > 0 && minutes > warn ? "warn" : "ok";
  const n = drain(notifications.pending, 6, 1);
  const s = drain(staticRebuilds.pending, 1, 1);
  const y = drain(youtube.stale, 50, 60);
  const c = drain(scores.stale, 150, 60);
  const failed = (q: QueueSnapshot) => q.failed > 0 || q.stuck > 0 || q.deadLetter > 0;
  const expected = {
    notifications: { backlog: notifications.pending, capacityPerDay: 8000, estimatedDrainMinutes: n,
      level: level(notifications.pending, n, 30, 120, failed(notifications)) },
    static: { backlog: staticRebuilds.pending, capacityPerDay: 1500, estimatedDrainMinutes: s,
      level: level(staticRebuilds.pending, s, 360, 1440, failed(staticRebuilds)) },
    youtube: { backlog: youtube.stale, capacityPerDay: 2400, estimatedDrainMinutes: y,
      level: youtube.failed >= Math.max(10, Math.ceil(youtube.eligible * 0.1)) ? "critical"
        : youtube.failed > 0 || youtube.pending > 0 || y > 720 ? "warn" : "ok" },
    scores: { backlog: scores.stale, capacityPerDay: 3600, estimatedDrainMinutes: c,
      level: level(scores.stale, c, 360, 1440) },
  };
  return pipelines.every(pipeline => {
    const row = expected[pipeline.id];
    return row !== undefined && isCount(row.estimatedDrainMinutes) &&
      pipeline.backlog === row.backlog && pipeline.capacityPerDay === row.capacityPerDay &&
      pipeline.estimatedDrainMinutes === row.estimatedDrainMinutes && pipeline.level === row.level;
  });
}

// Pinned CURRENT/MIG-0626 Cron schedule and threshold metadata. Unlike
// pipeline aggregates, the receipt omits the lease token: a future expiry
// can permit running, but does not prove it. All non-running verdicts are
// derived from the same generatedAt and success/failure timestamps.
const MONITOR_JOB_TIMING = new Map<string, readonly [number, number, number]>([
  ["fast-jobs", [3600, 7800, 14400]],
  ["content-jobs", [3600, 7800, 14400]],
  ["sync-jobs", [3600, 7800, 14400]],
  ["fast-jobs:slot-deadline-reminders", [3600, 7200, 10800]],
  ["content-jobs:cleanup", [86400, 172800, 259200]],
]);

function hasConsistentJobTiming(job: WorkerJobStatus, now: number): boolean {
  const timing = MONITOR_JOB_TIMING.get(job.jobName);
  if (!timing || !Number.isFinite(now)) return false;
  const [cadence, warnAfter, criticalAfter] = timing;
  const success = job.lastSucceededAt;
  const failure = job.lastFailedAt;
  if (job.cadenceSeconds !== cadence ||
      [success, failure, job.leaseExpiresAt].some(value => value !== null && !Number.isFinite(value)) ||
      job.nextExpectedAt !== (success === null ? null : success + cadence)) return false;
  if (job.level === "running") {
    return job.leaseExpiresAt !== null && job.leaseExpiresAt > now &&
      job.message === "実行中です。";
  }
  // A future expiry without a token can still produce a non-running job.
  if (failure !== null && (success === null || failure > success)) {
    return job.level === "critical" && job.message === "直近の実行が失敗しています。";
  }
  if (success === null) {
    return job.level === "unknown" && job.message === "成功履歴がありません。初回Cronまたはデプロイ状態を確認してください。";
  }
  if (now - success > criticalAfter) {
    return job.level === "critical" && job.message === "想定間隔を大きく超えて成功していません。";
  }
  if (now - success > warnAfter) {
    return job.level === "warn" && job.message === "想定間隔を超えています。次回Cronを確認してください。";
  }
  return job.level === "ok" && job.message === "想定間隔内に成功しています。";
}

function hasCompleteMonitoringSnapshot(snapshot: Snapshot): boolean {
  const { jobs, pipelines, artifacts } = snapshot;
  if (artifacts.length > MONITOR_ARTIFACT_TYPES.size) return false;
  const wakeFailures = snapshot.queueWakeFailures;
  if (wakeFailures !== null) {
    const kinds = Object.keys(wakeFailures);
    if (kinds.length !== MONITOR_QUEUE_WAKE_KINDS.size ||
        kinds.some(kind => !MONITOR_QUEUE_WAKE_KINDS.has(kind))) return false;
  }
  const artifactTypes = new Set(artifacts.map(artifact => artifact.targetType));
  if (artifactTypes.size !== artifacts.length ||
      [...artifactTypes].some(type => !MONITOR_ARTIFACT_TYPES.has(type))) {
    return false;
  }
  if (jobs.length !== MONITOR_JOB_DETAILS.size || pipelines.length !== MONITOR_PIPELINE_DETAILS.size) {
    return false;
  }
  const jobNames = new Set(jobs.map(job => job.jobName));
  const pipelineIds = new Set(pipelines.map(pipeline => pipeline.id));
  if (![...MONITOR_JOB_DETAILS.keys()].every(name => jobNames.has(name)) ||
      ![...MONITOR_PIPELINE_DETAILS.keys()].every(id => pipelineIds.has(id))) {
    return false;
  }
  // The producers never emit running/unknown pipeline states. A running Cron
  // job is normal, while an unknown Cron job contributes to the warning state.
  if (!jobs.every(job => hasConsistentJobTiming(job, snapshot.generatedAt)) ||
      !hasConsistentPipelineMetrics(snapshot) ||
      pipelines.some(({ level }) => level !== "ok" && level !== "warn" && level !== "critical")) {
    return false;
  }
  const critical = jobs.some(job => job.level === "critical") ||
    pipelines.some(pipeline => pipeline.level === "critical");
  const warning = jobs.some(job => job.level === "warn" || job.level === "unknown") ||
    pipelines.some(pipeline => pipeline.level === "warn");
  const expectedLevel: keyof typeof MONITOR_OVERALL_MESSAGES = critical ? "critical" : warning ? "warn" : "ok";
  return snapshot.overallLevel === expectedLevel &&
    snapshot.overallMessage === MONITOR_OVERALL_MESSAGES[expectedLevel];
}

export function AdminWorkersView({ data, onRefresh, retained = false, refreshing = false, pending = data.status === "loading" || refreshing }: {
  data: OpsDataState<DiagnosticReceipt<AdminWorkersResponse>>;
  onRefresh: () => void;
  retained?: boolean;
  refreshing?: boolean;
  pending?: boolean;
}): React.ReactElement {
  const receipt = data.status === "ok" && !isInvalidDiagnosticReceipt(data.data) ? data.data : null;
  const receivedSnapshot = receipt?.error === null ? receipt.snapshot : null;
  const snapshot = receivedSnapshot && hasCompleteMonitoringSnapshot(receivedSnapshot) ? receivedSnapshot : null;
  return (
    <div>
      <ConsolePageHeader title="バックグラウンド処理監視"
        description="Cron Worker、通知、静的JSON、YouTube同期、スコア更新の遅延と失敗をD1の内部記録から確認します。" />
      <AdminSectionTabs hub="health" />
      <div style={{ marginTop: 12, display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="fn-btn fn-btn-primary fn-btn-sm" disabled={pending} onClick={() => { if (!pending) onRefresh(); }}>最新状態へ更新</button>
        <Link href="/admin/cost-guard" className="fn-btn fn-btn-ghost fn-btn-sm">operation_mode管理</Link>
        <Link href="/admin/health" className="fn-btn fn-btn-ghost fn-btn-sm">DBヘルスチェック</Link>
      </div>
      {data.status === "loading" ? <p role="status">読み込み中…</p>
        : receipt?.error === null && receivedSnapshot === null
          ? <p role="status">監視スナップショットがありません。</p>
        : !receipt || receipt.error !== null || snapshot === null
          ? <div role="alert" style={{ marginTop: 18, padding: "12px 16px", border: "1px solid var(--accent-danger, #dc2626)", borderRadius: "var(--radius-md)", color: "var(--accent-danger, #991b1b)" }}>
              {data.status === "anonymous" ? "ログインが必要です。"
                : data.status === "forbidden" || data.status === "notFound" ? "閲覧権限がありません。"
                : data.status === "unsupported" ? "監視機能は現在利用できません。"
                : "監視情報の取得に失敗しました。"}
            </div>
          : null}
      {receipt?.error === null && (snapshot || receivedSnapshot === null) && (retained || refreshing)
        ? <DiagnosticRefreshNotice refreshing={refreshing} /> : null}
      {snapshot ? <MonitoringContent snapshot={snapshot} /> : null}
    </div>
  );
}

export function AdminWorkers({ fetchFn = fetch }: { fetchFn?: OpsFetch }): React.ReactElement {
  const [refreshKey, setRefreshKey] = React.useState(0);
  const { data, retained, refreshing, pending } = useDiagnosticResult((signal) => getAdminWorkers(fetchFn, signal), "admin-workers", fetchFn, refreshKey);
  return <AdminWorkersView data={data} retained={retained} refreshing={refreshing} pending={pending} onRefresh={() => { if (!pending) setRefreshKey((key) => key + 1); }} />;
}

function queueWakeKindLabel(kind: string): string {
  if (kind === "notification_available") return "通知";
  if (kind === "static_rebuild_available") return "静的JSON";
  if (kind === "youtube_sync_pending") return "YouTube同期";
  if (kind === "youtube_playlist_sync") return "YouTube再生リスト同期";
  return kind;
}

function activeQueueWakeFailures(
  failures: QueueWakeFailures | null,
): { kind: string; at: number; reason: string }[] {
  if (!failures) return [];
  return Object.entries(failures)
    .filter((entry): entry is [string, { at: number; reason: string }] => entry[1] != null)
    .map(([kind, record]) => ({ kind, ...record }));
}

function MonitoringContent({ snapshot }: { snapshot: Snapshot }): React.ReactElement {
  const criticalJobs = snapshot.jobs.filter((job) => job.level === "critical").length;
  const problemPipelines = snapshot.pipelines.filter((pipeline) => pipeline.level !== "ok").length;
  const totalFailures =
    snapshot.notifications.failed
    + snapshot.notifications.deadLetter
    + snapshot.staticRebuilds.failed
    + snapshot.staticRebuilds.deadLetter
    + snapshot.youtube.failed;
  const queueWakeFailures = activeQueueWakeFailures(snapshot.queueWakeFailures);

  return (
    <>
      <section role="status" className="fn-card" style={{ marginTop: 18, padding: "14px 16px", borderWidth: 1, borderStyle: "solid", ...statusStyle(snapshot.overallLevel) }}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div>
            <strong>{levelLabel(snapshot.overallLevel)}</strong>
            <p style={{ margin: "4px 0 0", fontSize: 13 }}>{snapshot.overallMessage}</p>
          </div>
          <div style={{ fontSize: 12 }}>取得: {formatUnix(snapshot.generatedAt)}</div>
        </div>
      </section>

      <section style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10, marginTop: 16 }}>
        <StatCard label="operation_mode" value={snapshot.operationMode} />
        <StatCard label="停止・失敗Worker" value={formatCount(criticalJobs)} />
        <StatCard label="注意パイプライン" value={formatCount(problemPipelines)} />
        <StatCard label="失敗データ" value={formatCount(totalFailures)} />
      </section>

      {queueWakeFailures.length > 0 ? (
        <div
          role="alert"
          style={{
            marginTop: 16,
            padding: "12px 16px",
            border: "1px solid var(--accent-danger, #dc2626)",
            borderRadius: "var(--radius-md)",
            color: "var(--accent-danger, #991b1b)",
          }}
        >
          <strong>Queue wake 最終失敗</strong>
          <ul style={{ margin: "8px 0 0", paddingLeft: 18, fontSize: 13 }}>
            {queueWakeFailures.map((failure) => (
              <li key={failure.kind}>
                {queueWakeKindLabel(failure.kind)}: {failure.reason}（{formatUnix(failure.at)}）
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <section style={{ marginTop: 24 }}>
        <h2 style={{ fontSize: 16, fontWeight: 800, marginBottom: 10 }}>Cron実行状態</h2>
        <div style={{ overflowX: "auto" }}>
          <FnTable style={{ minWidth: 940 }}>
            <thead><tr><th>ジョブ</th><th>状態</th><th>最終開始</th><th>最終成功</th><th>最終失敗</th><th>次回目安</th><th>エラー</th><th></th></tr></thead>
            <tbody>{snapshot.jobs.map((job) => <WorkerRow key={job.jobName} job={job} />)}</tbody>
          </FnTable>
        </div>
      </section>

      <section style={{ marginTop: 24 }}>
        <h2 style={{ fontSize: 16, fontWeight: 800, marginBottom: 10 }}>キュー状態</h2>
        <div style={{ overflowX: "auto" }}>
          <FnTable style={{ minWidth: 980 }}>
            <thead>
              <tr>
                <th>処理</th>
                <th>pending</th>
                <th>最古pending</th>
                <th>failed</th>
                <th>dead_letter</th>
                <th>stuck</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              <QueueMetricsRow
                label="通知配信"
                queue={snapshot.notifications}
                detailHref="/admin/notifications"
              />
              <QueueMetricsRow
                label="静的JSON再生成"
                queue={snapshot.staticRebuilds}
                detailHref="/admin/static-builds"
              />
              <tr>
                <td style={{ fontWeight: 700 }}>YouTubeメタデータ同期</td>
                <td>{formatCount(snapshot.youtube.pending)}</td>
                <TimeCell value={snapshot.youtube.oldestPendingAt} />
                <td>{formatCount(snapshot.youtube.failed)}</td>
                <td>—</td>
                <td>—</td>
                <td>
                  <Link href="/admin/youtube-sync" className="fn-btn fn-btn-ghost fn-btn-sm">
                    管理
                  </Link>
                </td>
              </tr>
            </tbody>
          </FnTable>
        </div>
      </section>

      <section style={{ marginTop: 24 }}>
        <h2 style={{ fontSize: 16, fontWeight: 800, marginBottom: 4 }}>処理能力と滞留</h2>
        <p className="fn-muted fn-text-sm" style={{ margin: "0 0 10px" }}>新規流入が止まった場合の理論解消時間です。外部API障害やCloudflare側の制限は含みません。</p>
        <div style={{ overflowX: "auto" }}>
          <FnTable style={{ minWidth: 820 }}>
            <thead><tr><th>処理</th><th>状態</th><th>滞留</th><th>最大処理/日</th><th>解消目安</th><th>補足</th><th></th></tr></thead>
            <tbody>{snapshot.pipelines.map((pipeline) => <PipelineRow key={pipeline.id} pipeline={pipeline} />)}</tbody>
          </FnTable>
        </div>
      </section>

      <section style={{ marginTop: 24 }}>
        <h2 style={{ fontSize: 16, fontWeight: 800, marginBottom: 10 }}>グローバル静的JSONの最終生成</h2>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 10 }}>
          {snapshot.artifacts.length === 0 ? <div className="fn-card" style={{ padding: 14 }}>生成履歴がありません。</div> : snapshot.artifacts.map((artifact) => (
            <div key={artifact.targetType} className="fn-card" style={{ padding: 14 }}>
              <code>{artifact.targetType}</code>
              <div style={{ marginTop: 6, fontSize: 13 }}>{artifact.generatedAt == null ? "未生成" : formatRelative(artifact.generatedAt)}</div>
              <div className="fn-muted fn-text-sm">{formatUnix(artifact.generatedAt)}</div>
            </div>
          ))}
        </div>
      </section>

      <section className="fn-card" style={{ marginTop: 24, padding: 16 }}>
        <h2 style={{ fontSize: 16, fontWeight: 800, marginBottom: 6 }}>無料枠の外部監視</h2>
        <p className="fn-muted fn-text-sm" style={{ margin: "0 0 12px" }}>CPU時間、exceededCpu、アカウント全体のD1日次使用量はアプリDBだけでは取得できません。Cloudflare Dashboardを正本として確認してください。</p>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8 }}>
          {PLATFORM_LIMITS.map((limit) => (
            <div key={limit.label} style={{ border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-md)", padding: "10px 12px" }}>
              <div className="fn-muted fn-text-sm">{limit.label}</div><strong>{limit.value}</strong>
            </div>
          ))}
        </div>
        <div style={{ marginTop: 14, display: "flex", gap: 8, flexWrap: "wrap" }}>
          <a href="https://dash.cloudflare.com/" target="_blank" rel="noopener noreferrer" className="fn-btn fn-btn-ghost fn-btn-sm">Cloudflare Dashboard</a>
          <a href="https://console.cloud.google.com/apis/api/youtube.googleapis.com/quotas" target="_blank" rel="noopener noreferrer" className="fn-btn fn-btn-ghost fn-btn-sm">YouTube API Quotas</a>
        </div>
      </section>
    </>
  );
}

function WorkerRow({ job }: { job: WorkerJobStatus }): React.ReactElement {
  return (
    <tr>
      <td><div style={{ fontWeight: 700 }}>{job.label}</div><code className="fn-muted fn-text-sm">{job.jobName}</code><div className="fn-muted fn-text-sm">{job.message}</div></td>
      <td><span className={`fn-badge ${badgeClass(job.level)}`}>{levelLabel(job.level)}</span></td>
      <TimeCell value={job.lastStartedAt} /><TimeCell value={job.lastSucceededAt} /><TimeCell value={job.lastFailedAt} /><TimeCell value={job.nextExpectedAt} />
      <td style={{ maxWidth: 240, wordBreak: "break-word", fontSize: 12 }}>{job.lastErrorCode ?? "—"}</td>
      <td><MonitorDetailLink href={job.detailHref} expectedHref={MONITOR_JOB_DETAILS.get(job.jobName)} label="詳細" /></td>
    </tr>
  );
}

function QueueMetricsRow({
  label,
  queue,
  detailHref,
}: {
  label: string;
  queue: QueueSnapshot;
  detailHref: string;
}): React.ReactElement {
  return (
    <tr>
      <td style={{ fontWeight: 700 }}>{label}</td>
      <td>{formatCount(queue.pending)}</td>
      <td title={formatUnix(queue.oldestPendingAt)}>{queue.oldestPendingAt == null ? "—" : formatRelative(queue.oldestPendingAt)}</td>
      <td>{formatCount(queue.failed)}</td>
      <td>{formatCount(queue.deadLetter)}</td>
      <td>{formatCount(queue.stuck)}</td>
      <td><Link href={detailHref} className="fn-btn fn-btn-ghost fn-btn-sm">管理</Link></td>
    </tr>
  );
}

function PipelineRow({ pipeline }: { pipeline: PipelineSnapshot }): React.ReactElement {
  return (
    <tr>
      <td style={{ fontWeight: 700 }}>{pipeline.label}</td><td><span className={`fn-badge ${badgeClass(pipeline.level)}`}>{levelLabel(pipeline.level)}</span></td>
      <td>{formatCount(pipeline.backlog)}</td><td>{formatCount(pipeline.capacityPerDay)}</td><td>{durationLabel(pipeline.estimatedDrainMinutes)}</td>
      <td className="fn-muted fn-text-sm">{pipeline.note}</td><td><MonitorDetailLink href={pipeline.detailHref} expectedHref={MONITOR_PIPELINE_DETAILS.get(pipeline.id)} label="管理" /></td>
    </tr>
  );
}

function TimeCell({ value }: { value: number | null }): React.ReactElement {
  return <td title={formatUnix(value)} style={{ fontSize: 12 }}>{value == null ? "—" : formatRelative(value)}</td>;
}

function StatCard({ label, value }: { label: string; value: string }): React.ReactElement {
  return <div className="fn-card" style={{ padding: "12px 14px" }}><div className="fn-muted fn-text-sm">{label}</div><div style={{ fontSize: 22, fontWeight: 800, wordBreak: "break-word" }}>{value}</div></div>;
}
