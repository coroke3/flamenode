import { adminAuditHref, adminUserDetailRouteHref } from "../../api/adminUsers.js";
import { AdminResourceTabs } from "../shared/AdminResourceTabs.js";

export type AdminUserTabKey = "detail" | "edit" | "audit";

/** CURRENT resource tabs: use the same exact-ID guard as the user list and edit header.
 * An ambiguous route ID must not navigate to another subject; its audit query
 * can still be addressed losslessly when the query encoder accepts it.
 */
export function AdminUserTabs({ userId, active }: {
  userId: string;
  active?: AdminUserTabKey;
}) {
  const detailHref = adminUserDetailRouteHref(userId);
  const auditHref = adminAuditHref("actor", userId);
  const tabs = [
    ...(detailHref ? [
      { key: "detail", href: detailHref, label: "ユーザー詳細", icon: "user" },
      { key: "edit", href: detailHref + "/edit", label: "設定編集", icon: "edit" },
    ] as const : []),
    ...(auditHref ? [
      { key: "audit", href: auditHref, label: "操作履歴", icon: "clock" },
    ] as const : []),
  ];
  if (tabs.length === 0) return null;
  return <AdminResourceTabs active={active} ariaLabel="ユーザー管理メニュー" tabs={tabs} />;
}
