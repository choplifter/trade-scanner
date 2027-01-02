import { describe, expect, it } from "vitest";

import type { JournalEntry } from "../types/journal";
import type { ClosedSpread } from "../types/options";
import type { Trade } from "../types/trading";
import { isPackage, journalRows, replayMark, tradesSignature } from "./journalRows";

const trade = (id: string, symbol: string, closed: string, extra: Partial<Trade> = {}) =>
  ({ id, symbol, side: "long", opened_at: "2026-12-01T15:00:00Z", closed_at: closed, pnl: 10, r_multiple: 1, ...extra }) as Trade;
const spread = (id: string, legs: [string, string][], pnl: number, closed: string) =>
  ({
    id,
    pnl,
    expiry: "2026-12-04",
    opened_at: "2026-12-01T15:00:00Z",
    closed_at: closed,
    legs: legs.map(([trade_id, symbol]) => ({ trade_id, symbol, expiry: "2026-12-04" })),
  }) as ClosedSpread;
const note = (trade_id: string) => ({ trade_id, note: "x", rating: null, tags: [], updated_at: "" }) as JournalEntry;

const P1 = "QQQ261204P00650000";
const P2 = "QQQ261204P00655000";
const trades = [trade("a", P1, "2026-12-02T15:00:00Z"), trade("b", P2, "2026-12-03T15:00:00Z"), trade("s", "SPY", "2026-12-02T18:00:00Z")];
const pair = spread("spread:a", [["a", P1], ["b", P2]], 42, "2026-12-03T15:00:00Z");

describe("journalRows", () => {
  it("folds a spread's legs into one row with its own result", () => {
    const rows = journalRows(trades, [pair], {}, new Set());
    expect(rows.map((r) => r.id)).toEqual(["spread:a", "s"]);
    expect(rows[0]).toMatchObject({ pnl: 42, r_multiple: null, closed_at: "2026-12-03T15:00:00Z" });
    expect(rows.map(isPackage)).toEqual([true, false]);
  });
  it("finds a note written on a leg, and prefers the spread's own", () => {
    expect(journalRows(trades, [pair], { b: note("b") }, new Set())[0].journal?.trade_id).toBe("b");
    const both = { b: note("b"), "spread:a": note("spread:a") };
    expect(journalRows(trades, [pair], both, new Set())[0].journal?.trade_id).toBe("spread:a");
  });
  it("marks what is hidden and keeps every trade when no spreads came", () => {
    const rows = journalRows(trades, [], {}, new Set(["s"]));
    expect(rows.map((r) => [r.id, r.hidden])).toEqual([["b", false], ["s", true], ["a", false]]);
  });
  it("dates a replayed trade by when it was made, not the replayed day", () => {
    const replayed = trade("r", "QQQ", "2026-07-02T15:00:00Z", { recorded_at: "2027-01-02T10:00:00Z" });
    expect(journalRows([replayed], [], {}, new Set())[0].madeAt).toBe("2027-01-02T10:00:00Z");
  });
  it("marks a replayed trade, a spread of them too, and no other", () => {
    const at = { replay_as_of: "2026-05-05T14:30:00Z", recorded_at: "2027-01-02T10:00:00Z" };
    const legs = [trade("a", P1, "2026-05-05T15:00:00Z", at), trade("b", P2, "2026-05-05T15:00:00Z", at)];
    const mark = { replayed: at.replay_as_of, madeAt: at.recorded_at };
    expect(replayMark(journalRows(legs, [pair], {}, new Set())[0])).toEqual(mark);
    expect(replayMark(journalRows([trades[2]], [], {}, new Set())[0])).toBeNull();
  });
  it("tells a load with a new or corrected trade from the same one again", () => {
    expect(tradesSignature([...trades])).toBe(tradesSignature(trades));
    expect(tradesSignature(trades.slice(1))).not.toBe(tradesSignature(trades));
    expect(tradesSignature([{ ...trades[0], pnl: 11 }, ...trades.slice(1)])).not.toBe(tradesSignature(trades));
  });
});
