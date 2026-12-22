/**
 * sync-jobs: 外部API・集計ジョブ。
 * - 7分: 開催中・期限到達の YouTube メタデータ同期 + score（pending 即時は Queue）
 *        + GA4 trending 同期（YouTube と独立。失敗は相互に伝播しない）
 * - 52分: 設定済みイベントの YouTube 再生リスト差分同期
 *
 * YouTube pending / playlist manual wake は Queue consumer が処理し、
 * Cron lease は Queue 経路では使わない。D1 の pending/due 状態が常に正本。
 */
import {
  createCronWorker,
  type CronRunContext,
} from "../shared/createCronWorker.ts";
import {
  recalcScoreBatch,
  recalcScoreForVideoIds,
} from "../score-recalc/index.ts";
import { withCronLease } from "../shared/cronLease.ts";
import {
  D1_QUERY_SOFT_LIMIT,
  isD1BudgetExhausted,
  withD1Budget,
  type D1Budget,
} from "../shared/d1Budget.ts";
import {
  runJob,
  throwIfJobFailed,
} from "../shared/runJob.ts";
import { resolveQueueFeatureFlags } from "../shared/queueWake.ts";
import {
  ackAll,
  parseQueueWakeMessage,
  retryAll,
  sendWorkerQueueWakeBestEffort,
  type QueueConsumerResult,
  type WorkerQueueSendBinding,
} from "../shared/queueWake.ts";
import { syncBatch, countPendingSyncRows, type SyncBatchResult } from "../youtube-sync/index.ts";
import {
  syncEventPlaylists,
  type PlaylistSyncBatchResult,
} from "../youtube-playlist-sync/index.ts";
import {
  enqueueYoutubeRelatedProjectionRebuilds,
  YOUTUBE_RELATED_REBUILD_MAX_D1_STATEMENTS,
} from "../json-generator/youtubeRelatedSharedInputsEnqueue.ts";
import { syncGa4Trending } from "../ga-analytics/sync.ts";
import { enqueueScoreDependentRebuilds } from "./scoreRankingRebuildThrottle.ts";

export interface Env {
  DB: D1Database;
  R2: R2Bucket;
  KV: KVNamespace;
  YOUTUBE_API_KEY?: string;
  YOUTUBE_DAILY_QUOTA_LIMIT?: string;
  YOUTUBE_OAUTH_CLIENT_ID?: string;
  YOUTUBE_OAUTH_CLIENT_SECRET?: string;
  YOUTUBE_OAUTH_REFRESH_TOKEN?: string;
  BUILD_COMMIT_SHA?: string;
  YOUTUBE_SYNC_WAKE_QUEUE?: WorkerQueueSendBinding;
  STATIC_REBUILD_WAKE_QUEUE?: WorkerQueueSendBinding;
  NOTIFICATION_WAKE_QUEUE?: WorkerQueueSendBinding;
  QUEUE_DISPATCH_ENABLED?: string;
  QUEUE_CONTINUATION_ENABLED?: string;
  QUEUE_YOUTUBE_SYNC_ENABLED?: string;
  GA4_SYNC_ENABLED?: string;
  GA4_PROPERTY_ID?: string;
  GA4_SERVICE_ACCOUNT_EMAIL?: string;
  GA4_SERVICE_ACCOUNT_PRIVATE_KEY?: string;
}

const SYNC_JOBS_LEASE_SEC = 14 * 60;
const SYNC_JOBS_HEARTBEAT_SEC = 4 * 60;
const SYNC_JOBS_WALL_CLOCK_DEADLINE_MS = 13 * 60 * 1_000;
/** UTC 03:00台で blocked 復旧確認と blocklist 日次整合を1回走らせる。 */
const DAILY_YOUTUBE_RELATED_SLOT_UTC_HOUR = 3;
// Cron runs at :07 and :52 every hour. Restrict the daily reconciliation to
// the metadata slot so it cannot run three times during the 03:00 hour.
const DAILY_YOUTUBE_RELATED_SLOT_UTC_MINUTE = 7;
/**
 * blocked recheck(最大5 D1) + related enqueue(2) + targeted score(1)
 * + ranking enqueue worst-case(3)。related変化なし時はdaily reconcile(2)と入れ替わる。
 * 実装上は最大11程度だが、13を予約してsoft limit 40/hard limit 50にlease余白を残す。
 */
