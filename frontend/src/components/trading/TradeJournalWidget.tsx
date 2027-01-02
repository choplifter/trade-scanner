import { Fragment, useState } from "react";

import { useJournal } from "../../hooks/useJournal";
import { useSettings } from "../../hooks/useSettings";
import { isPackage, replayMark, type JournalRow } from "../../utils/journalRows";
import { netLabel, strategyName, strikesLabel } from "../../utils/spreadLabels";
import { dayKey, formatDayMonth } from "../../utils/time";
import { modeBadge } from "../../api/tradingMode";
import { useTradingMode } from "../../hooks/useTradingMode";
import type { ChartFocus } from "../../types/screener";
import { formatPrice } from "../../utils/format";
import { signedNumber, tradeTime } from "./TradingWidget";
import { TradeStats } from "./TradeStats";
import { formatLeg } from "../../utils/occ";
import type { JournalEntry } from "../../types/journal";

/** Beside the close, which for a replayed trade is the replayed clock. */
function ReplayBadge({ trade }: { trade: JournalRow }) {
  const mark = replayMark(trade);
  if (!mark) return null;
  const made = formatDayMonth(mark.madeAt);
  return (
    <span className="journal-replay" title={`History replay of ${formatDayMonth(mark.replayed)}, traded on ${made} -- the start date goes by the day you traded`}>
      Replay · {made}
    </span>
  );
}

/** Same intraday-vs-daily heuristic ScreenBacktestPanel uses for a backtest
 * pick's timeframeKey: a trade that opened and closed the same day needs an
 * intraday chart to see both arrows on, a multi-day swing is lost on one. */
function focusFor(trade: JournalRow): ChartFocus {
  const entryTime = Math.floor(new Date(trade.opened_at).getTime() / 1000);
  const exitTime = Math.floor(new Date(trade.closed_at).getTime() / 1000);
  return {
    // A spread has no chart of its own; its underlying shows the trade.
    symbol: isPackage(trade) ? trade.spread.underlying : trade.symbol,
    time: entryTime,
    timeframeKey: exitTime - entryTime < 24 * 60 * 60 ? "5m" : "1D",
    trade: { exitTime, won: trade.pnl >= 0 },
  };
}

const STARS = [1, 2, 3, 4, 5];

export interface Draft {
  note: string;
  rating: number | null;
  tags: string[];
}

function draftFrom(entry: JournalEntry | null | undefined): Draft {
  return {
    note: entry?.note ?? "",
    rating: entry?.rating ?? null,
    tags: entry?.tags ?? [],
  };
}

export function StarRating({ value, onChange }: { value: number | null; onChange: (next: number | null) => void }) {
  return (
    <span className="journal-stars">
      {STARS.map((n) => (
        <button
          key={n}
          type="button"
          className="journal-star"
          aria-pressed={value !== null && n <= value}
          onClick={() => onChange(value === n ? null : n)}
          title={`${n} star${n === 1 ? "" : "s"}`}
        >
          {value !== null && n <= value ? "★" : "☆"}
        </button>
      ))}
    </span>
  );
}

function TagChips({ tags, onChange }: { tags: string[]; onChange: (next: string[]) => void }) {
  const [draft, setDraft] = useState("");

  function addTag() {
    const tag = draft.trim();
    if (tag && !tags.includes(tag) && tags.length < 10) onChange([...tags, tag]);
    setDraft("");
  }

  return (
    <div className="journal-tags">
      {tags.map((tag) => (
        <span key={tag} className="journal-tag-chip">
          {tag}
          <button type="button" onClick={() => onChange(tags.filter((t) => t !== tag))} title={`Remove ${tag}`}>
            ×
          </button>
        </span>
      ))}
      <input
        type="text"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            addTag();
          }
        }}
        onBlur={addTag}
        placeholder="Add tag…"
        maxLength={30}
      />
    </div>
  );
}

/** Note, 1-5 rating and tags for one journal entry -- a stock trade's, or
 * a closed option spread's (ClosedSpreadsTab), keyed by whatever id the
 * caller saves it under. */
