import * as React from "react";
import { OpsLink } from "../shared/OpsLink.js";
import { Icon, type IconName } from "../shared/Icon.js";

/** Shared MIG-0731 / MIG-0732 tab contract: accept both CURRENT view and active key. */
export type AdminUserManagementTabKey = "discord" | "xid" | "permissions" | "link-requests" | "merges";
type Props = { active?: AdminUserManagementTabKey; view?: string | null; q?: string; status?: string };
type TabItem = {
  key: AdminUserManagementTabKey;
  href: string;
  label: string;
  icon: IconName;
  /** Unregistered Ops destinations must use document navigation to CURRENT instead of Ops SPA UnmigratedView. */
  documentNavigation?: boolean;
};

export function AdminUserManagementTabs({ active, view, q = "", status = "" }: Props): React.ReactElement {
  const normalized = view === "links" ? "link-requests"
    : view === "xid" || view === "permissions" ? view : "discord";
  const selected = active ?? normalized;
  const href = (next: "discord" | "xid" | "permissions") => {
    const params = new URLSearchParams({ view: next });
    if (q && next !== "permissions") params.set("q", q);
    if (status && next === "discord") params.set("status", status);
    return "/admin/users?" + params.toString();
  };
  const tabs: readonly TabItem[] = [
    { key: "discord", href: href("discord"), label: "Discordユーザー", icon: "discord" },
    { key: "xid", href: href("xid"), label: "X ID", icon: "x" },
    { key: "permissions", href: href("permissions"), label: "権限管理", icon: "settings" },
    { key: "link-requests", href: "/admin/x-link-requests", label: "X ID連携申請", icon: "user", documentNavigation: true },
    { key: "merges", href: "/admin/x-id-merges", label: "X ID統合申請", icon: "users", documentNavigation: true },
  ];
  return (
    <nav className="fn-console-resource-tabs" aria-label="ユーザー管理メニュー">
      {tabs.map((tab) => {
        const isActive = tab.key === selected;
        const className = `fn-btn fn-btn-sm ${isActive ? "fn-btn-primary" : "fn-btn-ghost"}`;
        const ariaCurrent = isActive ? "page" : undefined;
        const content = (
          <>
            <Icon name={tab.icon} size={11} aria-hidden />
            {tab.label}
          </>
        );
        return tab.documentNavigation ? (
          <a key={tab.key} href={tab.href} className={className} aria-current={ariaCurrent}>
            {content}
          </a>
        ) : (
          <OpsLink key={tab.key} href={tab.href} className={className} aria-current={ariaCurrent}>
            {content}
          </OpsLink>
        );
      })}
    </nav>
  );
}
