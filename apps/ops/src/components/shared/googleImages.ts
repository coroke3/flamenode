// Port of CURRENT src/lib/media/googleImages.ts (MIG-0707 U05, D-17-6). Same output.
const GOOGLE_DRIVE_FILE_ID_RE = /^[A-Za-z0-9_-]{6,}$/;

export function googleDriveImageCacheUrl(fileId: string): string {
  const id = fileId.trim();
  if (!GOOGLE_DRIVE_FILE_ID_RE.test(id)) return "";
  return `/api/google-drive-image/${id}`;
}

export function extractGoogleDriveImageId(
  input: string | null | undefined,
): string | null {
  const raw = input?.trim();
  if (!raw) return null;

  try {
    const url = new URL(raw);
    // Only web Google Drive URLs may be rewritten into our trusted cache route.
    // URL.hostname also resolves for ftp:/file: schemes, so host alone is insufficient.
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.replace(/^www\./, "");
    const byQuery = url.searchParams.get("id");
    if (
      host === "drive.google.com" &&
      byQuery &&
      GOOGLE_DRIVE_FILE_ID_RE.test(byQuery)
    ) {
      return byQuery;
    }

    const parts = url.pathname.split("/").filter(Boolean);
    if (host === "drive.google.com") {
      const index = parts.findIndex((part) => part === "d");
      const id = index >= 0 ? parts[index + 1] : null;
      return id && GOOGLE_DRIVE_FILE_ID_RE.test(id) ? id : null;
    }

    if (host === "lh3.googleusercontent.com" && parts[0] === "d") {
      const id = parts[1] ?? null;
      return id && GOOGLE_DRIVE_FILE_ID_RE.test(id) ? id : null;
    }
  } catch {
    /* not an absolute URL */
  }

  return null;
}

export function cachedGoogleImageUrl(
  input: string | null | undefined,
): string | null {
  const raw = input?.trim();
  if (!raw) return null;
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    return raw.includes("..") || raw.includes("\\") || /[\u0000-\u0020\u007f]/.test(raw)
      ? null
      : raw;
  }

  const id = extractGoogleDriveImageId(raw);
  if (id) return googleDriveImageCacheUrl(id);
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}
