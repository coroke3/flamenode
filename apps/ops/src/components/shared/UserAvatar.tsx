// Port of CURRENT src/components/user/UserAvatar.tsx (MIG-0707 U05, D-17-6). Same output.
import * as React from "react";
import { Icon } from "./Icon.js";
import { cachedGoogleImageUrl } from "./googleImages.js";
import { cn } from "./cn.js";

export interface UserAvatarProps {
  iconUrl?: string | null;
  label: string;
  size?: number;
  className?: string;
  imageClassName?: string;
  fallbackClassName?: string;
  style?: React.CSSProperties;
  /** true のとき文字ではなくユーザーアイコンを表示（CreatorCard 等） */
  useIconFallback?: boolean;
}

function safeAvatarSrc(raw: string | null): string | null {
  if (!raw || /[\u0000-\u0020\u007f\\]/.test(raw)) return null;
  if (raw.startsWith("/") && !raw.startsWith("//")) return raw;
  if (!raw.startsWith("https://") && !raw.startsWith("http://")) return null;
  try {
    const url = new URL(raw);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      url.hostname &&
      !url.username &&
      !url.password
      ? raw
      : null;
  } catch {
    return null;
  }
}

export function UserAvatar({
  iconUrl,
  label,
  size,
  className,
  imageClassName,
  fallbackClassName,
  style,
  useIconFallback = false,
}: UserAvatarProps): React.ReactElement {
  const src = safeAvatarSrc(cachedGoogleImageUrl(iconUrl));
  const [imageFailed, setImageFailed] = React.useState(false);
  React.useEffect(() => setImageFailed(false), [src]);
  const dimensionStyle =
    size != null
      ? ({
          width: size,
          height: size,
        } as const)
      : undefined;
  const iconSize = Math.max(14, Math.round((size ?? 42) * 0.62));

  if (src && !imageFailed) {
    return (
      /* eslint-disable-next-line @next/next/no-img-element */
      <img
        src={src}
        alt=""
        className={cn(className, imageClassName)}
        style={{
          ...dimensionStyle,
          ...style,
          borderRadius: "50%",
          objectFit: "cover",
        }}
        onError={() => setImageFailed(true)}
      />
    );
  }

  if (useIconFallback) {
    return (
      <span
        className={cn(className, fallbackClassName)}
        style={{
          ...dimensionStyle,
          ...style,
          display: "grid",
          placeItems: "center",
          borderRadius: "50%",
        }}
        aria-hidden
      >
        <Icon name="user" size={iconSize} />
      </span>
    );
  }

  return (
    <span
      className={cn(className, fallbackClassName)}
      style={{
        ...dimensionStyle,
        ...style,
        display: "grid",
        placeItems: "center",
        borderRadius: "50%",
      }}
      aria-hidden
    >
      {label.trim().replace(/^@/, "").slice(0, 1).toUpperCase() || "?"}
    </span>
  );
}
