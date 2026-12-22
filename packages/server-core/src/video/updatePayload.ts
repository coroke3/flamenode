import {
  normalizeSocialLinksForStorage,
  type AllowedVideoEditSections,
  type CanEditVideoPrivilegeMode,
  type GeneralEditableFieldKey,
  type VideoFormData,
} from "@flamenode/domain/video";
import type { videos } from "@flamenode/db/schema";

export interface VideoUpdatePayload {
  title: string;
  youtube_video_id: string | null;
  creator_x_user_id: string | null;
  creator_display_name: string | null;
  creator_display_name_yomi: string | null;
  creator_icon_url: string | null;
  creator_youtube_channel_url: string | null;
  creator_profile_text: string | null;
  creator_other_social_links: string | null;
  music: string | null;
  music_reference_url: string | null;
  credit: string | null;
  intro_comment: string | null;
  highlights: string | null;
  production_story: string | null;
  closing_comment: string | null;
  collaboration_type: string;
  part: string | null;
  updated_at: number;
}

export function buildVideoUpdatePayload(args: {
  target: typeof videos.$inferSelect;
  parsed: VideoFormData;
  youtubeId: string | null;
  nextCreatorX: string;
  allowSubmitterChange: boolean;
  sections: AllowedVideoEditSections;
  privilegeMode: CanEditVideoPrivilegeMode;
  now: number;
  creatorYoutubeChannelUrl: string | null;
  ownerEditableFields?: ReadonlySet<GeneralEditableFieldKey>;
  allowInitialYoutubeAttach?: boolean;
}): VideoUpdatePayload {
  const {
    target,
    parsed,
    youtubeId,
    nextCreatorX,
    allowSubmitterChange,
    sections,
    privilegeMode,
    now,
    creatorYoutubeChannelUrl,
    ownerEditableFields,
    allowInitialYoutubeAttach = false,
  } = args;
  const ownerAllows = (key: GeneralEditableFieldKey, fallback: boolean) =>
    privilegeMode === "normal" && ownerEditableFields
      ? ownerEditableFields.has(key)
      : fallback;
  // The request-local edit section and field Set are stable within this
  // projection. Reuse the same display-name decision for both columns.
  const canEditDisplayName = ownerAllows("display_name", sections.identity);
  const displayNameChanged =
    canEditDisplayName && parsed.display_name !== target.creator_display_name;
  return {
    title: ownerAllows("title", sections.basics) ? parsed.title : target.title,
    youtube_video_id:
      allowInitialYoutubeAttach ||
      ownerAllows("youtube_url", sections.youtube) ||
      (privilegeMode !== "normal" && sections.youtube)
        ? youtubeId
        : target.youtube_video_id,
    creator_x_user_id: allowSubmitterChange ? nextCreatorX || null : target.creator_x_user_id,
    creator_display_name: canEditDisplayName
      ? parsed.display_name
      : target.creator_display_name,
    creator_display_name_yomi: displayNameChanged ? null : target.creator_display_name_yomi,
    creator_icon_url: ownerAllows("icon_url", sections.identity)
      ? parsed.icon_url || null
      : target.creator_icon_url,
    creator_youtube_channel_url:
      ownerAllows("youtube_channel_url", sections.identity)
      ? creatorYoutubeChannelUrl
      : target.creator_youtube_channel_url,
    creator_profile_text:
      ownerAllows("profile_text", sections.identity)
      ? parsed.profile_text ?? null
      : target.creator_profile_text,
    creator_other_social_links:
      ownerAllows("other_social_links", sections.identity)
      ? normalizeSocialLinksForStorage(parsed.other_social_links)
      : target.creator_other_social_links,
    music: ownerAllows("music", sections.credits) ? parsed.music ?? null : target.music,
    music_reference_url: ownerAllows("music_reference_url", sections.credits)
      ? parsed.music_reference_url ?? null
      : target.music_reference_url,
    credit: ownerAllows("credit", sections.credits) ? parsed.credit ?? null : target.credit,
    intro_comment: ownerAllows("intro_comment", sections.descriptions)
      ? parsed.intro_comment ?? null
      : target.intro_comment,
    highlights: ownerAllows("highlights", sections.descriptions)
      ? parsed.highlights ?? null
      : target.highlights,
    production_story: ownerAllows("production_story", sections.descriptions)
      ? parsed.production_story ?? null
      : target.production_story,
    closing_comment: ownerAllows("closing_comment", sections.descriptions)
      ? parsed.closing_comment ?? null
      : target.closing_comment,
    collaboration_type: ownerAllows("is_collab", sections.members)
      ? parsed.is_collab
        ? "collab"
        : "individual"
      : target.collaboration_type,
    part:
      target.scheduling_type === "slotted"
        ? target.part
        : ownerAllows("part", sections.basics)
          ? parsed.part?.trim() || null
          : target.part,
    updated_at: now,
  };
}
