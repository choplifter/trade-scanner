import { useEffect, useState } from "react";

import { getStored, setStored, subscribeRemote } from "../../api/prefs";

/** The backend's app.options.expiry_close: positions whose legs all expire
 * today are closed 15 minutes before the bell (15:45 ET, 12:45 on a half
 * day), so nothing is assigned or exercised. Per account; the server reads
 * this preference, so it works with the dashboard closed. */
export const ZERO_DTE_AUTO_CLOSE_KEY = "options:zeroDteAutoClose";
const DEFAULTS: Record<string, boolean> = { paper: true, live: false };

type Accounts = Record<string, boolean>;

function parse(raw: string | null): Accounts {
  const out = { ...DEFAULTS };
  if (!raw) return out;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    for (const key of Object.keys(out)) if (typeof value[key] === "boolean") out[key] = value[key] as boolean;
  } catch {
    // An unreadable value means the defaults, as on the server.
  }
  return out;
}

export function ZeroDteAutoClose({ account }: { account: string | undefined }) {
  const [accounts, setAccounts] = useState<Accounts>(() => parse(getStored(ZERO_DTE_AUTO_CLOSE_KEY)));
  useEffect(() => subscribeRemote(ZERO_DTE_AUTO_CLOSE_KEY, (raw) => setAccounts(parse(raw))), []);

  // The simulated book is not a broker account; the loop never sees it.
  if (account !== "paper" && account !== "live") return null;
  const on = accounts[account] ?? false;

  const toggle = () => {
    const next = { ...accounts, [account]: !on };
    setAccounts(next);
    setStored(ZERO_DTE_AUTO_CLOSE_KEY, JSON.stringify(next));
  };

  return (
    <label
      className="zero-dte-auto-close"
      title={
        "Closes every position on this account whose legs all expire today, 15 minutes before the close " +
        "(15:45 ET / 21:45 German time; 12:45 ET on a half day), with a marketable limit order -- so no " +
        "short leg is assigned and no long leg exercised into shares. Calendars and diagonals, cash-settled " +
        "indices (SPX, XSP) and long legs worth under 0.05 are left alone. Runs on the server: the dashboard " +
        "does not need to be open."
      }
    >
      <input type="checkbox" checked={on} onChange={toggle} /> Close 0DTE positions at 15:45 ET
      {account === "live" ? " (live account)" : ""}
    </label>
  );
}
