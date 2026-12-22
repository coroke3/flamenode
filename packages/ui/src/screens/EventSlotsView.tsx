import React from "react";
import { sanitizeAccentStyle } from "./parts.js";
import { Link } from "../adapters/index.js";
import { Badge, type BadgeStatus } from "../components/Badge.js";
import { cx } from "../cx.js";
import { clampPercent, ratioPercent, ScreenIcon } from "./parts.js";

/*
 * Event slots (/event/[id]/slots) from the registered EventSlots mock and CURRENT page.
 * Slot state is supplied only by the live read (RH-020). Preview selection is display-only;
 * reserve/release/extend/merge controls remain gated by MIG-0657.
 */

export type SlotCellState = "pending" | "open" | "reserved" | "submitted" | "unknown";

export type SlotsBlock =
  | { kind: "part"; label: string }
  | { kind: "gap"; range: string }
  | { kind: "slot"; id: string; time: string; state: SlotCellState; name?: string | null; ownedByViewer?: boolean };

export interface SlotsDay {
  key: string;
  label: string;
  filled: string | null;
  blocks: readonly SlotsBlock[];
}

export interface SlotStatusBoardSlot {
  id: string;
  time: string;
  date: string | null;
  status: SlotCellState;
  displayName?: string | null;
  reservedXId?: string | null;
  profileXUserId?: string | null;
  groupKey?: string | null;
  ownedByViewer?: boolean;
}

export interface SlotStatusBoardPart {
  label: string;
  total: number;
  filled: number | null;
}

export interface SlotStatusBoardModel {
  slots: readonly SlotStatusBoardSlot[];
  eventTitle: string;
  slotFormatLabel: string;
  deadlineLabel: string | null;
  parts: readonly SlotStatusBoardPart[];
}

export interface EventSlotsViewModel {
  eventId: string;
  title: string;
  statusLabel: string;
  statusTone: BadgeStatus;
  entryBadge: { label: string; tone: BadgeStatus } | null;
  periodLabel: string | null;
  accentStyle?: Readonly<Record<string, string>>;
  live: "loading" | "ready" | "unavailable";
  stalePublicNotice?: boolean;
  stats: { filled: number; total: number; ratio: number } | null;
  days: readonly SlotsDay[];
  statusBoard?: SlotStatusBoardModel;
}

export interface EventSlotsViewProps {
  model: EventSlotsViewModel;
  className?: string;
}

const CELL_LABEL: Record<SlotCellState, string> = {
  pending: "読み込み中",
  open: "空き",
  reserved: "確保済み",
  submitted: "提出済み",
  unknown: "–",
};

function statusLabel(status: SlotCellState): string {
  switch (status) {
    case "pending": return "読み込み中";
    case "open": return "空き枠";
    case "reserved": return "確保済み";
    case "submitted": return "提出済み";
    case "unknown": return "確認できません";
  }
}

function statusHint(status: SlotCellState): string {
  switch (status) {
    case "pending": return "最新の枠情報を読み込んでいます";
    case "open": return "空き枠です";
    case "reserved": return "枠が確保されています";
    case "submitted": return "作品が提出されています";
    case "unknown": return "この枠の状態を確認できません";
  }
}

function Cell({
  block,
  selected,
  interactive,
  onSelect,
}: {
  block: Extract<SlotsBlock, { kind: "slot" }>;
  selected: boolean;
  interactive: boolean;
  onSelect: (slotId: string) => void;
}): React.ReactElement {
  const filled = block.state === "reserved" || block.state === "submitted";
  const name = filled ? block.name?.trim() || CELL_LABEL[block.state] : CELL_LABEL[block.state];
  const mine = filled && block.ownedByViewer === true;
  return (
    <div className="srow2">
      <span className="tm">{block.time}</span>
      <div
        data-slot-preview={block.id}
        className={cx(
          "sl",
          filled && "taken",
          block.state === "reserved" && "reserved",
          block.state === "submitted" && "submitted",
          block.state === "open" && "open",
          block.state === "pending" && "pending",
          selected && "pick",
          mine && "mine",
        )}
        role={interactive ? "button" : undefined}
        tabIndex={interactive ? 0 : undefined}
        aria-pressed={interactive ? selected : undefined}
        aria-label={interactive ? block.time + " " + name + (mine ? " 自分の枠" : "") : undefined}
        onClick={interactive ? () => onSelect(block.id) : undefined}
        onKeyDown={interactive ? (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onSelect(block.id);
          }
        } : undefined}
      >
        <span className="nm">{name}</span>
        {mine ? <span className="t-sm muted" aria-hidden="true">自分の枠</span> : null}
      </div>
    </div>
  );
}

