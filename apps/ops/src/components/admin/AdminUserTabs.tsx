import * as React from "react";
import { adminUserDetailRouteHref } from "../../api/adminUsers.js";
import { OpsLink } from "../shared/OpsLink.js";
import { Icon, type IconName } from "../shared/Icon.js";

export type AdminUserTabKey = "detail" | "edit" | "audit";

type UserTabItem = {
  key: AdminUserTabKey;
  href: string;
  label: string;
  icon: IconName;
};

/** Use the same exact-ID guard as the user list and edit header. */
export function AdminUserTabs({ userId, active }: {
  userId: string;
  active?: AdminUserTabKey;
}): React.ReactElement | null {
  const detailHref = adminUserDetailRouteHref(userId);
  if (!detailHref) return null;
  // The audit tab returns with the protected Ops audit route.
  const tabs: UserTabItem[] = [
    { key: "detail", href: detailHref, label: "ユーザー詳細", icon: "user" },
    { key: "edit", href: detailHref + "/edit", label: "設定編集", icon: "edit" },
  ];
  return (
    <nav className="fn-console-resource-tabs" aria-label="ユーザー管理メニュー">
      {tabs.map((tab) => {
        const isActive = tab.key === active;
        const className = `fn-btn fn-btn-sm ${isActive ? "fn-btn-primary" : "fn-btn-ghost"}`;
        const ariaCurrent = isActive ? "page" : undefined;
        return (
          <OpsLink key={tab.key} href={tab.href} className={className} aria-current={ariaCurrent}>
            <Icon name={tab.icon} size={11} aria-hidden />
            {tab.label}
          </OpsLink>
        );
      })}
    </nav>
  );
}
