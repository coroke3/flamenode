// Port of CURRENT app/(admin)/admin/events/new/page.tsx (MIG-0721); protected route integration remains gated.
import * as React from "react";
import { useLocation } from "react-router-dom";
import { readAdminEventNew } from "../../api/adminEvents.js";
import { adminReadRedirect } from "../../api/adminTop.js";
import type { OpsFetch } from "../../api/read.js";
import { EventForm, type EventFormProps } from "../../components/event/EventForm.js";
import { ConsolePageHeader } from "../../components/shared/ConsolePageHeader.js";
import { ConsolePanel } from "../../components/shared/ConsolePanel.js";
import { Icon } from "../../components/shared/Icon.js";
import { OpsLink as Link } from "../../components/shared/OpsLink.js";
import { NotFoundView } from "../NotFoundView.js";
import { useApiResult } from "../useApiResult.js";

/**
 * A future protected host must supply the verified committed account identity
 * and a distinct generation for each authorization lifetime. Not derived from
 * a route, localStorage, Active X, role, or an unverified read. Never a token.
 * The server still authorizes every read and eventual mutation independently.
 */
export interface EventNewAuthority {
  authUserId: string;
  generation: string;
}

type EventNewProps = Pick<EventFormProps, "createEvent" | "updateEvent" | "router"> & {
  authority: EventNewAuthority | null;
  fetchFn?: OpsFetch;
  refreshKey?: number;
};

const loading = () => <p role="status" aria-busy="true">読み込み中…</p>;

/** Required write/navigation ports are supplied by the future protected host. */
export function EventNew(props: EventNewProps): React.ReactElement {
  const { authority, fetchFn } = props;
  const [provider, setProvider] = React.useState({ fetchFn, revision: 0 });
  React.useEffect(() => {
    setProvider(previous => previous.fetchFn === fetchFn ? previous : {
      fetchFn, revision: previous.revision + 1,
    });
  }, [fetchFn]);

  // Changing authority or provider must retire the old read and form before any new response.
  // The shared read hook keys requests by query, not by loader or authority identity.
  if (!authority || typeof authority.authUserId !== "string" || !authority.authUserId ||
      authority.authUserId !== authority.authUserId.trim() ||
      typeof authority.generation !== "string" || !authority.generation ||
      provider.fetchFn !== fetchFn) return loading();
  const key = JSON.stringify([authority.authUserId, authority.generation, provider.revision]);
  return <EventNewRead key={key} {...props} authority={authority} />;
}

function EventNewRead({
  authority, fetchFn, refreshKey = 0, createEvent, updateEvent, router,
}: Omit<EventNewProps, "authority"> & { authority: EventNewAuthority }): React.ReactElement {
  const { search } = useLocation();
  // Only the initial/unavailable recovery UI changes this key. Ordinary
  // same-template host refresh still preserves the current owner's edits.
  const [retryKey, setRetryKey] = React.useState(0);
  const templates = new URLSearchParams(search).getAll("template");
  // CURRENT rejects repeated search parameters (Next supplies an array).
  const templateId = templates.length === 1 ? templates[0]!.trim() : "";
  const result = useApiResult(
    signal => readAdminEventNew(templateId || null, fetchFn, signal),
    JSON.stringify(["admin-event-new", templateId, retryKey]),
    refreshKey,
  );
  const redirect = result.status === "loading" ? null : adminReadRedirect(result);
  React.useEffect(() => {
    if (redirect) window.location.assign(redirect);
  }, [redirect]);

  if (result.status === "loading" || result.status === "anonymous" || result.status === "forbidden") {
    return loading();
  }
  if (result.status === "notFound") return <NotFoundView />;
  if (result.status !== "ok" || result.data.userId !== authority.authUserId) {
    return <section role="alert">
      <p>イベント作成情報を取得できませんでした。再読み込みしてください。</p>
      <button type="button" className="fn-btn fn-btn-ghost" onClick={() => setRetryKey(key => key + 1)}>
        イベント作成情報を再取得
      </button>
    </section>;
  }
  const data = result.data;

  return (
    <div>
      <ConsolePageHeader
        title="新規イベント作成"
        description={data.templateName
          ? `テンプレート「${data.templateName}」の設定を読み込みました。開催日時は空欄のまま入力してください。`
          : "イベント本体を作成します。枠とイベント管理者は作成後に追加します。"}
        backHref="/admin/events"
        backLabel="イベント一覧へ"
        actions={[{
          href: "/admin/events/templates", label: "テンプレート一覧",
          icon: <Icon name="list" size={12} aria-hidden />,
        }]}
      />

      {data.guardOk && data.templates.length > 0 ? (
        <section className="fn-card" style={{ marginTop: 16, padding: "14px 18px" }}>
          <p className="fn-label" style={{ margin: "0 0 8px" }}>テンプレートから作成</p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {data.templates.map(template => (
              <Link
                key={template.id}
                href={`/admin/events/new?template=${encodeURIComponent(template.id)}`}
                className={template.id === data.templateId
                  ? "fn-btn fn-btn-primary fn-btn-sm" : "fn-btn fn-btn-ghost fn-btn-sm"}
              >
                {template.name}
              </Link>
            ))}
            {data.templateId ? (
              <Link href="/admin/events/new" className="fn-btn fn-btn-ghost fn-btn-sm">
                テンプレートなし
              </Link>
            ) : null}
          </div>
        </section>
      ) : null}

      <ConsolePanel>
        <EventForm
          mode="create"
          {...data.formProps}
          createEvent={createEvent}
          updateEvent={updateEvent}
          router={router}
        />
      </ConsolePanel>

      <p style={{ marginTop: 22 }}>
        <Link href="/admin/events" className="fn-btn fn-btn-ghost">
          <Icon name="chevron-left" size={12} aria-hidden /> イベント管理に戻る
        </Link>
      </p>
    </div>
  );
}
