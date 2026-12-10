import { revalidatePath } from "next/cache";
import { and, eq } from "drizzle-orm";
import { videos, videoEvents } from "@/lib/db/schema";
import type { DB } from "@/lib/db/client";
import { buildVideoUpdatePayload, type VideoUpdatePayload } from "@flamenode/server-core/video/updatePayload";
import { buildReplaceVideoSoftwarePlan } from "@/lib/db/software";
import type { CanEditVideoPrivilegeMode } from "@/lib/auth/ownership";
import type { GeneralEditableFieldKey } from "@/lib/video/generalEditPermissions";
import { normalizeXId } from "#utils/xid";
import {
  buildSyncVideoEventsPlan,
  buildVideoDerivedRowsPlan,
  buildVideoMetadataClearPlan,
  MAX_ATOMIC_VIDEO_EVENTS,
} from "@/lib/video/syncVideoEvents";
import { buildReplaceVideoMembersPlan } from "@/lib/video/replaceVideoMembers";
import {
  buildReplaceStagePermissionAnswersPlan,
  readStagePermissionCustomAnswers,
} from "@/lib/video/stagePermissionAnswers";
import type { CustomAnswerDraft } from "@/lib/video/customQuestions";
import { buildReplaceGeneralCustomAnswersPlan } from "@/lib/video/customQuestionAnswers";
import type { VideoFormData } from "@/lib/video/videoFormSchema";
import type { AllowedVideoEditSections } from "@/lib/video/computeEditSections";
import type { ValidatedMemberSubmission } from "@/lib/video/submissionValidation";
import { computeStagePermissionAnswerDeleteEventIds } from "@/lib/video/eventSync";
import {
  computeStaticRebuildFlags,
  computeVideoRevalidatePaths,
} from "@/lib/video/computeRevalidateTargets";
import { expectedRowCondition } from "@/lib/audit/adapters";
import { runPostCommitBestEffort } from "@/lib/audit/postCommit";
import {
  appendVideoAtomicWritePlan,
  emptyVideoAtomicWritePlan,
  executeVideoAtomicWritePlan,
} from "@/lib/video/atomicWritePlan";
import {
  collectMemberAggregationAffectedXUserIds,
  extractPreviousPublicMemberXUserIdsFromMembersPlan,
} from "@/lib/video/memberAggregationFanOut";
import { buildStaticRebuildQueueBatch } from "@/lib/staticRebuild/enqueue";
import { buildVideoCardChangeFanOutTargets, memberSuggestionsTarget } from "@/lib/staticRebuild/hooks";
import type { EnqueueStaticRebuildInput } from "@/lib/staticRebuild/types";
import { sendYoutubeSyncPendingWakeBestEffort } from "@/lib/queues/youtubeSyncWake";
import type { QueueWakeKind } from "@/lib/queues/wakeBudget";

import {
  buildVideoAuditSnapshot,
  type VideoAuditSnapshot,
} from "@/lib/video/videoSavePlanCore";

export { buildVideoUpdatePayload };
export type { VideoUpdatePayload };

export interface VideoSavePlan {
  videoId: string;
  operatorUserId: string;
  privilegeMode: CanEditVideoPrivilegeMode;
  allowSubmitterChange: boolean;
  sections: AllowedVideoEditSections;
  payload: VideoUpdatePayload;
  youtubeId: string | null;
  youtubeChanged: boolean;
  nextCreatorX: string;
  usedSoftware: string | null;
  stagePermission: string | null;
  memberSubmission: ValidatedMemberSubmission | null;
  customAnswerDrafts: CustomAnswerDraft[];
  syncedEventIds: string[] | null;
  stagePermissionDeleteEventIds: string[] | undefined;
  auditBefore: VideoAuditSnapshot;
  auditAfter: VideoAuditSnapshot;
  revalidatePaths: string[];
  rebuildFlags: ReturnType<typeof computeStaticRebuildFlags>;
  primaryEventId: string | null;
  previousYoutubeVideoId: string | null;
  target: typeof videos.$inferSelect;
  ownerEditableFields?: ReadonlySet<GeneralEditableFieldKey>;
}

