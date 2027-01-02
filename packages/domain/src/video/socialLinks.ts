import { normalizeHttpUrl } from "./normalizeHttpUrl.ts";

export type SocialLink = {
  type: string;
  url: string;
};

export const SOCIAL_LINK_TYPE_OPTIONS = [
  "X",
  "Instagram",
  "TikTok",
  "Bluesky",
  "Niconico",
  "Portfolio",
  "Tumblr",
  "Discord",
  "Email",
  "Website",
  "Other",
] as const;

const MAX_SOCIAL_LINKS = 8;
const MAX_SOCIAL_TYPE_LENGTH = 40;
const MAX_SOCIAL_URL_LENGTH = 500;

function cleanType(value: unknown): string {
  const truncated = String(value ?? "").trim().slice(0, MAX_SOCIAL_TYPE_LENGTH);
  // A UTF-16 length cap must not leave the leading half of an emoji or trailing space behind.
  const text = (/[\uD800-\uDBFF]$/.test(truncated) ? truncated.slice(0, -1) : truncated).trimEnd();
  const key = text.toLowerCase();
  if (key === "twitter" || key === "x") return "X";
  if (key === "instagram" || key === "insta") return "Instagram";
  if (key === "tiktok") return "TikTok";
  if (key === "bluesky" || key === "bsky") return "Bluesky";
  if (key === "niconico" || key === "nico" || key === "ニコニコ") return "Niconico";
  if (key === "portfolio") return "Portfolio";
  if (key === "tumblr" || key === "tumbler") return "Tumblr";
  if (key === "discord") return "Discord";
  if (key === "email" || key === "mail") return "Email";
  if (key === "web" || key === "website" || key === "site") return "Website";
  return text || "Other";
}

function isSimpleEmailAddress(value: string): boolean {
  if (!value || value.length > MAX_SOCIAL_URL_LENGTH) return false;
  if (/[\x00-\x1F\x7F\s#,;<>'"\\]/.test(value)) return false;
  if (/%0[ad]/i.test(value)) return false;
  const at = value.indexOf("@");
  if (at <= 0 || at !== value.lastIndexOf("@")) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const dot = domain.indexOf(".");
  return local.length > 0 && dot > 0 && dot < domain.length - 1 && !domain.includes("..");
}

function normalizeSocialUrl(value: unknown, type?: string): string | null {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return null;
  const typeKey = cleanType(type).toLowerCase();

  if (typeKey === "email") {
    const raw = trimmed.replace(/^mailto:/i, "").split("?")[0]?.trim() ?? "";
    const mailto = `mailto:${raw}`;
    if (!raw || mailto.length > MAX_SOCIAL_URL_LENGTH || !isSimpleEmailAddress(raw)) return null;
    return mailto;
  }

  if (/^mailto:/i.test(trimmed)) return null;
  if (!trimmed.includes("://") && isSimpleEmailAddress(trimmed)) return null;

  return normalizeHttpUrl(trimmed, {
    maxLength: MAX_SOCIAL_URL_LENGTH,
  });
}

function normalizeSocialLinks(entries: readonly unknown[]): SocialLink[] | null {
  const out: SocialLink[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (out.length >= MAX_SOCIAL_LINKS) break;
    if (!Object.hasOwn(entries, i)) continue;
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;
    const row = entry as { type?: unknown; url?: unknown };
    const rawUrlValue = row.url;
    if (typeof rawUrlValue === "symbol") return null;
    const rawUrl = typeof rawUrlValue === "string"
      ? rawUrlValue.trim()
      : rawUrlValue == null
        ? ""
        : typeof rawUrlValue === "object"
          ? ""
          : String(rawUrlValue).trim();
    if (!rawUrl) continue;
    const rawTypeValue = row.type;
    const type = typeof rawTypeValue === "symbol" || (rawTypeValue !== null && typeof rawTypeValue === "object")
      ? "Other"
      : cleanType(rawTypeValue);
    const url = normalizeSocialUrl(rawUrl, type);
    if (!url) return null;
    out.push({ type, url });
  }
  return out;
}

function parseLegacySocialLinks(raw: string): SocialLink[] {
  const chunks = raw
    .split(/[\n,]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const out: SocialLink[] = [];
  for (const chunk of chunks) {
    if (out.length >= MAX_SOCIAL_LINKS) break;
    const pair = chunk.match(/^([^=:：]+)[=:：]\s*(\S+)$/i);
    const looseUrl = chunk.match(/(?:https?:\/\/|mailto:)\S+/i);
    const looseEmail = chunk.match(/[^\s@]+@[^\s@]+\.[^\s@]+/i);
    const type = pair?.[1] ?? (/^mailto:/i.test(looseUrl?.[0] ?? "") || looseEmail ? "Email" : "Other");
    const url = normalizeSocialUrl(pair?.[2] ?? looseUrl?.[0] ?? looseEmail?.[0] ?? "", cleanType(type));
    if (url) out.push({ type: cleanType(type), url });
  }
  return out;
}

export function parseSocialLinks(raw: string | null | undefined): SocialLink[] {
  if (typeof raw !== "string") return [];
  const text = raw.trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) {
      return normalizeSocialLinks(parsed) ?? [];
    }
  } catch {
    // Legacy free-text fallback.
  }
  return parseLegacySocialLinks(text);
}

export function serializeSocialLinks(entries: readonly SocialLink[]): string | null {
  if (!Array.isArray(entries)) return null;
  const normalized = normalizeSocialLinks(entries);
  if (!normalized || normalized.length === 0) return null;
  return JSON.stringify(normalized);
}

export function validateSocialLinksJson(raw: string): {
  ok: boolean;
  value: string | null;
  message?: string;
} {
  if (typeof raw !== "string") {
    return { ok: false, value: null, message: "SNSリンクのJSON形式が不正です。" };
  }
  const text = raw.trim();
  if (!text) return { ok: true, value: null };
  if (text.length > 5000) {
    return { ok: false, value: null, message: "SNSリンクが長すぎます。" };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) {
      return { ok: false, value: null, message: "SNSリンクは配列形式で保存してください。" };
    }
    const normalized = normalizeSocialLinks(parsed);
    if (!normalized) {
      return {
        ok: false,
        value: null,
        message: "SNSリンクには、Email はメールアドレス、それ以外は http/https の有効なURLを入力してください。",
      };
    }
    return {
      ok: true,
      value: normalized.length > 0 ? JSON.stringify(normalized) : null,
    };
  } catch {
    return { ok: false, value: null, message: "SNSリンクのJSON形式が不正です。" };
  }
}

