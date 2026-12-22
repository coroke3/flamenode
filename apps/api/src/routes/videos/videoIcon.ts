import { normalizeIconUrl, type VideoFormData } from "@flamenode/domain/video";
import type { Context } from "hono";
import type { AppEnv } from "../../env.ts";
import { validateIconImageUpload } from "../xid/iconImage.ts";

const UNEXPECTED_ICON_ERROR_MESSAGE =
  "投稿処理中に一時的なエラーが発生しました。入力内容を確認して、もう一度お試しください。";
const MAX_VIDEO_ICON_BYTES = 2 * 1024 * 1024;
const MAX_ICON_CANDIDATES = 40;

/**
 * Hono-only video icon adapter shared by SA-086 create and SA-089 update.
 * Keep R2 binding access and upload compensation outside server-core.
 */
async function loadAllowedXMediaIcons(
  rawD1: D1Database,
  activeXId: string,
): Promise<{ candidates: string[]; queryCount: number }> {
  const row = await rawD1
    .prepare(
      `SELECT
         (SELECT icon_url FROM x_users WHERE id = ? LIMIT 1) AS x_icon,
         (SELECT json_group_array(q.icon_url) FROM (
           SELECT creator_icon_url AS icon_url FROM videos
           WHERE creator_x_user_id = ? AND creator_icon_url IS NOT NULL AND visibility_status = 'public'
           ORDER BY created_at DESC
           LIMIT ${MAX_ICON_CANDIDATES * 2}
         ) q) AS video_icons_json`,
    )
    .bind(activeXId, activeXId)
    .first<{ x_icon: string | null; video_icons_json: string | null }>();

  // This scalar SELECT always yields one row, and its JSON aggregate
  // always yields an array (including [] for zero matching videos).
  // Reject malformed receipts before admitting even the representative icon.
  if (!row || (row.x_icon !== null && typeof row.x_icon !== "string") ||
      typeof row.video_icons_json !== "string") {
    throw new Error("invalid video icon candidate receipt");
  }
  if (row.video_icons_json.length > MAX_ICON_CANDIDATES * 2 * 2052 + 16) {
    throw new Error("invalid video icon candidate receipt");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.video_icons_json);
  } catch {
    throw new Error("invalid video icon candidate receipt");
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_ICON_CANDIDATES * 2 ||
      parsed.some(item => typeof item !== "string")) {
    throw new Error("invalid video icon candidate receipt");
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (url: unknown) => {
    if (typeof url !== "string" || !url || seen.has(url) || candidates.length >= MAX_ICON_CANDIDATES) return;
    seen.add(url);
    candidates.push(url);
  };
  push(row.x_icon);
  for (const item of parsed) push(item);
  return { candidates, queryCount: 1 };
}

export async function resolveHonoVideoCreatorIcon(args: {
  c: Context<AppEnv>;
  formData: FormData;
  parsed: Pick<VideoFormData, "icon_mode" | "icon_url">;
  activeXId: string;
  videoId: string;
  existingIconUrl: string | null;
}): Promise<
  | {
      ok: true;
      iconUrl: string | null;
      uploadedKey: string | null;
      bucket: R2Bucket | null;
      queryCount: number;
    }
  | { ok: false; status: 400 | 503; message: string }