export function buildVideoUpdatePlan(args: {
  videoId: string;
  operatorUserId: string;
  privilegeMode: CanEditVideoPrivilegeMode;
  allowSubmitterChange: boolean;
  sections: AllowedVideoEditSections;
  target: typeof videos.$inferSelect;
  targetSoftwareLabel: string | null;
  parsed: VideoFormData;
  youtubeId: string | null;
  youtubeChanged: boolean;
  nextCreatorX: string;
  nextStagePermission: string | null;
  creatorYoutubeChannelUrl: string | null;
  memberSubmission: ValidatedMemberSubmission | null;
  customAnswerDrafts: VideoSavePlan["customAnswerDrafts"];
  syncedEventIds: string[] | null;
  stagePermissionDeleteEventIds: string[] | undefined;
  hasEventIdsField: boolean;
  now: number;
  ownerEditableFields?: ReadonlySet<GeneralEditableFieldKey>;
  allowInitialYoutubeAttach?: boolean;
}): VideoSavePlan {
  const payload = buildVideoUpdatePayload({
    target: args.target,
    parsed: args.parsed,
    youtubeId: args.youtubeId,
    nextCreatorX: args.nextCreatorX,
    allowSubmitterChange: args.allowSubmitterChange,
    sections: args.sections,
    privilegeMode: args.privilegeMode,
    now: args.now,
    creatorYoutubeChannelUrl: args.creatorYoutubeChannelUrl,
    ownerEditableFields: args.ownerEditableFields,
    allowInitialYoutubeAttach: args.allowInitialYoutubeAttach,
  });

  const auditBefore = buildVideoAuditSnapshot(args.target, undefined, args.targetSoftwareLabel);
  const ownerAllows = (key: GeneralEditableFieldKey, fallback: boolean) =>
    args.privilegeMode === "normal" && args.ownerEditableFields
      ? args.ownerEditableFields.has(key)
      : fallback;
  const auditAfter = buildVideoAuditSnapshot(args.target, {
    title: payload.title,
    youtube_video_id: payload.youtube_video_id,
    creator_x_user_id: payload.creator_x_user_id,
    display_name: payload.creator_display_name,
    icon_url: payload.creator_icon_url,
    music: payload.music,
    music_reference_url: payload.music_reference_url,
    credit: payload.credit,
    intro_comment: payload.intro_comment,
    highlights: payload.highlights,
    production_story: payload.production_story,
    used_software: ownerAllows("used_software", args.sections.descriptions)
      ? args.parsed.used_software ?? null
      : args.targetSoftwareLabel,
    closing_comment: payload.closing_comment,
    collaboration_type: payload.collaboration_type,
    part: payload.part,
  });

  return {
    videoId: args.videoId,
    operatorUserId: args.operatorUserId,
    privilegeMode: args.privilegeMode,
    allowSubmitterChange: args.allowSubmitterChange,
    sections: args.sections,
    payload,
    youtubeId: args.youtubeId,
    youtubeChanged: args.youtubeChanged,
    nextCreatorX: args.nextCreatorX,
    usedSoftware: args.parsed.used_software ?? null,
    stagePermission: args.nextStagePermission,
    memberSubmission: args.memberSubmission,
    customAnswerDrafts: args.customAnswerDrafts,
    syncedEventIds: args.syncedEventIds,
    stagePermissionDeleteEventIds: args.stagePermissionDeleteEventIds,
    auditBefore,
    auditAfter,
    revalidatePaths: computeVideoRevalidatePaths({
      videoId: args.videoId,
      previousYoutubeVideoId: args.target.youtube_video_id,
      nextYoutubeVideoId: args.sections.youtube ? args.youtubeId : args.target.youtube_video_id,
      primaryEventId: args.target.primary_event_id,
      youtubeChanged: args.youtubeChanged,
    }),
    rebuildFlags: computeStaticRebuildFlags({
      canEditIdentity: args.sections.identity,
      allowSubmitterChange: args.allowSubmitterChange,
      displayNameChanged:
        payload.creator_display_name !== args.target.creator_display_name,
      iconChanged:
        (payload.creator_icon_url || null) !== (args.target.creator_icon_url || null),
      titleChanged: payload.title !== args.target.title,
      youtubeChanged: args.youtubeChanged,
      partChanged: (payload.part ?? null) !== (args.target.part ?? null),
      canEditPrimaryEvent: args.sections.primary_event,
      hasEventIdsField: args.hasEventIdsField,
      // Member X ID set differences are derived after the member plan reads
      // the current public rows. Field-only member/chapter edits must not
      // pre-mark creator aggregation or global card fan-out here.
      memberAggregationChanged: false,
    }),
    primaryEventId: args.target.primary_event_id,
    previousYoutubeVideoId: args.target.youtube_video_id,
    target: { ...args.target },
    ownerEditableFields: args.ownerEditableFields,
  };
}

