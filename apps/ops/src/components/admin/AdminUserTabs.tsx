import * as React from "react";
import { adminAuditHref, adminUserDetailRouteHref } from "../../api/adminUsers.js";
import { OpsLink } from "../shared/OpsLink.js";
import { Icon, type IconName } from "../shared/Icon.js";

export type AdminUserTabKey = "detail" | "edit" | "audit";

type UserTabItem = {
  key: AdminUserTabKey;
  href: string;
  label: string;
  icon: IconName;
  /** Unregistered Ops destinations (/admin/audit) must use document navigation to CURRENT. */
  documentNavigation?: boolean;
};

/** CURRENT resource tabs: use the same exact-ID guard as the user list and edit header.
 * An ambiguous route ID must not navigate to another subject; its audit query
 * can still be addressed losslessly when the query encoder accepts it.
 */
export function AdminUserTabs({ userId, active }: {
  userId: string;
  active?: AdminUserTabKey;
}): React.ReactElement | null {
  const detailHref = adminUserDetailRouteHref(userId);
  const auditHref = adminAuditHref("actor", userId);
  const tabs: UserTabItem[] = [
    ...(detailHref ? [
      { key: "detail" as const, href: detailHref, label: "ユーザー詳細", icon: "user" as const },
      { key: "edit" as const, href: detailHref + "/edit", label: "設定編集", icon: "edit" as const },
    ] : []),
    ...(auditHref ? [
      { key: "audit" as const, href: auditHref, label: "操作履歴", icon: "clock" as const, documentNavigation: true },
    ] : []),
  ];
  if (tabs.length === 0) return null;
  return (
    <nav className="fn-console-resource-tabs" aria-label="ユーザー管理メニュー">
      {tabs.map((tab) => {
        const isActive = tab.key === active;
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