export const DAILY_BLOCKED_RECHECK_D1_RESERVE = 13;

function hasSoftD1Budget(budget: D1Budget, requiredStatements: number): boolean {
  return (
    Number.isInteger(requiredStatements) &&
    requiredStatements >= 0 &&
    !isD1BudgetExhausted(budget) &&
    budget.statements + requiredStatements <= D1_QUERY_SOFT_LIMIT
  );
}

/** Cronは7,52分。UTC分が52の時だけを再生リスト専用枠にする。 */
export function isPlaylistSyncSlot(now = new Date()): boolean {
  if (Number.isNaN(now.getTime())) {
    throw new Error("invalid playlist sync schedule");
  }
  return now.getUTCMinutes() === 52;
}

async function wakeStaticRebuildAfterScoreEnqueue(
  env: Env,
  enqueued: number,
  signal?: AbortSignal,
): Promise<void> {
  if (enqueued <= 0) return;
  signal?.throwIfAborted();
  await sendWorkerQueueWakeBestEffort({
    queue: env.STATIC_REBUILD_WAKE_QUEUE ?? null,
    kind: "static_rebuild_available",
    source: "sync",
    envFlags: env,
    kv: env.KV,
  });
}

export function isDailyYoutubeRelatedSlot(now = new Date()): boolean {
  if (Number.isNaN(now.getTime())) {
    throw new Error("invalid youtube related schedule");
  }
  return (
    now.getUTCHours() === DAILY_YOUTUBE_RELATED_SLOT_UTC_HOUR &&
    now.getUTCMinutes() === DAILY_YOUTUBE_RELATED_SLOT_UTC_MINUTE
  );
}

/**
 * playlist workerはquota枯渇時に対象eventをD1上でdeferredへ移す。
 * その状態をQueue/Cronの「失敗」にすると即時retryしてquotaとQueue readを浪費するため、
 * 実行境界ではfailedをskippedへ正規化する。OAuth/DB等の実障害はそのままfailedにする。
 */
export function normalizePlaylistQuotaStop(
  result: PlaylistSyncBatchResult,
): PlaylistSyncBatchResult {
  if (!result.quota_stopped || result.failed <= 0) return result;
  return {
    ...result,
    skipped: result.skipped + result.failed,
    failed: 0,
  };
}

/** metadata commit 後の score 更新と静的 rebuild 予約。失敗しても metadata は巻き戻さない。 */
export async function runYoutubeSyncPostCommit(
  env: Env,
  youtube: Pick<
    SyncBatchResult,
    "changed_video_ids" | "related_eligibility_changed_video_ids"
  >,
  options: {
    signal?: AbortSignal;
    useScoreBatchFallback?: boolean;
    commitSha?: string;
  } = {},
): Promise<void> {
  const { signal, useScoreBatchFallback = false, commitSha } = options;

  if (youtube.related_eligibility_changed_video_ids.length > 0) {
    await runJob(
      "sync-jobs",
      "youtube-related-rebuild-enqueue",
      async () => {
        signal?.throwIfAborted();
        const enqueued = await enqueueYoutubeRelatedProjectionRebuilds(
          env,
          "youtube_related_eligibility_changed",
          "high",
          signal,
          youtube.related_eligibility_changed_video_ids,
        );
        await wakeStaticRebuildAfterScoreEnqueue(env, enqueued, signal);
        return { processed: enqueued, skipped: 0, failed: 0 };
      },
      { rethrow: false, commitSha },
    );
  }

  const score = await runJob(
    "sync-jobs",
    "score-recalc",
    async () => {
      signal?.throwIfAborted();
      if (youtube.changed_video_ids.length > 0) {
        const result = await recalcScoreForVideoIds(
          env,
          youtube.changed_video_ids,
          signal,
        );
        signal?.throwIfAborted();
        return result;
      }
      if (useScoreBatchFallback) {
        const result = await recalcScoreBatch(env, signal);
        signal?.throwIfAborted();
        return result;
      }
      return {
        processed: 0,
        failed: 0,
        skipped: 1,
        external_api_calls: 0,
        d1_changes: 0,
        retry_count: 0,
        quota_stopped: false,
        quota_stop_reason: null,
      };
    },
    { rethrow: false, commitSha },
  );

  if ((score.processed ?? 0) <= 0) return;

  const rankingRebuild = await runJob(
    "sync-jobs",
    "ranking-rebuild-enqueue",
    () => enqueueScoreDependentRebuilds(env, signal),
    { rethrow: false, commitSha },
  );
  if ((rankingRebuild.processed ?? 0) > 0) {
    await wakeStaticRebuildAfterScoreEnqueue(
      env,
      rankingRebuild.processed ?? 0,
      signal,
    );
  }
}

