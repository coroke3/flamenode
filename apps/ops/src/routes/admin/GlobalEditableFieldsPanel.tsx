import * as React from "react";
import { AdminPermissionSettingsSchema, type AdminPermissionSettings } from "@flamenode/contracts";
import {
  GENERAL_EDITABLE_FIELD_KEYS, GENERAL_EDITABLE_FIELD_GROUPS, GENERAL_EDITABLE_FIELD_LABELS, GENERAL_EDITABLE_FIELD_HELP,
  parseGeneralEditableFields, normalizeGeneralEditableFields, serializeGeneralEditableFields,
  type GeneralEditableFieldKey,
} from "@flamenode/domain/video";
import { sendAdminGuardedWrite } from "../../api/adminUserEdits.js";
import type { OpsFetch } from "../../api/read.js";
import { SaveSuccessNotice } from "../../components/shared/SaveSuccessNotice.js";
import { Icon } from "../../components/shared/Icon.js";

/**
 * MIG-0731 U01: CURRENT permissions are serialized as repeated checkbox keys,
 * so the Hono JSON boundary receives arrays, not a comma-separated string.
 * Labels track CURRENT generalEditPermissions; U04 validates the final schema.
 */
// Keep CURRENT legacy section-key expansion and exact field order from domain.
type Field = GeneralEditableFieldKey;
export function fieldsSetFromCsv(csv: string | null): Set<Field> {
  return parseGeneralEditableFields(csv);
}
function values(set: Set<Field>): Field[] {
  return GENERAL_EDITABLE_FIELD_KEYS.filter((name) => set.has(name));
}
export function permissionsPayload(defaultFields: Set<Field>, upcomingFields: Set<Field>) {
  return {
    default_editable_fields: values(defaultFields),
    upcoming_editable_fields: values(upcomingFields),
  };
}
type SaveResponse =
  | { ok: true; message: string; settings: AdminPermissionSettings }
  | { ok: false; message: string };
/** A successful SA-049 receipt must contain the complete Hono success DTO. */
export function isValidPermissionSaveResponse(value: unknown): value is SaveResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (row.ok === false) return typeof row.message === "string" && row.settings === undefined;
  // Both no-op and committed Hono successes return message + normalized settings.
  // A malformed HTTP 200 may follow a committed write: callers must latch readbackRequired.
  return row.ok === true &&
    typeof row.message === "string" &&
    AdminPermissionSettingsSchema.safeParse(row.settings).success;
}
/** The shared write transport does not classify 403. Preserve the forbidden signal here. */
export function createEditableFieldsMutations(fetchFn: OpsFetch = (path, init) => fetch(path, init)) {
  return {
    async save(payload: ReturnType<typeof permissionsPayload>) {
      // SA-049 returns the exact canonical patch for both a committed write
      // and a no-op. Snapshot the submitted arrays before transport; a
      // shape-valid receipt for different settings is not success evidence.
      const body = {
        default_editable_fields: [...payload.default_editable_fields],
        upcoming_editable_fields: [...payload.upcoming_editable_fields],
      };
      const expected = {
        default_editable_fields: serializeGeneralEditableFields(normalizeGeneralEditableFields(body.default_editable_fields)),
        upcoming_editable_fields: serializeGeneralEditableFields(normalizeGeneralEditableFields(body.upcoming_editable_fields)),
      };
      let conflict = false;
      const result = await sendAdminGuardedWrite<SaveResponse>(
        fetchFn, "PUT", "/api/admin/permissions/editable-fields", body,
        status => { conflict = status === 409; },
      );
      // SA-049's atomic CAS rejection proves the old setting snapshot is
      // no longer a safe basis for another full-array write. Preserve a
      // distinct conflict only for a complete, schema-valid denial receipt.
      if (result.status === "ok" && !result.data.ok) {
        if (!isValidPermissionSaveResponse(result.data)) return { status: "unverified" } as const;
        if (conflict) return { status: "conflict" as const, message: result.data.message || "更新が競合しました。" };
      }
      if (result.status === "ok" && result.data.ok &&
          (!isValidPermissionSaveResponse(result.data) ||
            result.data.settings.default_editable_fields !== expected.default_editable_fields ||
            result.data.settings.upcoming_editable_fields !== expected.upcoming_editable_fields)) {
        return { status: "unverified" } as const;
      }
      return result;
    },
  };
}
const writes = createEditableFieldsMutations();

/** Do not allow a second write before React has committed disabled=busy. */
export function acquirePermissionSaveLock(ref: { current: boolean }): boolean {
  if (ref.current) return false;
  ref.current = true;
  return true;
}
export type PermissionWriteActivityState = "idle" | "pending" | "readback" | "reload";
export type PermissionWriteActivity = {
  state: PermissionWriteActivityState;
  begin: () => boolean;
  finish: (requiresReload: boolean) => void;
};

