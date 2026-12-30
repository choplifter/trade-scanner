import { useEffect, useState } from "react";

import { getReleaseImpact } from "../../api/http";
import { getReplayReleaseImpact } from "../../api/replay";
import { leanArrow } from "../../utils/releases";
import { directionRows, gapText, ruleText, signed, sizeText, surpriseText, type ReleaseImpact } from "../../utils/releaseImpact";
import { formatClock } from "../../utils/time";
import { Arrows } from "./Arrows";

const POLL_MS = 30_000;

interface Props {
  symbol: string;
  /** The release moments of the clicked candle, unix seconds. */
  times: number[];
  replayAsOf: string | null;
  besideNews: boolean;
  onClose: () => void;
}

/** A clicked release: forecast, result, and what the same release did to the
 * price before. */
export function ReleasePopover({ symbol, times, replayAsOf, besideNews, onClose }: Props) {
  const [state, setState] = useState<{ key: string; impacts: ReleaseImpact[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const wanted = [...new Set(times)].sort((a, b) => a - b).join();
  const key = `${symbol}:${wanted}:${replayAsOf !== null}`;

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      if (document.hidden) return;
      const get = replayAsOf === null ? getReleaseImpact : getReplayReleaseImpact;
      Promise.all(wanted.split(",").map((t) => get(symbol, Number(t))))
        .then((impacts) => {
          if (cancelled) return;
          setState({ key, impacts });
          setFailed(false);
        })
        .catch(() => {
          if (!cancelled) setFailed(true);
        });
    };
    load();
    // Live, the result arrives while the window is open; a replay loads
    // again with its clock.
    const timer = replayAsOf === null ? window.setInterval(load, POLL_MS) : undefined;
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [symbol, wanted, key, replayAsOf]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const impacts = state?.key === key ? state.impacts : null;
  return (
    <div className={`chart-news-popover${besideNews ? " above" : ""}`} role="dialog" aria-label="Scheduled release">
      <div className="chart-news-popover-header">
        <strong>Release · {formatClock(Number(wanted.split(",")[0]) * 1000)}</strong>
        <button type="button" className="row-action" onClick={onClose} title="Close (Esc)">
          ✕
        </button>
      </div>
      {!impacts && <p className="release-note">{failed ? "Could not load the release." : "Loading…"}</p>}
      {impacts?.map((impact) => (
        <div key={impact.t}>
          {impact.releases.map((r) => (
            <div key={r.label} className="chart-news-story">
              <strong>
                {r.label}
                {r.figure ? ` ${r.figure}` : ""}
              </strong>
              {(r.expected || r.actual || r.previous) && (
                <div className="release-figures">
                  <span>
                    Forecast <strong>{r.expected ?? "–"}</strong>
                  </span>
                  <span>
                    Actual <strong>{r.actual ?? "–"}</strong> {surpriseText(r)}
                    <Arrows text={leanArrow(r.lean)} />
                  </span>
                  <span>
                    Previous <strong>{r.previous ?? "–"}</strong>
                  </span>
                </div>
              )}
              {gapText(r) && <span>{gapText(r)}</span>}
              <span className="release-verdict">
                <Arrows text={ruleText(r, impact.symbol)} />
              </span>
              <span className="release-verdict">{sizeText(r.past, impact)}</span>
              {directionRows(r).map((row) => (
                <span key={row.when}>
                  {row.when}: {row.text}
                </span>
              ))}
            </div>
          ))}
          {impact.since.length > 0 && (
            <div className="chart-news-story">
              <span>
                <strong>{impact.symbol} this time:</strong>{" "}
                {impact.since.map((s) => `${signed(s.move)} after ${s.minutes} min`).join(" · ")}
              </span>
            </div>
          )}
          <p className="release-note">
            Measured on {impact.symbol}: the {impact.minutes} minutes after each earlier release the calendar has
            ({Math.max(0, ...impact.releases.map((r) => r.past.n))} at most). What happened before, not a forecast.
          </p>
        </div>
      ))}
    </div>
  );
}