> {
  const mode = args.parsed.icon_mode ?? (args.existingIconUrl !== null ? "keep" : "existing");
  if (mode === "keep" || mode === "none") {
    return {
      ok: true,
      iconUrl: mode === "keep" ? args.existingIconUrl : null,
      uploadedKey: null,
      bucket: null,
      queryCount: 0,
    };
  }

  if (mode === "existing") {
    const iconUrl = normalizeIconUrl(args.parsed.icon_url);
    if (!iconUrl) {
      return { ok: false, status: 400, message: "アイコン URL が不正です。" };
    }
    if (iconUrl.startsWith("/api/media/")) {
      // CURRENT getXIconCandidates short-circuits an empty creator X ID.
      // Do not query or accept legacy empty-ID icon rows.
      if (!args.activeXId) {
        return { ok: false, status: 400, message: "選択できないアイコンです。" };
      }
      let rawD1: D1Database | undefined;
      try {
        rawD1 = args.c.env?.DB;
      } catch {
        return { ok: false, status: 503, message: UNEXPECTED_ICON_ERROR_MESSAGE };
      }
      if (!rawD1) {
        return { ok: false, status: 503, message: UNEXPECTED_ICON_ERROR_MESSAGE };
      }
      let allowed: { candidates: string[]; queryCount: number };
      try {
        allowed = await loadAllowedXMediaIcons(rawD1, args.activeXId);
      } catch {
        return { ok: false, status: 503, message: UNEXPECTED_ICON_ERROR_MESSAGE };
      }
      if (!allowed.candidates.includes(iconUrl)) {
        return { ok: false, status: 400, message: "選択できないアイコンです。" };
      }
      return {
        ok: true,
        iconUrl,
        uploadedKey: null,
        bucket: null,
        queryCount: allowed.queryCount,
      };
    }
    return { ok: true, iconUrl, uploadedKey: null, bucket: null, queryCount: 0 };
  }

  if (!args.activeXId || !args.videoId) {
    return { ok: false, status: 400, message: "選択できないアイコンです。" };
  }
  const file = args.formData.get("icon_file");
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, status: 400, message: "画像ファイルが必要です。" };
  }
  if (file.size > MAX_VIDEO_ICON_BYTES) {
    return { ok: false, status: 400, message: "変換後の画像サイズが2MBを超えています。" };
  }

  let bucket: R2Bucket | undefined;
  try {
    bucket = args.c.env?.BUCKET;
  } catch {
    return { ok: false, status: 503, message: "ストレージが利用できません。" };
  }
  if (!bucket) {
    return { ok: false, status: 503, message: "ストレージが利用できません。" };
  }

  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    return { ok: false, status: 400, message: "画像の読み込みに失敗しました。再度お試しください。" };
  }
  const validated = validateIconImageUpload({
    buffer,
    declaredType: file.type,
    maxBytes: MAX_VIDEO_ICON_BYTES,
  });
  if (!validated.ok) {
    return { ok: false, status: 400, message: validated.message };
  }

  const key = `video-icons/${args.activeXId}/${args.videoId}/${crypto.randomUUID()}.${validated.image.ext}`;
  try {
    const receipt = await bucket.put(key, buffer, {
      httpMetadata: { contentType: validated.image.contentType },
    });
    // An unconditional put must not return the precondition-failed null
    // result. Do not hand an unacknowledged object to the D1 save plan.
    if (receipt === null) throw new Error("video_icon_put_unacknowledged");
  } catch {
    // The provider may have stored the bytes before the put receipt was
    // lost. D1 has not started; compensate only this fresh UUID key.
    // Reuse fixed-code best-effort cleanup without touching prior icons.
    await rollbackUploadedVideoIcon(bucket, key);
    return { ok: false, status: 503, message: "ストレージが利用できません。" };
  }
  return {
    ok: true,
    iconUrl: `/api/media/${key}`,
    uploadedKey: key,
    bucket,
    queryCount: 0,
  };
}

export async function rollbackUploadedVideoIcon(
  bucket: R2Bucket | null,
  uploadedKey: string | null | undefined,
): Promise<void> {
  if (!bucket || !uploadedKey) return;
  try {
    await bucket.delete(uploadedKey);
  } catch {
    // Fixed-code diagnostic only; never leak storage internals or input data.
    try {
      console.error("video_icon_orphan_cleanup_failed");
    } catch {
      // A failed diagnostic sink must not replace the original mutation error.
      // The failed deletion still leaves an orphan for storage remediation.
    }
  }
}