/** pending recoveryはドアベルなので、D1 read失敗で成功済みjobを再試行しない。 */
async function maybeResendYoutubePendingWake(
  env: Env,
  source: "recovery" | "continuation" = "recovery",
): Promise<boolean> {
  const flags = resolveQueueFeatureFlags(env);
  if (!flags.dispatchEnabled || !flags.youtubeSyncEnabled) return false;
  if (source === "continuation" && !flags.continuationEnabled) return false;

  let pending = 0;
  try {
    pending = await countPendingSyncRows(env);
  } catch (error) {
    console.warn(
      JSON.stringify({
        service: "sync-jobs",
        job: "youtube-pending-recovery-check",
        result: "deferred_to_recovery",
        error_name: error instanceof Error ? error.name : undefined,
      }),
    );
    return false;
  }
  if (pending <= 0) return false;

  return sendWorkerQueueWakeBestEffort({
    queue: env.YOUTUBE_SYNC_WAKE_QUEUE ?? null,
    kind: "youtube_sync_pending",
    source,
    envFlags: env,
    requireYoutubeFlag: true,
    kv: env.KV,
  });
}

/**
 * 1 invocationで再生リストは最大1イベントだけ処理するため、処理後にまだdue行が
 * 残っていれば同じQueueへ continuation doorbellを1件だけ送る。
 * 状態正本はD1なので、判定/送信失敗時も52分Cronが回収できる。
 */
async function maybeContinueYoutubePlaylistSync(
  env: Env,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const flags = resolveQueueFeatureFlags(env);
  if (
    !flags.dispatchEnabled ||
    !flags.youtubeSyncEnabled ||
    !flags.continuationEnabled
  ) {
    return false;
  }

  let due = false;
  try {
    const now = Math.floor(Date.now() / 1_000);
    const row = await env.DB.prepare(
      `SELECT 1 AS due
         FROM event_youtube_playlist_sync
        WHERE enabled = 1
          AND playlist_id IS NOT NULL
          AND playlist_id <> ''
          AND sync_mode IN ('append_only', 'mirror')
          AND COALESCE(next_sync_at, 0) <= ?1
          AND (run_lease_token IS NULL OR run_lease_expires_at IS NULL OR run_lease_expires_at <= ?1)
        LIMIT 1`,
    )
      .bind(now)
      .first<{ due: number }>();
    signal?.throwIfAborted();
    due = row?.due === 1;
  } catch (error) {
    signal?.throwIfAborted();
    console.warn(
      JSON.stringify({
        service: "sync-jobs",
        job: "youtube-playlist-continuation-check",
        result: "deferred_to_recovery",
        error_name: error instanceof Error ? error.name : undefined,
      }),
    );
    return false;
  }
  if (!due) return false;

  return sendWorkerQueueWakeBestEffort({
    queue: env.YOUTUBE_SYNC_WAKE_QUEUE ?? null,
    kind: "youtube_playlist_sync",
    source: "continuation",
    envFlags: env,
    requireYoutubeFlag: true,
    kv: env.KV,
  });
}

