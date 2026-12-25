/** CURRENT /admin/audit GET filters (JST date boundaries are interpreted by the Hono API). */
export type AuditView = "table" | "timeline" | "cards";
export type AuditListQuery = Readonly<{
  view: AuditView;
  table: string;
  operation: string;
  actor: string;
  record: string;
  restore_status: string;
  since: string;
  until: string;
  limit: number;
}>;
const OPERATIONS = new Set(["CREATE","UPDATE","DELETE","RESTORE","STATUS_CHANGE","MERGE","SYSTEM"]);
const RESTORE_STATUSES = new Set(["restorable","restored","expired","not_restorable","blocked","failed"]);

export function parseAuditListQuery(search: string | URLSearchParams): AuditListQuery {
  const query = typeof search === "string" ? new URLSearchParams(search) : search;
  // CURRENT Next searchParams ignores repeated keys. Preserve an explicitly
  // empty actor, but fall back to the legacy operator for absent/repeated actor.
  const scalar = (key: string): string | undefined => {
    const values = query.getAll(key);
    return values.length === 1 ? values[0] : undefined;
  };
  const get = (key: string) => (scalar(key) ?? "").trim();
  const requested = Number(get("limit"));
  const limit = Number.isFinite(requested) && requested > 0
    ? Math.max(1, Math.min(Math.floor(requested), 100)) : 50;
  const view = scalar("view");
  const operation = get("operation").toUpperCase();
  const status = get("restore_status");
  return {
    view: view === "cards" || view === "timeline" ? view : "table",
    table: get("table"),
    operation: OPERATIONS.has(operation) ? operation : "",
    actor: (scalar("actor") ?? scalar("operator") ?? "").trim(),
    record: get("record"),
    restore_status: RESTORE_STATUSES.has(status) ? status : "",
    since: get("since"),
    until: get("until"),
    limit,
  };
}

function clampAuditLimit(limit: number): number {
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 50;
}

/** Transport drops display-only view and the old operator alias. */
export function auditListApiPath(query: AuditListQuery): string {
  const params = new URLSearchParams();
  for (const key of ["table","operation","actor","record","restore_status","since","until"] as const) {
    if (query[key]) params.set(key, query[key]);
  }
  params.set("limit", String(clampAuditLimit(query.limit)));
  return "/api/admin-read/audit?" + params.toString();
}

/** Display mode changes preserve every normalized GET filter, including actor. */
export function auditViewHref(query: AuditListQuery, view: AuditView): string {
  const params = new URLSearchParams();
  for (const key of ["table","operation","actor","record","restore_status","since","until"] as const) {
    if (query[key]) params.set(key, query[key]);
  }
  params.set("limit", String(clampAuditLimit(query.limit)));
  params.set("view", view);
  return "/admin/audit?" + params.toString();
}

/** History links may select any exact table_name, not just the common
 * CURRENT dropdown options. Preserve the current value until the operator
 * explicitly changes it; do not silently turn a scoped search into "all".
 * The label is plain React text, not markup or a new list of database tables.
 */
export function auditFilterOptions(value: string, options: readonly [string,string][]): readonly [string,string][] {
  return value && !options.some(([key]) => key === value)
    ? [...options, [value, value]]
    : options;
}

/** Submit only the visible CURRENT GET form fields, through the same
 * normalization as a direct URL. Do not carry an old operator alias or
 * arbitrary query keys into a new privileged search.
 */
export function auditFilterHref(fields: Pick<FormData, "get">): string {
  const params = new URLSearchParams();
  for (const key of ["table","operation","actor","record","restore_status","since","until","limit","view"] as const) {
    const value = fields.get(key);
    if (typeof value === "string") params.set(key, value);
  }
  const query = parseAuditListQuery(params);
  return auditViewHref(query, query.view);
}

/** The existing Ops detail route cannot round-trip every legacy TEXT ID.
 * Never normalize or substitute a stored identity. This is a local
 * read/navigation guard, not a persistence rule or a recovery contract.
 */
export function auditDetailSegment(id: string): string | null {
  if (/^(?:restore|settings)$/i.test(id)) return null;
  return auditPathSegment(id);
}

/** Do not substitute replacement characters for an unencodable identity. */
export function auditQueryComponent(value: string): string | null {
  try { return encodeURIComponent(value); } catch { return null; }
}

/** The audit list trims both filters and drops empty values before SQL.
 * Only generate an exact-history link when both original values survive.
 * This is a navigation guard, not a new persisted identity rule.
 */
export function auditHistoryHref(tableName: string, id: string): string | undefined {
  if (!tableName || !id || tableName.trim() !== tableName || id.trim() !== id) return undefined;
  const table = auditQueryComponent(tableName);
  const record = auditQueryComponent(id);
  return table === null || record === null ? undefined : "/admin/audit?table=" + table + "&record=" + record;
}

/** Local path guard for audit-related links, not a storage or provider rule. */
export function auditPathSegment(id: string): string | null {
  // WHATWG URL removes dot segments; React Router turns a literal %2F
  // in a decoded param into a slash. Neither preserves the original ID.
  if (!id || id === "." || id === ".." || /[\u0000-\u001f\u007f]/.test(id) || /%2f/i.test(id)) return null;
  return auditQueryComponent(id);
}

export function auditDetailHref(id: string): string | null {
  const segment = auditDetailSegment(id);
  return segment === null ? null : "/admin/audit/" + segment;
}
