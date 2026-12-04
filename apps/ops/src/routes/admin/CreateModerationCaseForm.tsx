import * as React from "react";
import type { AdminVideoMutation } from "../../api/adminVideoStatus.js";
import { SaveSuccessNotice } from "../../components/shared/SaveSuccessNotice.js";

/** MIG-0729 U02: CURRENT SA-043 form; held unmounted until MIG-0603. */
type CreateModerationCaseFormProps = {
  videoId: string;
  action: AdminVideoMutation;
  onRefresh: () => void;
  writeBlocked?: boolean;
};

export function CreateModerationCaseForm(props: CreateModerationCaseFormProps): React.ReactElement {
  return <VideoModerationCaseForm key={props.videoId} {...props} />;
}

function VideoModerationCaseForm({
  videoId, action, onRefresh, writeBlocked = false,
}: CreateModerationCaseFormProps): React.ReactElement {
  const formRef = React.useRef<HTMLFormElement>(null);
  const inFlight = React.useRef(false);
  const liveScope = React.useRef<object | null>(null);
  React.useLayoutEffect(() => {
    liveScope.current = {};
    return () => { liveScope.current = null; };
  }, []);
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [success, setSuccess] = React.useState<{ message: string; pendingPublicReflection?: boolean } | null>(null);
  function submit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const scope = liveScope.current;
    if (!scope || inFlight.current || writeBlocked) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    setSuccess(null);
    const form = event.currentTarget;
    const data = new FormData(form);
    data.set("video_id", videoId);
    void (async () => {
      try {
        const result = await action(data);
        // A potentially committed case belongs to the initiating view only.
        if (liveScope.current !== scope) return;
        if (!result.ok) {
          setError(result.message ?? "ケースの作成に失敗しました。");
          if (result.retryable) onRefresh();
          return;
        }
        setSuccess({
          message: result.message ?? "case を作成しました。",
          pendingPublicReflection: result.pendingPublicReflection === true,
        });
        formRef.current?.reset();
        onRefresh();
      } catch {
        if (liveScope.current !== scope) return;
        setError("通信状態を確認し、ケースの現在の状態を再取得してください。");
        onRefresh();
      } finally {
        if (liveScope.current === scope) {
          inFlight.current = false;
          setPending(false);
        }
      }
    })();
  }

  return (
    <form ref={formRef} onSubmit={submit} style={{ display: "grid", gap: 8 }}>
      <input type="hidden" name="video_id" value={videoId} />
      <label>種別
        <select name="case_type" className="fn-select" defaultValue="rights" disabled={pending || writeBlocked}>
          <option value="rights">rights: 権利・楽曲・素材確認</option>
          <option value="duplicate">duplicate: 重複投稿</option>
          <option value="void">void: 一時停止・確認中</option>
          <option value="x_reapply">x_reapply: X ID再申請</option>
          <option value="operator">operator: 運営判断</option>
        </select>
      </label>
      <label>公開理由
        <textarea name="public_reason" className="fn-input" rows={2} maxLength={1000}
          placeholder="ユーザーに見せてもよい理由" disabled={pending || writeBlocked} />
      </label>
      <label>内部メモ
        <textarea name="private_note" className="fn-input" rows={2} maxLength={2000}
          placeholder="運営内メモ" disabled={pending || writeBlocked} />
      </label>
      <label>期限
        <input name="due_at" type="datetime-local" className="fn-input" disabled={pending || writeBlocked} />
      </label>
      <label>関連X ID
        <input name="related_x_user_id" className="fn-input" maxLength={40}
          placeholder="@x_id" disabled={pending || writeBlocked} />
      </label>
      <label>起票時の作品状態
        <select name="video_status" className="fn-select" defaultValue="" disabled={pending || writeBlocked}>
          <option value="">変更しない</option>
          <option value="voided">voided: 一時的に公開停止</option>
          <option value="pending">pending: 再確認待ち</option>
        </select>
      </label>
      {error ? <p role="alert" className="fn-badge fn-badge-danger">{error}</p> : null}
      {success ? (
        <SaveSuccessNotice
          message={success.message}
          pendingPublicReflection={success.pendingPublicReflection}
        />
      ) : null}
      <button className="fn-btn fn-btn-primary" type="submit" disabled={pending || writeBlocked}
        aria-busy={pending} aria-label="モデレーションケースを作成">
        {pending ? "作成中..." : "ケースを作成"}
      </button>
    </form>
  );
}