export function normalizeSocialLinksForStorage(
  raw: string | null | undefined,
): string | null {
  return serializeSocialLinks(parseSocialLinks(raw));
}

export function socialLinkIconName(type: string): "x" | "discord" | "mail" | "external" {
  switch (cleanType(type)) {
    case "X":
      return "x";
    case "Discord":
      return "discord";
    case "Email":
      return "mail";
    default:
      return "external";
  }
}

export function formatSocialLinkLabel(type: string, url: string): string {
  const normalizedType = cleanType(type);
  if (normalizedType === "Email") {
    return url.replace(/^mailto:/i, "").split("?")[0] ?? url;
  }
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    const path = parsed.pathname
      .split("/")
      .filter(Boolean)
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      })
      .join("/");
    if (!path) return host;
    return `${host}/${path}`;
  } catch {
    return url;
  }
}

/** プロフィールヘッダー用。プライマリ X ID と重複する X リンクは除外する。 */
export function profileHeaderSocialLinks(
  links: readonly SocialLink[],
  xUserId: string,
): SocialLink[] {
  const primaryXHandle = xUserId.trim().replace(/^@/, "").toLowerCase();
  if (!primaryXHandle) return [...links];
  return links.filter((link) => {
    if (cleanType(link.type) !== "X") return true;
    try {
      const parsed = new URL(link.url);
      const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
      if (host !== "x.com" && host !== "twitter.com") return true;
      const encodedPath = parsed.pathname.replace(/^\/+|\/+$/g, "");
      // URL.pathname preserves percent escapes. Decode before comparing X handles,
      // otherwise /%66lamenode and /flamenode are treated as different accounts.
      let path: string;
      try {
        path = decodeURIComponent(encodedPath).toLowerCase();
      } catch {
        return true; // Keep malformed links rather than hiding unrelated URLs.
      }
      return path !== primaryXHandle;
    } catch {
      return true;
    }
  });
}
