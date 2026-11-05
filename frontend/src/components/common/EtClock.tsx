import { useEffect, useState } from "react";

import { MARKET_TIME_ZONE } from "../../api/settings";

const TIME = new Intl.DateTimeFormat("en-GB", {
  timeZone: MARKET_TIME_ZONE,
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const WEEKDAY = new Intl.DateTimeFormat("en-US", { timeZone: MARKET_TIME_ZONE, weekday: "short" });
const LOCAL = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// What the next change is called on the badge: the event, not the session it
// starts ("close in", not "after hours in").
const CHANGE_LABEL: Record<string, string> = {
  premarket: "premarket in",
  regular: "open in",
  afterhours: "close in",
  closed: "after-hours end in",
};

/** "2h 14m", "14m 05s", "42s" -- seconds only once it is under the hour. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${seconds}s`;
}

/** The exchange's own clock, ticking, with the countdown to the next session
 * change -- the backend's NYSE calendar supplies when that is. */
export function EtClock({ nextChange }: { nextChange: { at: Date; session: string } | null }) {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    // Aligned to the second so the digits change together with the wall clock.
    let interval: ReturnType<typeof setInterval> | undefined;
    const align = setTimeout(() => {
      setNow(new Date());
      interval = setInterval(() => setNow(new Date()), 1000);
    }, 1000 - (Date.now() % 1000));
    return () => {
      clearTimeout(align);
      clearInterval(interval);
    };
  }, []);

  const left = nextChange ? nextChange.at.getTime() - now.getTime() : null;
  const label = nextChange ? (CHANGE_LABEL[nextChange.session] ?? `${nextChange.session} in`) : null;

  return (
    <span
      className="et-clock"
      title={[
        `New York time (${WEEKDAY.format(now)})`,
        `your time ${LOCAL.format(now)}`,
        nextChange ? `${label?.replace(/ in$/, "")} at ${TIME.format(nextChange.at).slice(0, 5)} ET` : null,
      ]
        .filter(Boolean)
        .join(" · ")}
    >
      <strong>{TIME.format(now)}</strong> ET
      {left != null && left > 0 && (
        <span className="et-clock-countdown">
          {" · "}
          {label} {formatCountdown(left)}
        </span>
      )}
    </span>
  );
}
