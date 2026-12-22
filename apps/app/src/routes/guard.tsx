import * as React from "react";
import type { PersonalUser } from "@flamenode/contracts";
import type { ApiResult, PersonalApi, SessionState } from "../api/personal.js";
import { entryLoginHref } from "./next.js";

/** Same markup/text as CURRENT RequireAuthRedirect (src/lib/auth/guard.tsx). */
export function LoginRequired({ next }: { next: string }): React.ReactElement {
  return (
    <div className="fn-public-container fn-page fn-guard-shell">
      <div className="fn-empty fn-guard-card">
        <h1 className="fn-guard-title">ログインが必要です</h1>
        <p className="fn-empty-message">この画面はログイン後にご利用いただけます。</p>
        <a href={entryLoginHref(next)} className="fn-btn fn-btn-primary fn-mt-md">
          Discord でログイン
        </a>
      </div>
    </div>
  );
}

/** Same markup/text as CURRENT BannedNotice. */
export function BannedNotice(): React.ReactElement {
  return (
    <div className="fn-public-container fn-page fn-guard-shell">
      <div className="fn-empty fn-guard-card fn-guard-card--danger">
        <h1 className="fn-guard-title fn-guard-title--danger">利用が停止されています</h1>
        <p className="fn-empty-message">
          現在、このアカウントは利用が停止されています。
          詳細は運営までお問い合わせください。
        </p>
      </div>
    </div>
  );
}

/** Same text/markup/actions as CURRENT app/(auth)/error.tsx. */
export function AuthErrorView({
  error,
  reset,
}: {
  error?: (Error & { digest?: string }) | null;
  reset: () => void;
}): React.ReactElement {
  const shortTrace = (error?.digest ?? "unknown").slice(0, 12);
  return (
    <div className="fn-public-container fn-page">
      <header className="fn-page-head">
        <span className="fn-eyebrow">error</span>
        <h1 className="fn-display fn-page-title">画面の表示中に問題が発生しました</h1>
      </header>
      <section className="fn-entry-status fn-entry-status--warn" role="alert">
        <div>
          <p className="fn-jp fn-entry-status-lead">
            表示前の取得に失敗したか、保存後の画面描画で失敗した可能性があります。
            再送しても安全な操作もあります。まず再読み込みしてください。
          </p>
          <p className="fn-mono fn-text-muted-sm">trace: {shortTrace}</p>
          <div className="fn-panel-actions" style={{ marginTop: 12 }}>
            <button type="button" className="fn-btn fn-btn-primary" onClick={reset}>
              再読み込み
            </button>
            <a href="/entry" className="fn-btn">
              ログイン画面
            </a>
            <a href="/onboarding" className="fn-btn">
              オンボーディング
            </a>
          </div>
        </div>
      </section>
    </div>
  );
}

/**
 * UX-AUTH-005: a failed session read must not look like logout or a role change.
 * CURRENT surfaces auth failures through the same (auth)/error.tsx screen.
 */
export function AuthUnavailable(): React.ReactElement {
  return <AuthErrorView reset={() => window.location.reload()} />;
}

export function SessionLoading(): React.ReactElement {
  return (
    <div className="fn-public-container fn-page fn-guard-shell" role="status" aria-busy="true">
      <p className="fn-empty-message">読み込み中...</p>
    </div>
  );
}

/** Pure gate (testable): decides which guard view, if any, replaces the page. */
export function GateView({
  state,
  next,
  children,
}: {
  state: SessionState;
  next: string;
  children: (user: PersonalUser) => React.ReactNode;
}): React.ReactElement {
  if (state.status === "loading") return <SessionLoading />;
  if (state.status === "unavailable") return <AuthUnavailable />;
  if (state.status === "anonymous") return <LoginRequired next={next} />;
  if (state.status === "banned" || state.user.is_banned === 1) return <BannedNotice />;
  return <>{children(state.user)}</>;
}

export type DataState<T> = { status: "loading" } | ApiResult<T>;
const LOADING = { status: "loading" } as const;

/**
 * Loads one Personal read endpoint. `key` identifies the request (path + query); a new key aborts the
 * previous request and goes back to "loading". The session is not read separately: every
 * /api/personal/* endpoint answers 401/403 itself (one request per screen, not two).
 */
export function useApiResult<T>(
  api: PersonalApi,
  key: string,
  load: (api: PersonalApi, signal: AbortSignal) => Promise<ApiResult<T>>,
  refreshKey = 0,
): DataState<T> {
  const [snapshot, setSnapshot] = React.useState<{
    api: PersonalApi;
    key: string;
    state: DataState<T>;
  } | null>(null);
  const loadRef = React.useRef(load);
  loadRef.current = load;
  const snapshotRef = React.useRef(snapshot);
  snapshotRef.current = snapshot;

  // Hide a previous identity synchronously during render. Waiting for the effect
  // to set LOADING would briefly expose private data from the previous API client.
  const state =
    snapshot?.api === api && snapshot.key === key ? snapshot.state : LOADING;

  React.useEffect(() => {
    const ctrl = new AbortController();
    // Only an already successful snapshot for this exact identity qualifies for
    // silent refresh. This also makes StrictMode's initial effect replay non-silent.
    const previous = snapshotRef.current;
    const silent =
      previous?.api === api &&
      previous.key === key &&
      previous.state.status === "ok";
    if (!silent) setSnapshot({ api, key, state: LOADING });
    loadRef.current(api, ctrl.signal).then(
      (result) => {
        if (!ctrl.signal.aborted && (!silent || result.status === "ok")) {
          setSnapshot({ api, key, state: result });
        }
      },
      () => {
        if (!ctrl.signal.aborted && !silent) {
          setSnapshot({ api, key, state: { status: "unavailable" } });
        }
      },
    );
    return () => ctrl.abort();
  }, [api, key, refreshKey]);
  return state;
}

