import { useEffect, useMemo, useState } from "react";

import { getSymbolStrat, type StratFramesResponse } from "../../api/http";
import { useChartPalette } from "../../hooks/useSettings";
import { chartSymbolOf } from "../../utils/occ";
import { STRAT_INSIDE_COLOR, STRAT_OUTSIDE_COLOR, type StratType } from "../../utils/strat";
import { continuity, frameRows, NEAR_TRIGGER, type FrameTrigger } from "../../utils/stratMtf";

/** How often the table re-reads the frames. The coarse ones come from a
 * three-minute server cache; the price that colours them is the 15m's. */
const POLL_MS = 30_000;

const FRAME_LABEL: Record<string, string> = { "15m": "15m", "1h": "1h", "4h": "4h", D: "Day", W: "Week", M: "Month" };

interface StratMtfPanelProps {
  symbol: string | null;
}

/**
 * The Strat across timeframes for the dashboard's symbol: each frame's
 * forming candle numbered against the one before it, green or red against
 * its open, and full timeframe continuity when they all agree.
 */
export function StratMtfPanel({ symbol }: StratMtfPanelProps) {
  const underlying = symbol ? chartSymbolOf(symbol) : null;
  const [data, setData] = useState<StratFramesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { palette } = useChartPalette();

  useEffect(() => {
    setData(null);
    setError(null);
    if (!underlying) return;
    let cancelled = false;
    const load = () =>
      getSymbolStrat(underlying)
        .then((res) => {
          if (!cancelled) {
            setData(res);
            setError(null);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(String(err));
        });
    void load();
    const id = window.setInterval(() => {
      if (!document.hidden) void load();
    }, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [underlying]);

  const { rows, price } = useMemo(() => frameRows(data?.frames ?? []), [data]);
  const ftfc = continuity(rows);
  const typeColor = (t: StratType | null) =>
    t === "1" ? STRAT_INSIDE_COLOR : t === "3" ? STRAT_OUTSIDE_COLOR : t === "2U" ? palette.up : t === "2D" ? palette.down : undefined;
  const fmt = (v: number | null) => (v == null ? "—" : v.toFixed(2));
  const triggerLine = (t: FrameTrigger) => {
    const near = !t.triggered && t.distRange <= NEAR_TRIGGER;
    const color = t.dir === "up" ? palette.up : palette.down;
    return (
      <div
        key={t.dir}
        className={`strat-trigger${t.triggered ? " strat-trigger-hit" : ""}${near ? " strat-trigger-near" : ""}`}
        title={
          (t.name ? `${t.name} ${t.reversal ? "reversal" : "continuation"}` : `A plain 2${t.dir === "up" ? "U" : "D"}`) +
          (t.dir === "up" ? " above the previous high " : " below the previous low ") +
          fmt(t.level) +
          (t.triggered
            ? " -- triggered: the forming candle has traded through it."
            : ` -- ${t.distPct.toFixed(2)} % away, ${Math.round(t.distRange * 100)} % of the previous candle's range.` +
              (near ? " Close." : ""))
        }
      >
        <span className="strat-trigger-name" style={{ color }}>
          {t.dir === "up" ? "▲" : "▼"} {t.name ?? (t.dir === "up" ? "2U" : "2D")}
        </span>
        <span className="strat-trigger-level">{fmt(t.level)}</span>
        <span className="strat-trigger-dist">{t.triggered ? "✓ triggered" : `${t.distPct.toFixed(2)} %`}</span>
      </div>
    );
  };

  return (
    <div className="widget strat-mtf">
      <div className="widget-header">
        <h2>Strat MTF{underlying ? ` · ${underlying}` : ""}</h2>
        {ftfc && (
          <span
            className="strat-ftfc"
            style={{ color: ftfc === "up" ? palette.up : palette.down }}
            title="Full timeframe continuity: the price is on the same side of the open on every timeframe below"
          >
            FTFC {ftfc === "up" ? "▲" : "▼"}
          </span>
        )}
      </div>
      {!underlying ? (
        <div className="widget-empty">Select a symbol to see its Strat numbers on every timeframe.</div>
      ) : error && !data ? (
        <div className="widget-error">{error}</div>
      ) : !data ? (
        <div className="widget-empty">Loading {underlying}…</div>
      ) : (
        <table className="strat-mtf-table">
          <thead>
            <tr>
              <th>TF</th>
              <th title="The forming candle, numbered against the candle before it">Now</th>
              <th title="The candle before, numbered against its own predecessor">Prev</th>
              <th title="Green: the price is at or above this timeframe's open. Red: below.">vs open</th>
              <th title="What the forming candle completes by breaking the previous candle's high (▲) or low (▼): the setup, the level, and how far the price still has to go. Highlighted when it is within 20 % of the previous candle's range.">
                Setup · trigger · distance
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>{FRAME_LABEL[r.key] ?? r.key}</td>
                <td className="strat-mtf-type" style={{ color: typeColor(r.type) }}>
                  {r.type ?? "—"}
                </td>
                <td className="strat-mtf-type" style={{ color: typeColor(r.prevType) }}>
                  {r.prevType ?? "—"}
                </td>
                <td style={{ color: r.green == null ? undefined : r.green ? palette.up : palette.down }}>
                  {r.green == null ? "—" : `${r.green ? "▲" : "▼"} ${fmt(r.open)}`}
                </td>
                <td className="strat-mtf-triggers">{r.triggers.length ? r.triggers.map(triggerLine) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {price != null && <div className="strat-mtf-foot">Price {price.toFixed(2)} · refreshes every 30 s</div>}
    </div>
  );
}