export async function handleYoutubeSyncWakeQueue(
  batch: MessageBatch<unknown>,
  env: Env,
): Promise<QueueConsumerResult> {
  const metadataMessages: Message<unknown>[] = [];
  const playlistMessages: Message<unknown>[] = [];
  const invalidMessages: Message<unknown>[] = [];

  // 同じQueueをmetadataとplaylistで共有する。外部APIの重い2 jobを同一invocationで
  // 実行すると最大8+12 requestが重なるため、mixed batchではplaylistを優先し、
  // metadataはD1正本を確認して1件のcontinuation doorbellへcoalesceする。
  for (const message of batch.messages) {
    const wake = parseQueueWakeMessage(message.body);
    if (wake?.kind === "youtube_sync_pending") {
      metadataMessages.push(message);
    } else if (wake?.kind === "youtube_playlist_sync") {
      playlistMessages.push(message);
    } else {
      invalidMessages.push(message);
    }
  }
  ackAll(invalidMessages);

  const mixedYoutubeKinds =
    metadataMessages.length > 0 && playlistMessages.length > 0;
  let retryBatch = false;
  let continued = false;
  let processed = 0;
  let skipped = invalidMessages.length;
  let failed = 0;

  if (metadataMessages.length > 0 && !mixedYoutubeKinds) {
    try {
      let youtube: SyncBatchResult | null = null;
      const metadataJob = await runJob(
        "sync-jobs",
        "youtube-sync-metadata",
        async () => {
          youtube = await syncBatch(env, undefined, undefined, {
            mode: "pending_only",
          });
          return youtube;
        },
        { commitSha: env.BUILD_COMMIT_SHA },
      );
      if (!metadataJob.succeeded) {
        throw new Error("youtube_metadata_commit_failed");
      }
      if (!youtube) {
        throw new Error("youtube_sync_result_missing");
      }

      await runYoutubeSyncPostCommit(env, youtube, {
        commitSha: env.BUILD_COMMIT_SHA,
      });

      if (youtube.has_more_pending && !youtube.quota_stopped) {
        continued = await sendWorkerQueueWakeBestEffort({
          queue: env.YOUTUBE_SYNC_WAKE_QUEUE,
          kind: "youtube_sync_pending",
          source: "continuation",
          envFlags: env,
          requireYoutubeFlag: true,
          kv: env.KV,
        });
      }

      ackAll(metadataMessages);
      processed += metadataJob.processed;
      skipped += metadataJob.skipped;
      failed += metadataJob.failed;
    } catch {
      retryAll(metadataMessages);
      retryBatch = true;
      failed += metadataMessages.length;
    }
  }

  if (playlistMessages.length > 0) {
    let playlistReturned = false;
    let playlistCounters: PlaylistSyncBatchResult | null = null;
    try {
      const playlistJob = await runJob(
        "sync-jobs",
        "youtube-playlist-sync",
        async (jobContext) => {
          const result = normalizePlaylistQuotaStop(
            await syncEventPlaylists(env, undefined, fetch, {
              runId: jobContext.runId,
              trigger: "scheduled",
              dispatchSource: "queue",
            }),
          );
          playlistCounters = result;
          playlistReturned = true;
          return result;
        },
        { commitSha: env.BUILD_COMMIT_SHA },
      );
      // syncEventPlaylistsが結果を返した場合、event error/deferredはD1へ保存済みで
      // next_sync_atも更新済み。doorbellを即retryしてもno-opになるためACKする。
      // 関数自体がthrowした場合だけ、D1/Worker障害としてQueue retryする。
      if (!playlistJob.succeeded && !playlistReturned) {
        throw new Error("youtube_playlist_sync_failed");
      }
      if (playlistJob.succeeded && !playlistJob.quota_stopped) {
        const playlistContinued = await maybeContinueYoutubePlaylistSync(env);
        continued ||= playlistContinued;
      }
      if (playlistReturned && (playlistCounters?.notification_wake_count ?? 0) > 0) {
        await sendWorkerQueueWakeBestEffort({
          queue: env.NOTIFICATION_WAKE_QUEUE,
          kind: "notification_available",
          source: "sync",
          envFlags: env,
          kv: env.KV,
        });
      }
      ackAll(playlistMessages);
      processed += playlistJob.processed;
      skipped += playlistJob.skipped;
      failed += playlistJob.failed;
    } catch {
      retryAll(playlistMessages);
      retryBatch = true;
      failed += playlistMessages.length;
    }
  }

  if (mixedYoutubeKinds) {
    // metadata doorbell自体に業務データは無いのでACKして重複を捨てる。
    // D1 pendingが残っている場合だけ1件を再送し、送信失敗時は7分Cronが回収する。
    ackAll(metadataMessages);
    skipped += metadataMessages.length;
    const metadataContinued = await maybeResendYoutubePendingWake(
      env,
      "continuation",
    );
    continued ||= metadataContinued;
  }

  return {
    retryBatch,
    continued,
    processed,
    skipped,
    failed,
  };
}