function SlotStatusBoard({
  board,
  stats,
  selected,
  manuallySelected,
  days,
}: {
  board: SlotStatusBoardModel;
  stats: EventSlotsViewModel["stats"];
  selected: SlotStatusBoardSlot | null;
  manuallySelected: boolean;
  days: readonly SlotsDay[];
}): React.ReactElement {
  const groupSlots = selected?.groupKey
    ? board.slots.filter((slot) => slot.groupKey === selected.groupKey)
    : [];
  // CURRENT calculates group position in chronological order. The grid already
  // uses the shared chronological slot-part sorter, whereas board.slots keeps
  // the incoming snapshot order for the default preview. Do not reorder that
  // preview or guess a position for an incomplete/inconsistent group model.
  const groupIds = new Set(groupSlots.map((slot) => slot.id));
  const orderedGroupIds = days.flatMap((day) => day.blocks
    .flatMap((block) => block.kind === "slot" && groupIds.has(block.id) ? [block.id] : []));
  const groupOrderComplete = groupIds.size === groupSlots.length &&
    orderedGroupIds.length === groupSlots.length &&
    new Set(orderedGroupIds).size === groupSlots.length;
  const groupIndex = selected && groupOrderComplete ? orderedGroupIds.indexOf(selected.id) : -1;
  // Match CURRENT SlotStatusBoard: show identity when a display name is present
  // or the slot is owned by this viewer; an X ID alone does not reveal the row.
  const selectedOwner = selected?.displayName?.trim() || null;
  const canShowIdentity = Boolean(selectedOwner) || selected?.ownedByViewer === true;
  const ratio = stats && Number.isFinite(stats.total) && stats.total > 0 && Number.isFinite(stats.ratio) ? clampPercent(stats.ratio) : null;
  const eyebrow = manuallySelected ? "選択中の枠" : selected?.status === "open" ? "次の空き枠" : "枠の詳細";
  return (
    <aside className="ev-slots-board" aria-label="選択した枠の詳細">
      <p className="ev-slots-board-eyebrow">{eyebrow}</p>
      <div className="ev-slots-board-selected" data-status={selected?.status ?? "unknown"} aria-live="polite">
        <strong className="t-num">{selected?.time ?? "–"}</strong>
        {selected?.date ? <span className="t-sm muted">{selected.date}</span> : null}
        <small>{selected ? statusHint(selected.status) : "表示できる枠がありません"}</small>
      </div>

      <dl className="ev-slots-board-slot-details">
        <div><dt>状態</dt><dd>{selected ? statusLabel(selected.status) : "–"}</dd></div>
        <div><dt>枠</dt><dd>{selected?.time ?? "–"}</dd></div>
        {canShowIdentity && selectedOwner ? (
          <div><dt>表示名</dt><dd>{selectedOwner}</dd></div>
        ) : null}
        {canShowIdentity && selected?.reservedXId ? (
          <div>
            <dt>X ID</dt>
            <dd>
              {selected.profileXUserId
                ? <Link href={"/user/" + encodeURIComponent(selected.profileXUserId)}
                    target="_blank" rel="noopener noreferrer">@{selected.reservedXId}</Link>
                : "@" + selected.reservedXId}
            </dd>
          </div>
        ) : null}
        {groupIndex >= 0 ? (
          <div><dt>連続枠</dt><dd>{groupIndex + 1} / {groupSlots.length}</dd></div>
        ) : null}
      </dl>

      <section className="ev-slots-board-summary" aria-label="全体の埋まり状況">
        <div className="ev-slots-board-summary-head">
          <span>全体の埋まり枠</span>
          <strong className="t-num">{stats ? stats.filled + " / " + stats.total : "–"}</strong>
        </div>
        <div className="ev-slots-board-bar" aria-hidden="true">
          <span style={{ width: ratio === null ? "0%" : String(ratio) + "%" }} />
        </div>
        <p className="t-sm muted">{ratio === null ? "全体の集計は確認できません" : String(ratio) + "% 埋まり"}</p>
      </section>

      <dl className="ev-slots-board-event-details">
        <div><dt>イベント</dt><dd>{board.eventTitle}</dd></div>
        <div><dt>形式</dt><dd>{board.slotFormatLabel}</dd></div>
        {board.deadlineLabel ? <div><dt>提出締切</dt><dd>{board.deadlineLabel}</dd></div> : null}
      </dl>

      {board.parts.length > 0 ? (
        <section className="ev-slots-board-parts" aria-label="部ごとの埋まり状況">
          <h2 className="ev-slots-board-section-title">部ごとの埋まり状況</h2>
          {board.parts.map((part) => {
            const partRatio = part.filled === null ? null : ratioPercent(part.filled, part.total);
            return (
              <div className="ev-slots-board-part" key={part.label}>
                <div className="ev-slots-board-part-head">
                  <span>{part.label}</span>
                  <strong className="t-num">{part.filled === null ? "–" : part.filled + " / " + part.total}</strong>
                  <em className="t-num">{partRatio === null ? "–" : String(partRatio) + "%"}</em>
                </div>
                <div className="ev-slots-board-bar" aria-hidden="true">
                  <span style={{ width: partRatio === null ? "0%" : String(partRatio) + "%" }} />
                </div>
              </div>
            );
          })}
        </section>
      ) : null}
      <p className="ev-slots-board-hint t-sm muted">
        枠確保後、投稿期間内に作品を提出してください。未提出の枠は自動解放されます。
      </p>
    </aside>
  );
}