export function GlobalEditableFieldsPanel({
  settings, onSaved, onAccessRevoked, activity, initialMessage,
}: { settings: AdminPermissionSettings; onSaved?: (message: string) => void; onAccessRevoked: (destination: "/entry" | "/dashboard") => void;
  activity?: PermissionWriteActivity; initialMessage?: string }): React.ReactElement {
  const [defaultFields, setDefaultFields] = React.useState(() => fieldsSetFromCsv(settings.default_editable_fields));
  const [upcomingFields, setUpcomingFields] = React.useState(() => fieldsSetFromCsv(settings.upcoming_editable_fields));
  const [busy, setBusy] = React.useState(false);
  const busyRef = React.useRef(false);
  const [readbackRequired, setReadbackRequired] = React.useState(false);
  const readbackRequiredRef = React.useRef(false);
  const lifetimeRef = React.useRef<object | null>(null);
  React.useLayoutEffect(() => {
    const lifetime = {};
    lifetimeRef.current = lifetime;
    return () => { if (lifetimeRef.current === lifetime) lifetimeRef.current = null; };
  }, []);
  const activityBlocked = activity !== undefined && activity.state !== "idle";
  const locked = busy || readbackRequired || activityBlocked;
  const [message, setMessage] = React.useState(initialMessage ?? "");
  const [error, setError] = React.useState("");
  const skipSync = React.useRef(false);
  React.useEffect(() => {
    if (busy || readbackRequired) return;
    if (skipSync.current) { skipSync.current = false; return; }
    setDefaultFields(fieldsSetFromCsv(settings.default_editable_fields));
    setUpcomingFields(fieldsSetFromCsv(settings.upcoming_editable_fields));
  }, [settings.default_editable_fields, settings.upcoming_editable_fields, busy, readbackRequired]);

  async function save(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const lifetime = lifetimeRef.current;
    if (!lifetime || readbackRequiredRef.current || !acquirePermissionSaveLock(busyRef)) return;
    // The parent survives query-tab navigation. Acquire its synchronous lock
    // before dispatch, not merely the disabled state of this component.
    if (activity && !activity.begin()) {
      busyRef.current = false;
      return;
    }
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await writes.save(permissionsPayload(defaultFields, upcomingFields));
      if (lifetimeRef.current !== lifetime) return;
      if (result.status === "anonymous") {
        onAccessRevoked("/entry");
        return;
      }
      if (result.status === "forbidden") {
        onAccessRevoked("/dashboard");
        return;
      }
      if (result.status === "conflict") {
        // The existing parent reload fence survives query-tab retirement.
        // Keep the draft and require a fresh page before another PUT.
        readbackRequiredRef.current = true;
        setReadbackRequired(true);
        setError(result.message + " 最新状態を確認するため、ページを再読み込みしてください。");
        return;
      }
      if (result.status === "unverified") {
        readbackRequiredRef.current = true;
        setReadbackRequired(true);
        setError("保存結果を確認できません。再送信せず、ページを再読み込みして現在の設定を確認してください。");
        return;
      }
      if (result.status === "ok" && result.data.ok && !isValidPermissionSaveResponse(result.data)) {
        // The server may have committed even though its success receipt violates the contract.
        readbackRequiredRef.current = true;
        setReadbackRequired(true);
        setError("保存結果を確認できません。再送信せず、ページを再読み込みして現在の設定を確認してください。");
        return;
      }
      if (result.status !== "ok" || !isValidPermissionSaveResponse(result.data)) {
        setError("通信に失敗しました。再度お試しください。");
        return;
      }
      if (!result.data.ok) {
        setError(result.data.message || "保存できませんでした。");
        return;
      }
      skipSync.current = true;
      setDefaultFields(fieldsSetFromCsv(result.data.settings.default_editable_fields));
      setUpcomingFields(fieldsSetFromCsv(result.data.settings.upcoming_editable_fields));
      setMessage(result.data.message);
      onSaved?.(result.data.message);
    } catch {
      if (lifetimeRef.current === lifetime) {
        readbackRequiredRef.current = true;
        setReadbackRequired(true);
        setError("保存結果を確認できません。再送信せず、ページを再読み込みして現在の設定を確認してください。");
      }
    } finally {
      busyRef.current = false;
      const retired = lifetimeRef.current !== lifetime;
      // A newly mounted tab may have read before the old PUT committed.
      // Even a known retired result cannot certify that new snapshot.
      activity?.finish(retired || readbackRequiredRef.current);
      if (!retired) setBusy(false);
    }
  }
  const scopes = [
    { key: "default_editable_fields", label: "通常作品",
      description: "公開済み作品のオーナーが通常モードで編集できる項目です。",
      selected: defaultFields, setter: setDefaultFields },
    { key: "upcoming_editable_fields", label: "公開前作品",
      description: "公開前・非公開作品のオーナーが通常モードで編集できる項目です。",
      selected: upcomingFields, setter: setUpcomingFields },
  ] as const;
  return (
    <section className="fn-card" style={{ marginTop: 18, padding: 24 }}>
      <h2>一般作品の編集権限</h2>
      <p className="fn-muted">
        作品所有者（作者・編集権限付き合作メンバー）が通常モードで編集できる項目を設定します。
        通常作品と公開前作品で分けて設定します。イベント側で個別設定した場合は、そのイベントの設定が優先されます。
        この設定によって、作品所有者ではない一般ユーザーへ編集権限が付与されることはありません。
      </p>
      <ul className="fn-muted">
        <li>作品所有者: 作品の creator_x_user_id に紐付くユーザー、または編集権限を付与された合作メンバー</li>
        <li>作品所有者以外: 管理者、または対象操作に必要な権限を持つイベント運営メンバーのみ、明示的な権限モードで編集できます</li>
      </ul>
      {error ? <p role="alert" style={{ color: "var(--accent-danger)", fontSize: 12, marginBottom: 12 }}>
        <Icon name="warning" size={12} aria-hidden /> {error}
      </p> : null}
      {!busy && !readbackRequired && activityBlocked ? <p role="alert">
        {activity?.state === "pending"
          ? "別の権限設定画面から送信した保存処理が完了するまで、変更操作を停止しています。"
          : activity?.state === "readback"
            ? "保存後の最新設定を確認しています。変更操作を停止しています。"
            : "前の権限設定画面の保存結果または最新状態を確認するため、ページを再読み込みしてください。"}
      </p> : null}
      {message ? <SaveSuccessNotice
        message={<><Icon name="check" size={12} aria-hidden /> {message}</>}
        style={{ color: "var(--accent-primary)", fontSize: 12, marginBottom: 12 }} /> : null}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 260px), 1fr))", gap: 10, marginBottom: 18 }}>
        {scopes.map((scope) => {
          const selected = values(scope.selected);
          return <section key={scope.key} aria-label={scope.label + "の選択状況"}
            style={{ border: "1px solid var(--border-subtle)", borderRadius: 12, padding: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <strong>{scope.label}</strong>
              <span>{selected.length} / {GENERAL_EDITABLE_FIELD_KEYS.length}</span>
            </div>
            <p className="fn-muted fn-text-sm">{scope.description}</p>
            <div aria-hidden style={{ height: 6, borderRadius: 999, background: "var(--bg-elevated)", overflow: "hidden", marginBottom: 8 }}>
              <div style={{ height: "100%", width: (selected.length / GENERAL_EDITABLE_FIELD_KEYS.length * 100) + "%",
                background: scope.key === "default_editable_fields" ? "var(--accent-primary)" : "var(--accent-warning, #d97706)" }} />
            </div>
            <p className="fn-muted fn-text-sm">オーナーが通常モードで編集できる項目</p>
            {selected.length === 0
              ? <p className="fn-muted fn-text-sm">オーナーも通常モードでは編集不可</p>
              : <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                {selected.map((field) => <span key={field} className="fn-badge fn-badge-soft">{GENERAL_EDITABLE_FIELD_LABELS[field]}</span>)}
              </div>}
          </section>;
        })}
      </div>
      <form onSubmit={(event) => { void save(event); }}>
        <div style={{ display: "grid", gap: 12 }}>
          {GENERAL_EDITABLE_FIELD_GROUPS.map((group) => (
            <fieldset key={group.label} disabled={locked}
              style={{ minWidth: 0, border: "1px solid var(--border-subtle)", borderRadius: 12, padding: 12 }}>
              <legend>{group.label} <span className="fn-badge fn-badge-soft">{group.fields.length}項目</span></legend>
              <p className="fn-muted fn-text-sm">{group.description}</p>
              {group.fields.map(([field, label]) => (
                <div key={field} style={{ display: "flex", alignItems: "center", justifyContent: "space-between",
                  flexWrap: "wrap", gap: 12, padding: "12px 0", borderTop: "1px solid var(--border-subtle)" }}>
                  <div>
                    <strong style={{ display: "block" }}>{label}</strong>
                    <small className="fn-muted">{GENERAL_EDITABLE_FIELD_HELP[field]}</small>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {scopes.map((scope) => (
                      <label key={scope.key} style={{ display: "inline-flex", alignItems: "center", gap: 6,
                        minHeight: 32, padding: "6px 9px", border: "1px solid var(--border-subtle)", borderRadius: 999 }}>
                        <input type="checkbox" name={scope.key} value={field} checked={scope.selected.has(field)}
                          aria-label={`${scope.label}のオーナーが${label}を編集可`}
                          onChange={(event) => {
                            // The fieldset disables after React commits. The lock also
                            // fences a same-tick change after submission has started.
                            if (!lifetimeRef.current || busyRef.current || readbackRequiredRef.current || activityBlocked) return;
                            const checked = event.currentTarget.checked;
                            scope.setter((previous) => {
                              const next = new Set(previous);
                              if (checked) next.add(field); else next.delete(field);
                              return next;
                            });
                          }} />
                        {scope.label === "通常作品" ? "通常" : "公開前"}
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </fieldset>
          ))}
        </div>
        <p className="fn-muted">
          チェックを外した項目は、作品所有者の通常権限では編集できません。
          管理者または必要なイベント運営権限を持つメンバーのみ編集できます。
        </p>
        <button type="submit" className="fn-btn fn-btn-primary" disabled={locked}>
          <Icon name="check" size={12} aria-hidden />
          {busy ? "保存中..." : readbackRequired || activityBlocked ? "結果確認が必要" : "保存"}
        </button>
      </form>
    </section>
  );
}
