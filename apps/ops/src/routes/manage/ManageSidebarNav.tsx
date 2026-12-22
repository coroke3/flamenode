import * as React from "react";
import { useLocation } from "react-router-dom";
import type { ManageNavigationEvent } from "@flamenode/contracts";
import { OpsLink as Link } from "../../components/shared/OpsLink.js";
import { Icon } from "../../components/shared/Icon.js";
import { safeDecodeURIComponent } from "../../components/shared/url.js";
import { computeEventStatus } from "@flamenode/domain/event/status";

export function isManageHrefActive(href: string, pathname: string): boolean {
  return href === "/manage" ? pathname === href : pathname === href || pathname.startsWith(href + "/");
}
export function filterManageEvents(events: readonly ManageNavigationEvent[], query: string): ManageNavigationEvent[] {
  const q = query.trim().toLocaleLowerCase("ja");
  return q ? events.filter(ev => (ev.id + " " + ev.title).toLocaleLowerCase("ja").includes(q)) : [...events];
}
export function classifyManageEvent(ev: ManageNavigationEvent, now = Math.floor(Date.now() / 1000)): "active" | "scheduled" | "ended" {
  const status = computeEventStatus(ev, now);
  if (status === "active" || status === "published") return "active";
  if (status === "scheduled") return "scheduled";
  return "ended";
}
export function ManageSidebarNav({ events, showXLinkRequests, warnActiveX, activeX }: {
  events: ManageNavigationEvent[]; showXLinkRequests: boolean; warnActiveX: boolean; activeX: string | null;
}): React.ReactElement {
  const pathname = useLocation().pathname;
  const [query, setQuery] = React.useState("");
  const [recentIds, setRecentIds] = React.useState<string[]>([]);
  // Keep the current browser-session ordering independent of optional localStorage.
  const recentIdsRef = React.useRef<string[]>([]);
  React.useEffect(() => {
    try {
      const ids: unknown = JSON.parse(window.localStorage.getItem("flamenode:recent-manage-events") ?? "[]");
      const allowed = new Set(events.map(ev => ev.id));
      const recent = Array.isArray(ids) ? ids.filter((v): v is string => typeof v === "string" && allowed.has(v)).slice(0, 5) : [];
      recentIdsRef.current = recent;
      setRecentIds(recent);
    } catch {
      // Storage may be disabled by a browser policy; the sidebar must still render.
      recentIdsRef.current = [];
      setRecentIds([]);
    }
  }, [events]);
  React.useEffect(() => {
    const match = pathname.match(/^\/manage\/events\/([^/]+)/);
    if (!match) return;
    const id = safeDecodeURIComponent(match[1]);
    if (!id || !events.some(ev => ev.id === id)) return;
    const next = [id, ...recentIdsRef.current.filter(x => x !== id)].slice(0, 5);
    recentIdsRef.current = next;
    setRecentIds(next);
    // Do not perform browser I/O inside a React state updater. Storage access or
    // writes can throw SecurityError/QuotaExceededError (private mode/policy).
    try {
      window.localStorage.setItem("flamenode:recent-manage-events", JSON.stringify(next));
    } catch {
      // Recent history is optional; permissions always come from the event DTO.
    }
  }, [events, pathname]);
  const filtered = filterManageEvents(events, query);
  const categories: { label: string; rows: ManageNavigationEvent[]; collapsible?: boolean }[] = [
    { label: "最近", rows: recentIds.map(id => filtered.find(ev => ev.id === id)).filter((ev): ev is ManageNavigationEvent => Boolean(ev)) },
    { label: "開催中・公開中", rows: filtered.filter(ev => classifyManageEvent(ev) === "active") },
    { label: "開始前", rows: filtered.filter(ev => classifyManageEvent(ev) === "scheduled") },
    { label: "終了", rows: filtered.filter(ev => classifyManageEvent(ev) === "ended"), collapsible: true },
  ];
  return <section className="adminnav-navGroup console-manage-nav" aria-label="イベント運営ナビ">
    <h2 className="adminnav-navGroupTitle">イベント運営</h2>
    {warnActiveX ? <p className="console-sidebar-warn">運営権限は承認済み X ID 全体で判定されます。投稿主体は Active X ID {activeX ? " (@" + activeX + ")" : "（未選択）"} です。</p> : null}
    <Link href="/manage" className={"adminnav-navLink" + (isManageHrefActive("/manage", pathname) ? " adminnav-navLinkActive" : "")} aria-current={isManageHrefActive("/manage", pathname) ? "page" : undefined}><Icon name="grid" size={14} aria-hidden /><span className="console-sidebar-link-label">運営トップ</span></Link>
    {showXLinkRequests ? <Link href="/manage/x-link-requests" className={"adminnav-navLink" + (isManageHrefActive("/manage/x-link-requests", pathname) ? " adminnav-navLinkActive" : "")} aria-current={isManageHrefActive("/manage/x-link-requests", pathname) ? "page" : undefined}><Icon name="user" size={14} aria-hidden /><span className="console-sidebar-link-label">X ID 連携申請</span></Link> : null}
    <label className="console-sidebar-search"><Icon name="search" size={13} aria-hidden /><span className="fn-sr-only">イベントを検索</span><input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="イベント名・ID" /></label>
    {categories.map(cat => {
      if (!cat.rows.length) return null;
      const hexColorRe = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
      const body = cat.rows.map(ev => { const href = "/manage/events/" + encodeURIComponent(ev.id); const active = isManageHrefActive(href, pathname); const accent = ev.accent_color?.trim(); const accentStyle = accent && hexColorRe.test(accent) ? ({ "--event-accent": accent } as React.CSSProperties) : undefined;
        return <Link key={ev.id} href={href} className={"adminnav-navLink" + (active ? " adminnav-navLinkActive" : "")} aria-current={active ? "page" : undefined} style={accentStyle}><span className="console-sidebar-event-dot" aria-hidden /><span className="console-sidebar-link-label">{ev.title}</span>{ev.pending_review_count > 0 ? <span className="console-sidebar-count">{ev.pending_review_count}</span> : null}</Link>;
      });
      // CURRENT EventGroup: only the ended group is collapsible (<details>).
      return cat.collapsible
        ? <details className="console-sidebar-event-group" key={cat.label}><summary className="console-sidebar-event-group-title">{cat.label}</summary>{body}</details>
        : <div className="console-sidebar-event-group" key={cat.label}><h3 className="console-sidebar-event-group-title">{cat.label}</h3>{body}</div>;
    })}
    {events.length === 0 ? <p className="console-sidebar-empty">担当イベントが割り当てられると、ここに一覧が表示されます。</p> : null}
  </section>;
}