export function EventSlotsView({ model, className }: EventSlotsViewProps): React.ReactElement {
  const { stats, statusBoard } = model;
  const [interactive, setInteractive] = React.useState(false);
  const [selection, setSelection] = React.useState<{ eventId: string; slotId: string } | null>(null);
  React.useEffect(() => setInteractive(true), []);
  const boardSlots = statusBoard?.slots ?? [];
  // CURRENT clears a manual selection when that slot disappears. Also retire
  // it on a committed event change so A -> B -> A cannot resurrect A's pick.
  React.useEffect(() => {
    if (selection && (selection.eventId !== model.eventId ||
        !boardSlots.some((slot) => slot.id === selection.slotId))) {
      setSelection((current) => current === selection ? null : current);
    }
  }, [selection, model.eventId, boardSlots]);
  const selectedByUser = selection?.eventId === model.eventId
    ? boardSlots.find((slot) => slot.id === selection.slotId) ?? null
    : null;
  const nextAvailable = boardSlots.find((slot) => slot.status === "open") ?? null;
  const selected = selectedByUser ?? nextAvailable ?? boardSlots[0] ?? null;
  return (
    <div className={cx("p-root fn-screen", className)} style={sanitizeAccentStyle(model.accentStyle)}>
      <main className="wrap ev-scope ev-slots">
        <Link href={"/event/" + encodeURIComponent(model.eventId)} className="il t-sm muted">
          <ScreenIcon name="arrowLeft" />
          イベント詳細へ
        </Link>
        <div className="wrap-row ev-slots-head">
          <div className="meta-i ev-slots-meta">
            <Badge status={model.statusTone} label={model.statusLabel} />
            {model.entryBadge ? <Badge status={model.entryBadge.tone} label={model.entryBadge.label} /> : null}
            {model.periodLabel ? <span className="t-num">{model.periodLabel}</span> : null}
          </div>
        </div>
        <h1 className="t-display ev-slots-title">{model.title} の枠確保</h1>
        <div className="ev-slots-stats" aria-label="枠の状態">
          <strong className="t-num">
            {stats ? stats.filled : "–"}
            <small>/{stats ? stats.total : "–"}</small>
          </strong>
          <span>埋まり枠</span>
          {stats && Number.isFinite(stats.ratio) ? <em>{clampPercent(stats.ratio)}% 埋まり</em> : null}
        </div>
        {model.live === "unavailable" ? (
          <div className="notice ev-slots-notice" role="status">
            <span className="t-sm">枠の最新状況を取得できませんでした。時間をおいて再読み込みしてください。</span>
          </div>
        ) : null}
        {model.live === "ready" && model.stalePublicNotice ? (
          <div className="notice ev-slots-notice" role="status">
            <span className="t-sm">枠の最新状況を再取得できませんでした。前回取得した枠情報を表示しています。</span>
          </div>
        ) : null}
        {model.live === "ready" && !model.stalePublicNotice && stats === null ? (
          <div className="notice ev-slots-notice" role="status">
            <span className="t-sm">一部の枠情報を取得できないため、埋まり状況の集計を表示していません。</span>
          </div>
        ) : null}

        <div className="ev-slots-layout">
          <div className="ev-slots-main">
            <div className="wrap-row t-sm muted ev-slots-legend" aria-label="枠の凡例">
              <span className="il">空き</span>
              <span className="il">確保済み</span>
              <span className="il">提出済み</span>
            </div>
            <div className="parts" role="region" aria-label="枠の状態">
              {model.days.map((day) => (
                <section key={day.key} className="part">
                  <header>
                    <span className="t-num">{day.label}</span>
                    <span className="t-sm muted t-num">{day.filled ?? "–"}</span>
                  </header>
                  {day.blocks.map((block, i) =>
                    block.kind === "part" ? (
                      <div key={"p" + i} className="plabel">{block.label}</div>
                    ) : block.kind === "gap" ? (
                      <div key={"g" + i} className="pgap">
                        <span>休憩 <span className="t-num">{block.range}</span></span>
                      </div>
                    ) : (
                      <Cell
                        key={block.id}
                        block={block}
                        selected={selected?.id === block.id}
                        interactive={interactive && Boolean(statusBoard)}
                        onSelect={(slotId) => setSelection({ eventId: model.eventId, slotId })}
                      />
                    ),
                  )}
                </section>
              ))}
            </div>
          </div>
          {statusBoard && statusBoard.slots.length > 0 ? (
            <SlotStatusBoard board={statusBoard} stats={stats} selected={selected} manuallySelected={selectedByUser !== null} days={model.days} />
          ) : null}
        </div>
      </main>
    </div>
  );
}