export function JournalEditor({
  entry,
  onSave,
  onCancel,
}: {
  entry: JournalEntry | null | undefined;
  onSave: (draft: Draft) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => draftFrom(entry));
  const [saving, setSaving] = useState(false);

  return (
    <div className="journal-editor">
      <textarea
        className="journal-note-input"
        value={draft.note}
        onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value }))}
        placeholder="What was the plan? What actually happened?"
        maxLength={2000}
        rows={4}
      />
      <div className="journal-editor-row">
        <StarRating value={draft.rating} onChange={(rating) => setDraft((d) => ({ ...d, rating }))} />
        <TagChips tags={draft.tags} onChange={(tags) => setDraft((d) => ({ ...d, tags }))} />
      </div>
      <div className="journal-editor-actions">
        <button type="button" className="timeframe-button" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
        <button
          type="button"
          className="timeframe-button"
          aria-pressed
          disabled={saving}
          onClick={async () => {
            setSaving(true);
            try {
              await onSave(draft);
            } finally {
              setSaving(false);
            }
          }}
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}

/**
 * Notes on closed trades -- free text, a 1-5 self-rating, and freeform tags
 * per trade. See backend app.trading.journal_store. Sourced from the same
 * trade list TradingWidget's Trades tab shows (useJournal -> getTrades()),
 * which is already trading-mode-aware: only Simulation Mode's trades are
 * actually this user's own (SimStore is per-user), so the header surfaces
 * the current mode and a hint appears when journaling the shared real
 * account's history instead. Clicking a row also loads that trade's chart,
 * scrolled to show it with Entry/Exit arrows (see ChartFocus's `trade`
 * field, CandleChart's focusTrade prop).
 *
 * "Resetting" the journal is a start date and a hide per trade, never a
 * delete: the trade record is re-read from the broker, and the rest of the
 * app calculates with it. Both leave the list and the statistics alike.
 */
