// MIG-0715 U03: narrow CURRENT notification preview port. No send, network or browser-origin fallback.
declare const __FLAMENODE_PUBLIC_SITE_URL__: string | undefined;
declare const __FLAMENODE_RUNTIME_MODE__: string | undefined;
// Origin must be supplied by the host from the same trusted public configuration as CURRENT.
export type NotificationUrlEnv = {
  NEXT_PUBLIC_SITE_URL?: string;
  NODE_ENV?: string;
};

export type NotificationRuntimeMode = "production" | "development" | "test";

/** Build-only adapter. The URL is public configuration, never a request/browser origin. */
export function notificationUrlEnvFromBuild(input: {
  publicSiteUrl?: string;
  runtimeMode: string;
}): NotificationUrlEnv & { NODE_ENV: NotificationRuntimeMode } {
  if (!input || typeof input !== "object") {
    throw new Error("NOTIFICATION_RUNTIME_MODE_MISSING");
  }
  const runtimeMode = input.runtimeMode;
  const publicSiteUrl = input.publicSiteUrl;
  if (
    runtimeMode !== "production" &&
    runtimeMode !== "development" &&
    runtimeMode !== "test"
  ) {
    throw new Error("NOTIFICATION_RUNTIME_MODE_MISSING");
  }
  return {
    NEXT_PUBLIC_SITE_URL: publicSiteUrl,
    NODE_ENV: runtimeMode,
  };
}

/** Vite replaces these public build constants; Node tests fail closed without them. */
export function getVideoPermissionNotificationUrlEnv(): NotificationUrlEnv & {
  NODE_ENV: NotificationRuntimeMode;
} {
  const publicSiteUrl =
    typeof __FLAMENODE_PUBLIC_SITE_URL__ === "string"
      ? __FLAMENODE_PUBLIC_SITE_URL__
      : undefined;
  const runtimeMode =
    typeof __FLAMENODE_RUNTIME_MODE__ === "string"
      ? __FLAMENODE_RUNTIME_MODE__
      : "test";
  return notificationUrlEnvFromBuild({ publicSiteUrl, runtimeMode });
}

type DiscordBlock = {
  heading?: string;
  lines: Array<string | null | undefined | false>;
};

type VideoEditPermissionGrantedNotification = {
  content: string;
  video_id?: string;
  url: string;
};

function notificationSiteOrigin(
  env: NotificationUrlEnv,
): string {
  if (!env || typeof env !== "object") throw new Error("NEXT_PUBLIC_SITE_URL_MISSING");
  const rawSiteUrl = env.NEXT_PUBLIC_SITE_URL;
  const nodeEnv = env.NODE_ENV;
  const raw = typeof rawSiteUrl === "string" ? rawSiteUrl.trim() : "";
  if (!raw) throw new Error("NEXT_PUBLIC_SITE_URL_MISSING");

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("NEXT_PUBLIC_SITE_URL_INVALID_ORIGIN");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    throw new Error("NEXT_PUBLIC_SITE_URL_INVALID_ORIGIN");
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  const isForbiddenIpv4 =
    /^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  const isForbiddenIpv6 =
    host === "[::]" ||
    host === "[::1]" ||
    /^\[::(?:0|[0-9a-f]{1,4})\]$/i.test(host) ||
    /^\[(?:::|::ffff:|::ffff:0:|64:ff9b::)(?:7f[0-9a-f]{2}|0{1,4}):[0-9a-f]{1,4}\]$/i.test(host);
  if (
    nodeEnv === "production" &&
    (host === "localhost" ||
      host.endsWith(".localhost") ||
      isForbiddenIpv4 ||
      isForbiddenIpv6)
  ) {
    throw new Error("NEXT_PUBLIC_SITE_URL_LOCALHOST_FORBIDDEN");
  }
  // The staged Hono notification writer only permits HTTP with an
  // explicit local-preview flag. Production preview must not promise it.
  if (nodeEnv === "production" && url.protocol !== "https:") {
    throw new Error("NEXT_PUBLIC_SITE_URL_HTTPS_REQUIRED");
  }
  return url.origin;
}

function appUrl(
  path: string,
  env: NotificationUrlEnv,
): string {
  if (typeof path !== "string" || /^[a-z][a-z0-9+.-]*:/i.test(path) || /^[/\\]{2}/.test(path)) {
    throw new Error("NOTIFICATION_PATH_MUST_BE_RELATIVE");
  }
  const origin = notificationSiteOrigin(env);
  const target = new URL(path.startsWith("/") ? path : `/${path}`, `${origin}/`);
  if (target.origin !== origin) throw new Error("NOTIFICATION_PATH_INVALID");
  return target.href;
}

function omitEmptyLines(
  lines: Array<string | null | undefined | false>,
): string[] {
  return lines.filter(
    (line): line is string => typeof line === "string" && line.trim().length > 0,
  );
}

function buildNotificationBlocks(blocks: DiscordBlock[]): string {
  const sections: string[] = [];
  for (const block of blocks) {
    const lines = omitEmptyLines(block.lines);
    if (block.heading) {
      sections.push(block.heading);
    }
    if (lines.length > 0) {
      sections.push(lines.join("\n"));
    }
  }
  return sections.join("\n\n");
}

function escapeDiscordMention(text: string): string {
  return text
    .replace(/@/g, "@\u200b")
    .replace(/</g, "\\<")
    .replace(/>/g, "\\>");
}

/** CURRENT payload subset for collaborative edit permission DM; preview only. */
export function buildVideoEditPermissionGrantedNotification(args: {
  videoId: string;
  videoTitle: string;
}, env: NotificationUrlEnv): VideoEditPermissionGrantedNotification {
  // Match the canonical Hono writer's encoded single resource segment.
  // Empty/dot IDs cannot address an edit resource; they are also rejected
  // by the permission write adapter. Never normalize them to another path.
  const videoId = args.videoId;
  const videoTitle = args.videoTitle;
  if (typeof videoId !== "string" || !videoId || videoId === "." || videoId === "..") {
    throw new Error("NOTIFICATION_VIDEO_ID_INVALID");
  }
  let segment: string;
  try { segment = encodeURIComponent(videoId); }
  catch { throw new Error("NOTIFICATION_VIDEO_ID_INVALID"); }
  const editUrl = appUrl(`/dashboard/edit/${segment}`, env);
  const title = escapeDiscordMention(videoTitle);
  const content = buildNotificationBlocks([
    {
      heading: "【FlameNode】作品の編集権限が付与されました",
      lines: [
        `作品「${title}」を共同編集できるようになりました。`,
        "タイトル・紹介文・メンバー情報など、許可された範囲を編集できます。",
      ],
    },
    {
      heading: "■ 次に行うこと",
      lines: [
        "編集画面を開き、担当範囲の修正を行ってください。",
        `編集画面を開く\n${editUrl}`,
      ],
    },
  ]);
  return {
    content,
    ...(videoId ? { video_id: videoId } : {}),
    url: editUrl,
  };
}
