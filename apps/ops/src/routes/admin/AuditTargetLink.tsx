import * as React from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { auditDetailHref, auditHistoryHref, auditPathSegment, auditQueryComponent } from "../../lib/auditListQuery.js";

/** Preserve CURRENT AuditTargetLink routes and unknown-table plain-text behavior. */
export function auditTargetLinks(tableName:string,id:string):{
  adminHref?:string;publicHref?:string;
} {
  const v=auditQueryComponent(id);
  if(v===null)return {};
  const segment=auditPathSegment(id);
  switch(tableName) {
    case "videos": return segment===null?{}:{adminHref:"/admin/videos/"+segment};
    case "events": return segment===null?{}:{adminHref:"/manage/events/"+segment+"/edit",publicHref:"/event/"+segment};
    case "users": return segment===null?{}:{adminHref:"/admin/users/"+segment};
    case "x_users": return {adminHref:"/admin/users?view=xid&q="+v,
      ...(segment===null?{}:{publicHref:"/user/"+segment})};
    case "slots": {
      const adminHref=auditHistoryHref("slots",id);
      return adminHref===undefined?{}:{adminHref};
    }
    case "x_identity_requests": return {adminHref:"/admin/x-link-requests?record="+v};
    default:return {};
  }
}
export function AuditTargetLink({tableName,recordId,maxChars=24}:{
  tableName:string;recordId:string;maxChars?:number;
}):React.ReactElement {
  const links=auditTargetLinks(tableName,recordId);
  const text=recordId.length>maxChars?recordId.slice(0,maxChars)+"…":recordId;
  return <span style={{display:"inline-flex",gap:4,flexWrap:"wrap",alignItems:"center",minWidth:0}}>
    <code title={recordId}>{text}</code>
    {links.adminHref&&(tableName==="slots"
      ? <AuditNavigationLink href={links.adminHref} className="fn-btn fn-btn-ghost fn-btn-sm"
          aria-label="管理画面で開く">管理</AuditNavigationLink>
      : <a href={links.adminHref} className="fn-btn fn-btn-ghost fn-btn-sm"
          aria-label="管理画面で開く">管理</a>)}
    {links.publicHref&&<a href={links.publicHref} className="fn-btn fn-btn-ghost fn-btn-sm"
      aria-label="公開ページを開く">公開</a>}
  </span>;
}

/** Only use for already-registered audit routes. Keep the standalone
 * rendering fallback and ordinary modified-click/new-tab link semantics. */
export function AuditNavigationLink({href,...props}: React.AnchorHTMLAttributes<HTMLAnchorElement> & {href:string}): React.ReactElement {
  const inRouter=useInRouterContext();
  return inRouter ? React.createElement(Link,{...props,to:href}) : React.createElement("a",{...props,href});
}

/** Retain the original text when the current detail route cannot address it. */
export function AuditDetailLink({id,children,style}:{
  id:string;children:React.ReactNode;style?:React.CSSProperties;
}):React.ReactElement {
  const href = auditDetailHref(id);
  return href === null
    ? <span style={style}>{children} <small className="fn-muted">詳細表示不可</small></span>
    : <AuditNavigationLink href={href} style={style}>{children}</AuditNavigationLink>;
}