/** Same gate order as GateView, for a data endpoint. `unavailable` lets a screen keep CURRENT's own degraded view. */
export function ResultView<T>({
  state,
  next,
  unavailable,
  children,
}: {
  state: DataState<T>;
  next: string;
  unavailable?: React.ReactNode;
  children: (data: T) => React.ReactNode;
}): React.ReactElement {
  if (state.status === "loading") return <SessionLoading />;
  if (state.status === "unavailable") return <>{unavailable ?? <AuthUnavailable />}</>;
  if (state.status === "anonymous") return <LoginRequired next={next} />;
  if (state.status === "banned") return <BannedNotice />;
  return <>{children(state.data)}</>;
}

export function useSession(api: PersonalApi): SessionState {
  const [snapshot, setSnapshot] = React.useState<{
    api: PersonalApi;
    state: SessionState;
  } | null>(null);

  // A replacement API identity must not briefly inherit the previous session's user.
  const state = snapshot?.api === api ? snapshot.state : LOADING;

  React.useEffect(() => {
    const ctrl = new AbortController();
    setSnapshot({ api, state: LOADING });
    api.getSession(ctrl.signal).then(
      (result) => {
        if (!ctrl.signal.aborted) setSnapshot({ api, state: result });
      },
      () => {
        if (!ctrl.signal.aborted) setSnapshot({ api, state: { status: "unavailable" } });
      },
    );
    return () => ctrl.abort();
  }, [api]);
  return state;
}

export type PersonalAuthorityGrant = {
  api: PersonalApi;
  generation: string;
  summary: PersonalUser;
};

const PersonalAuthorityContext = React.createContext<PersonalAuthorityGrant | null>(null);

export function usePersonalAuthority(): PersonalAuthorityGrant | null {
  return React.useContext(PersonalAuthorityContext);
}

let nextImplicitGeneration = 0;

function parseAuthorityGeneration(value: string | undefined):
  | { mode: "implicit" }
  | { mode: "explicit"; generation: string }
  | { mode: "invalid" } {
  if (value === undefined) return { mode: "implicit" };
  if (typeof value !== "string") return { mode: "invalid" };
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value) return { mode: "invalid" };
  return { mode: "explicit", generation: trimmed };
}

type CommittedPersonalGrant = {
  api: PersonalApi;
  authorityProp: string | undefined;
  state: SessionState;
  authority: PersonalAuthorityGrant | null;
};

export function SessionGate({
  api,
  next,
  authorityGeneration,
  children,
}: {
  api: PersonalApi;
  next: string;
  authorityGeneration?: string;
  children: (user: PersonalUser) => React.ReactNode;
}): React.ReactElement {
  // Bind the grant to API instance and authority generation. React may reuse
  // this component when switching host authority before the new effect runs.
  const [committed, setCommitted] = React.useState<CommittedPersonalGrant | null>(null);
  const parsedGeneration = parseAuthorityGeneration(authorityGeneration);

  React.useEffect(() => {
    setCommitted(null);
    const currentGeneration = parseAuthorityGeneration(authorityGeneration);
    if (currentGeneration.mode === "invalid") {
      return undefined;
    }
    const controller = new AbortController();
    const expectedGeneration = currentGeneration.mode === "explicit"
      ? currentGeneration.generation
      : `personal-local-${++nextImplicitGeneration}`;
    api.getSession(controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        if (result.status === "ok" && result.user.is_banned !== 1) {
          setCommitted({
            api,
            authorityProp: authorityGeneration,
            state: result,
            authority: {
              api,
              generation: expectedGeneration,
              summary: result.user,
            },
          });
        } else {
          setCommitted({
            api,
            authorityProp: authorityGeneration,
            state: result,
            authority: null,
          });
        }
      },
      () => {
        if (controller.signal.aborted) return;
        setCommitted({
          api,
          authorityProp: authorityGeneration,
          state: { status: "unavailable" },
          authority: null,
        });
      },
    );
    return () => controller.abort();
  }, [api, authorityGeneration]);

  if (parsedGeneration.mode === "invalid") {
    return <AuthUnavailable />;
  }
  if (
    committed === null ||
    committed.api !== api ||
    committed.authorityProp !== authorityGeneration
  ) {
    return <SessionLoading />;
  }
  if (committed.state.status === "loading") return <SessionLoading />;
  if (committed.state.status === "unavailable") return <AuthUnavailable />;
  if (committed.state.status === "anonymous") return <LoginRequired next={next} />;
  if (committed.state.status === "banned" || committed.state.user.is_banned === 1) {
    return <BannedNotice />;
  }
  if (committed.authority === null) {
    return <AuthUnavailable />;
  }
  return (
    <PersonalAuthorityContext.Provider value={committed.authority}>
      <React.Fragment key={committed.authority.generation}>
        {children(committed.authority.summary)}
      </React.Fragment>
    </PersonalAuthorityContext.Provider>
  );
}