export function computeStagePermissionDeleteIds(args: {
  previousEventIds: string[];
  syncedEventIds: string[];
}): string[] {
  return computeStagePermissionAnswerDeleteEventIds({
    previousEventIds: args.previousEventIds,
    targetEventIds: args.syncedEventIds,
  });
}

export async function applyVideoUpdatePlan(
  db: DB,
  plan: VideoSavePlan,
): Promise<boolean> {
  const { payload, sections } = plan;
  const ownerAllows = (key: GeneralEditableFieldKey, sectionAllowed = true) =>
    plan.privilegeMode === "normal" && plan.ownerEditableFields
      ? plan.ownerEditableFields.has(key)
      : sectionAllowed;
  const isPublicVideo = plan.target.visibility_status === "public";
  const existingEventRows = await db
    .select({ event_id: videoEvents.event_id })
    .from(videoEvents)
    .where(eq(videoEvents.video_id, plan.videoId))
    .limit(MAX_ATOMIC_VIDEO_EVENTS + 1);
  if (existingEventRows.length > MAX_ATOMIC_VIDEO_EVENTS) {
    throw new Error("video_event_existing_atomic_limit_exceeded");
  }
  const existingEventIds = existingEventRows.map((row) => row.event_id);
  const targetEventIds = plan.syncedEventIds ?? existingEventIds;
  const atomic = emptyVideoAtomicWritePlan();

  const after = { ...plan.target, ...payload };
  atomic.statements.push(db.update(videos)
    .set(payload as Partial<typeof videos.$inferInsert>)
    .where(and(
      eq(videos.id, plan.videoId),
      expectedRowCondition({ expectedCurrent: plan.target }),
    )!));
  atomic.expectedChanges.push(1);
  atomic.audits.push({
    table_name: "videos",
    target_id: plan.videoId,
    operation: "UPDATE",
    before: { ...plan.target },
    after,
    actor_user_id: plan.operatorUserId,
    reason: `privilege:${plan.privilegeMode}`,
    context: "video-save:update",
    retention_class: "normal",
    strict: true,
  });

  if (sections.youtube && plan.youtubeChanged) {
    if (plan.youtubeId) {
      appendVideoAtomicWritePlan(atomic, await buildVideoDerivedRowsPlan(db, {
        videoId: plan.videoId,
        youtubeVideoId: plan.youtubeId,
        now: payload.updated_at,
        actorUserId: plan.operatorUserId,
      }));
    } else {
      appendVideoAtomicWritePlan(atomic, await buildVideoMetadataClearPlan(db, {
        videoId: plan.videoId,
        now: payload.updated_at,
        actorUserId: plan.operatorUserId,
      }));
    }
  }
  if (sections.descriptions && ownerAllows("used_software", sections.descriptions)) {
    appendVideoAtomicWritePlan(atomic, await buildReplaceVideoSoftwarePlan(db, {
      videoId: plan.videoId,
      raw: plan.usedSoftware,
      actorUserId: plan.operatorUserId,
    }));
  }
  let previousMemberXUserIds: string[] = [];
  let memberAggregationChanged = false;
  let memberProjectionChanged = false;
  if ((sections.members || sections.member_chapters) && plan.memberSubmission) {
    const membersPlan = await buildReplaceVideoMembersPlan(db, {
      videoId: plan.videoId,
      members: plan.memberSubmission.members,
      chaptersByIndex: plan.memberSubmission.chaptersByIndex,
      actorUserId: plan.operatorUserId,
    });
    const hasMemberAudit = membersPlan.audits.some(
      (audit) => audit.table_name === "video_members_set",
    );
    memberProjectionChanged = hasMemberAudit;
    if (hasMemberAudit) {
      previousMemberXUserIds =
        extractPreviousPublicMemberXUserIdsFromMembersPlan(membersPlan);
      const nextMemberXUserIds = plan.memberSubmission.members
        .map((member) => normalizeXId(member.x_user_id))
        .filter((id): id is string => Boolean(id));
      memberAggregationChanged =
        new Set(previousMemberXUserIds).size !== new Set(nextMemberXUserIds).size ||
        previousMemberXUserIds.some((id) => !nextMemberXUserIds.includes(id));
    }
    appendVideoAtomicWritePlan(atomic, membersPlan);
  }
  const creatorAggregationChanged = memberAggregationChanged;
  const randomPoolCardChanged = plan.rebuildFlags.eventProjectionChanged;
  if (plan.syncedEventIds) {
    appendVideoAtomicWritePlan(atomic, await buildSyncVideoEventsPlan(db, plan.videoId, {
      targetEventIds,
      actorUserId: plan.operatorUserId,
    }));
  }
  const shouldReplaceStagePermission =
    ownerAllows("stage_permission", sections.descriptions) ||
    (plan.stagePermissionDeleteEventIds?.length ?? 0) > 0;
  if (shouldReplaceStagePermission) {
    const stagePermission = ownerAllows("stage_permission", sections.descriptions)
      ? plan.stagePermission
      : await readStagePermissionCustomAnswers(db, {
          videoId: plan.videoId,
          eventIds: targetEventIds,
        });
    appendVideoAtomicWritePlan(atomic, await buildReplaceStagePermissionAnswersPlan(db, {
      videoId: plan.videoId,
      eventIds: targetEventIds,
      deleteEventIds: plan.stagePermissionDeleteEventIds,
      stagePermission,
      now: payload.updated_at,
      actorUserId: plan.operatorUserId,
    }));
  }
  // General answers are independent from descriptions. In particular, a
  // custom_answers-only owner permission must not be lost when no stage plan
  // is needed, while an unrelated descriptions edit must not replace them.
  if (ownerAllows("custom_answers", sections.descriptions)) {
    appendVideoAtomicWritePlan(atomic, await buildReplaceGeneralCustomAnswersPlan(db, {
      videoId: plan.videoId,
      eventIds: targetEventIds,
      drafts: plan.customAnswerDrafts,
      now: payload.updated_at,
      actorUserId: plan.operatorUserId,
    }));
  }
  const queueItems: EnqueueStaticRebuildInput[] = [{
    targetType: "video",
    targetId: plan.videoId,
    reason: "video_update",
    priority: "high",
    requestedByUserId: plan.operatorUserId,
  }];
  if (isPublicVideo && creatorAggregationChanged && plan.memberSubmission) {
    const affectedCreatorIds = collectMemberAggregationAffectedXUserIds({
      previousCreatorXUserId: plan.target.creator_x_user_id,
      nextCreatorXUserId: payload.creator_x_user_id,
      previousMemberXUserIds,
      nextMembers: plan.memberSubmission.members,
    });

    for (const creatorXUserId of affectedCreatorIds) {
      queueItems.push({
        targetType: "user",
        targetId: creatorXUserId,
        reason: "video_members_update",
        requestedByUserId: plan.operatorUserId,
      });
    }

    queueItems.push({
      targetType: "users_index",
      targetId: "global",
      reason: "video_members_update",
      requestedByUserId: plan.operatorUserId,
    });
    // メンバー構成の変化はoccurrence / nameAliasesに響く。
    queueItems.push(memberSuggestionsTarget("video_members_update"));
  }
  if (isPublicVideo && plan.rebuildFlags.identityChanged) {
    const affectedCreatorIds = new Set(
      [
        plan.target.creator_x_user_id,
        payload.creator_x_user_id,
      ].filter((id): id is string => Boolean(id)),
    );

    for (const creatorXUserId of affectedCreatorIds) {
      queueItems.push({
        targetType: "user",
        targetId: creatorXUserId,
        reason: "video_identity_update",
        requestedByUserId: plan.operatorUserId,
      });
    }

    if (affectedCreatorIds.size > 0) {
      queueItems.push({
        targetType: "users_index",
        targetId: "global",
        reason: "video_identity_update",
        requestedByUserId: plan.operatorUserId,
      });
    }

    queueItems.push({
      targetType: "search_index",
      targetId: "global",
      reason: "video_identity_update",
      requestedByUserId: plan.operatorUserId,
    });
  }
  if (isPublicVideo && (plan.rebuildFlags.eventProjectionChanged || memberProjectionChanged)) {
    for (const eventId of new Set([plan.primaryEventId, ...existingEventIds, ...targetEventIds])) {
      if (!eventId) continue;
      queueItems.push({
        targetType: "event_base",
        targetId: eventId,
        reason: "video_projection_update",
        requestedByUserId: plan.operatorUserId,
      });
      queueItems.push({
        targetType: "event_release",
        targetId: eventId,
        reason: "video_projection_update",
        requestedByUserId: plan.operatorUserId,
      });
      if (plan.rebuildFlags.eventMembershipChanged) {
        queueItems.push({
          targetType: "event_slots",
          targetId: eventId,
          reason: "video_update",
          requestedByUserId: plan.operatorUserId,
        });
      }
    }
  }
  if (isPublicVideo && randomPoolCardChanged) {
    queueItems.push({
      targetType: "random_video_pool",
      targetId: "global",
      reason: "video_card_changed",
      requestedByUserId: plan.operatorUserId,
      priority: "low",
    });
    queueItems.push(
      ...buildVideoCardChangeFanOutTargets({
        reason: "video_card_changed",
        requestedByUserId: plan.operatorUserId,
        priority: "low",
      }),
    );
  }
  const queue = await buildStaticRebuildQueueBatch(db, queueItems);
  atomic.statements.push(...queue.statements);
  atomic.expectedChanges.push(...queue.expectedChanges);
  const wakeSentKinds = new Set<QueueWakeKind>();
  await executeVideoAtomicWritePlan(db, atomic, {
    staticRebuildWakeSource: queue.statements.length > 0 ? "web" : undefined,
    wakeSentKinds,
  });

  await runPostCommitBestEffort(
    { flow: "video.update" },
    [
      ...(sections.youtube && plan.youtubeChanged && plan.youtubeId
        ? [
            {
              name: "youtube_sync_wake",
              run: async () => {
                await sendYoutubeSyncPendingWakeBestEffort("web", wakeSentKinds);
              },
            },
          ]
        : []),
      {
        name: "revalidate",
        run: async () => {
          for (const path of plan.revalidatePaths) revalidatePath(path);
        },
      },
    ],
  );
  return queue.statements.length > 0;
}