export function TradeJournalWidget({ onSelectPick }: { onSelectPick: (focus: ChartFocus) => void }) {
  const { rows: all, loading, error, saveEntry, setHidden } = useJournal();
  const { mode } = useTradingMode();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [hideError, setHideError] = useState<string | null>(null);
  const [{ journalStart }, updateSettings] = useSettings();
  const start = journalStart[mode];
  const setStart = (day: string | null) => updateSettings({ journalStart: { ...journalStart, [mode]: day } });
  const since = start ? all.filter((t) => dayKey(t.madeAt) >= start) : all;
  const counted = since.filter((t) => !t.hidden);
  const rows = showHidden ? since : counted;
  const hiddenCount = since.length - counted.length;
  const today = dayKey(new Date());

  const toggleHidden = (trade: JournalRow) => {
    setHideError(null);
    setHidden(trade.id, !trade.hidden).catch((err: unknown) => setHideError(err instanceof Error ? err.message : String(err)));
  };

  const { className: badgeClass, label: badgeLabel } = modeBadge(mode);

  return (
    <div className="widget trade-journal-widget">
      <div className="widget-header">
        <h2>Trading Journal</h2>
        <span className={`trading-mode-badge ${badgeClass}`}>{badgeLabel}</span>
      </div>
      <div className="widget-body">
        {mode !== "simulation" && (
          <p className="journal-mode-hint">
            Journaling the shared account's trade history -- these trades aren't personal to your
            login. Switch to Simulation Mode for a trade history that's only yours.
          </p>
        )}
        {all.length > 0 && (
          <div className="journal-range">
            <label title="The journal and its statistics start on this day. Nothing is deleted. Replayed trades count from the day you made them.">
              From <input type="date" value={start ?? ""} max={today} onChange={(e) => setStart(e.target.value || null)} />
            </label>
            {start !== today && (
              <button type="button" className="timeframe-button" onClick={() => setStart(today)} title="Show only trades from today on. Nothing is deleted.">
                Start fresh today
              </button>
            )}
            {start && (
              <button type="button" className="timeframe-button" onClick={() => setStart(null)}>
                Show all
              </button>
            )}
            {hiddenCount > 0 && (
              <label title="Hidden trades are left out of the statistics either way.">
                <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> show {hiddenCount} hidden
              </label>
            )}
            <span className="order-hint">
              {counted.length} of {all.length} trades
            </span>
          </div>
        )}
        {hideError && <p className="order-rejection">{hideError}</p>}
        {counted.length > 0 && <TradeStats trades={counted} />}
        {loading && all.length === 0 ? (
          <div className="widget-empty">Loading…</div>
        ) : error ? (
          <div className="widget-empty">{error}</div>
        ) : rows.length === 0 ? (
          <div className="widget-empty">
            {all.length === 0
              ? "No closed trades to journal yet."
              : hiddenCount > 0
                ? "Every trade in this period is hidden."
                : "No trade closed since the start date yet."}
          </div>
        ) : (
          <table className="performance-table">
            <thead>
              <tr>
                <th>Closed</th>
                <th>Symbol</th>
                <th>Side</th>
                <th>P&amp;L</th>
                <th>R</th>
                <th>Rating</th>
                <th>Tags</th>
                <th>Note</th>
                <th aria-label="Hide" />
              </tr>
            </thead>
            <tbody>
              {rows.map((trade) => {
                const pnl = signedNumber(trade.pnl, 2);
                const r = signedNumber(trade.r_multiple, 2, "R");
                const isEditing = editingId === trade.id;
                return (
                  <Fragment key={trade.id}>
                    <tr
                      aria-selected={isEditing}
                      className={trade.hidden ? "journal-hidden" : undefined}
                      onClick={() => {
                        setEditingId(isEditing ? null : trade.id);
                        onSelectPick(focusFor(trade));
                      }}
                      title={
                        isPackage(trade)
                          ? `Entry ${netLabel(trade.spread.entry_net)} · ${trade.spread.outcome} -- click for the legs and the chart`
                          : `Entry ${formatPrice(trade.entry_avg)} · Exit ${formatPrice(trade.exit_avg)} -- click to load the chart`
                      }
                    >
                      <td>
                        {tradeTime(trade.closed_at)}
                        <ReplayBadge trade={trade} />
                      </td>
                      {isPackage(trade) ? (
                        <>
                          <td className="symbol-cell">
                            {trade.spread.underlying} {strategyName(trade.spread.strategy)} {strikesLabel(trade.spread)}
                          </td>
                          <td>{trade.spread.entry_net < 0 ? "credit" : "debit"}</td>
                        </>
                      ) : (
                        <>
                          <td className="symbol-cell" title={trade.symbol}>{formatLeg(trade.symbol)}</td>
                          <td>{trade.side}</td>
                        </>
                      )}
                      <td className={pnl.cls}>{pnl.text}</td>
                      <td className={r.cls}>{r.text}</td>
                      <td>{trade.journal?.rating ? "★".repeat(trade.journal.rating) : "—"}</td>
                      <td className="journal-tags-preview">{trade.journal?.tags.join(", ") || "—"}</td>
                      <td className="journal-note-preview">{trade.journal?.note || "—"}</td>
                      <td>
                        <button
                          type="button"
                          className="row-action"
                          title={trade.hidden ? "Put it back into the journal and its statistics" : "Take it out of the journal and its statistics. Nothing is deleted."}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleHidden(trade);
                          }}
                        >
                          {trade.hidden ? "Unhide" : "Hide"}
                        </button>
                      </td>
                    </tr>
                    {isEditing && (
                      <tr>
                        <td colSpan={9}>
                          {isPackage(trade) && (
                            <ul className="spread-legs">
                              {trade.spread.legs.map((l) => {
                                const legPnl = signedNumber(l.pnl, 2);
                                return (
                                  <li key={l.trade_id}>
                                    {l.side === "short" ? "Sold" : "Bought"} {l.qty} × {formatLeg(l.symbol)} @ {formatPrice(l.entry)} → {formatPrice(l.exit)} · {l.outcome}{" "}
                                    · <span className={legPnl.cls}>{legPnl.text}</span>
                                  </li>
                                );
                              })}
                            </ul>
                          )}
                          <JournalEditor
                            entry={trade.journal}
                            onCancel={() => setEditingId(null)}
                            onSave={async (draft) => {
                              await saveEntry(trade.id, draft);
                              setEditingId(null);
                            }}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
