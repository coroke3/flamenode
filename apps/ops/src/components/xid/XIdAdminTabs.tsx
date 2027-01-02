import * as React from "react";
import { AdminResourceTabs } from "../shared/AdminResourceTabs.js";

export type XIdAdminTabKey = "link-requests" | "merges";

export function XIdAdminTabs({ active }: { active: XIdAdminTabKey }): React.ReactElement {
  return <AdminResourceTabs active={active} ariaLabel="X ID管理メニュー" tabs={[
    { key: "link-requests", href: "/admin/x-link-requests", label: "X ID連携申請", icon: "user" },
    { key: "merges", href: "/admin/x-id-merges", label: "X ID統合申請", icon: "users" },
  ]} />;
}