export async function runSyncJobs(
  env: Env,
  execution: CronRunContext,
): Promise<void> {
  // Cloudflare D1 Freeの50 queries/invocationは個別jobではなくCron全体へ適用される。
  // lease heartbeat・GA4・YouTube・score・日次blocked再確認まで同じhard guardを共有する。
  const budgetEnv = withD1Budget(env);
  await runJob(
    "sync-jobs",
    "cron",
    async (cronContext) => {
      const leased = await withCronLease(
        budgetEnv,
        {
          jobName: "sync-jobs",
          leaseSeconds: SYNC_JOBS_LEASE_SEC,
          heartbeatSeconds: SYNC_JOBS_HEARTBEAT_SEC,
          signal: execution.signal,
        },
        async (signal) => {
          signal?.throwIfAborted();
          if (isPlaylistSyncSlot(new Date(execution.scheduledTime))) {
            // runJob/throwIfJobFailed normalize counters and drop
            // notification_wake_count, so keep it from the raw result.
            let notificationWakeCount = 0;
            const playlist = await runJob(
              "sync-jobs",
              "youtube-playlist-sync",
              async (jobContext) => {
                signal?.throwIfAborted();
                const result = normalizePlaylistQuotaStop(
                  await syncEventPlaylists(budgetEnv, signal, fetch, {
                    runId: jobContext.runId,
                    trigger: "scheduled",
                    dispatchSource: "cron",
                  }),
                );
                notificationWakeCount = result.notification_wake_count;
                signal?.throwIfAborted();
                return result;
              },
              { commitSha: budgetEnv.BUILD_COMMIT_SHA },
            );
            const playlistCounters = throwIfJobFailed(
              "sync-jobs",
              "cron",
              playlist,
            );
            if (!playlistCounters.quota_stopped) {
              await maybeContinueYoutubePlaylistSync(budgetEnv, signal);
            }
            if (notificationWakeCount > 0) {
              signal?.throwIfAborted();
              await sendWorkerQueueWakeBestEffort({
                queue: budgetEnv.NOTIFICATION_WAKE_QUEUE,
                kind: "notification_available",
                source: "sync",
                envFlags: budgetEnv,
                kv: budgetEnv.KV,
              });
            }
            return playlistCounters;
          }

          await runJob(
            "sync-jobs",
            "ga4-trending-sync",
            async () => {
              signal?.throwIfAborted();
              const result = await syncGa4Trending(budgetEnv, signal);
              signal?.throwIfAborted();
              return result;
            },
            { rethrow: false, commitSha: budgetEnv.BUILD_COMMIT_SHA },
          );

          const queueFlags = resolveQueueFeatureFlags(budgetEnv);
          const includePending = !queueFlags.youtubeSyncEnabled;
          let youtube: SyncBatchResult | null = null;
          const metadataJob = await runJob(
            "sync-jobs",
            "youtube-sync-metadata",
            async () => {
              signal?.throwIfAborted();
              youtube = await syncBatch(budgetEnv, undefined, signal, {
                mode: "scheduled_only",
                includePending,
              });
              signal?.throwIfAborted();
              return youtube;
            },
            { commitSha: budgetEnv.BUILD_COMMIT_SHA },
          );
          if (!metadataJob.succeeded) {
            return throwIfJobFailed(
              "sync-jobs",
              "youtube-sync-metadata",
              metadataJob,
            );
          }
          if (!youtube) {
            throw new Error("youtube_sync_result_missing");
          }
          signal?.throwIfAborted();
          await runYoutubeSyncPostCommit(budgetEnv, youtube, {
            signal,
            useScoreBatchFallback: true,
            commitSha: budgetEnv.BUILD_COMMIT_SHA,
          });

          const now = new Date(execution.scheduledTime);
          if (
            isDailyYoutubeRelatedSlot(now) &&
            !youtube.quota_stopped &&
            hasSoftD1Budget(
              budgetEnv.d1Budget,
              DAILY_BLOCKED_RECHECK_D1_RESERVE,
            )
          ) {
            let blockedYoutube: SyncBatchResult | null = null;
            const blockedRecheck = await runJob(
              "sync-jobs",
              "youtube-blocked-recheck",
              async () => {
                signal?.throwIfAborted();
                blockedYoutube = await syncBatch(budgetEnv, undefined, signal, {
                  mode: "blocked_recheck_only",
                });
                signal?.throwIfAborted();
                return blockedYoutube;
              },
              { rethrow: false, commitSha: budgetEnv.BUILD_COMMIT_SHA },
            );

            const relatedAlreadyEnqueued = Boolean(
              blockedRecheck.succeeded &&
              blockedYoutube &&
              blockedYoutube.related_eligibility_changed_video_ids.length > 0,
            );
            if (blockedRecheck.succeeded && blockedYoutube) {
              await runYoutubeSyncPostCommit(budgetEnv, blockedYoutube, {
                signal,
                commitSha: budgetEnv.BUILD_COMMIT_SHA,
              });
            }

            // related適格性が変わった場合はpost-commitが同じ7 targetをhighで予約済み。
            // 直後にdaily low enqueueを重ねるD1 writeを省く。変化なし/再確認失敗時だけ
            // 日次整合として全関連projectionを低優先度で再予約する。
            if (
              !relatedAlreadyEnqueued &&
              hasSoftD1Budget(
                budgetEnv.d1Budget,
                YOUTUBE_RELATED_REBUILD_MAX_D1_STATEMENTS,
              )
            ) {
              signal?.throwIfAborted();
              const reconciled = await enqueueYoutubeRelatedProjectionRebuilds(
                budgetEnv,
                "youtube_related_blocklist_daily_reconcile",
                "low",
                signal,
              );
              await wakeStaticRebuildAfterScoreEnqueue(budgetEnv, reconciled, signal);
            }
          }

          // pending再通知はRecovery上の補助処理であり、本体同期の成功より優先しない。
          // soft limitに達していたらCOUNTを打たず、次回Cronへ安全に繰り越す。
          if (
            queueFlags.youtubeSyncEnabled &&
            hasSoftD1Budget(budgetEnv.d1Budget, 1)
          ) {
            signal?.throwIfAborted();
            await maybeResendYoutubePendingWake(budgetEnv);
          }

          return throwIfJobFailed(
            "sync-jobs",
            "cron",
            metadataJob,
          );
        },
      );
      return leased.acquired
        ? (leased.value ?? { skipped: 1 })
        : { skipped: 1 };
    },
    { rethrow: true, commitSha: budgetEnv.BUILD_COMMIT_SHA },
  );
}

const cronWorker = createCronWorker<Env>({
  service: "flamenode-sync-jobs",
  run: runSyncJobs,
  wallClockDeadlineMs: SYNC_JOBS_WALL_CLOCK_DEADLINE_MS,
});

export default {
  scheduled: cronWorker.scheduled,
  fetch: cronWorker.fetch,
  async queue(
    batch: MessageBatch<unknown>,
    env: Env,
  ): Promise<void> {
    // pending consumerもmetadata/score/continuationを同一invocation budgetで計測する。
    await handleYoutubeSyncWakeQueue(batch, withD1Budget(env));
  },
};
