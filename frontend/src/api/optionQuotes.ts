import type { LiveQuote } from "../utils/liveQuote";

/** Live bid/ask of the option contracts on screen: the chain's visible
 * strikes and the ticket's legs. Kept outside React so that a quote
 * re-renders the cells of its own contract and nothing else.
 *
 * The socket hands itself over (api/ws.ts) rather than being imported: that
 * import opens the connections, and the components reading quotes from here
 * are also loaded by tests without a browser. */

interface QuoteLine {
  setChainContracts: (symbols: string[]) => void;
}

let line: QuoteLine | null = null;

const quotes = new Map<string, LiveQuote>();
const listeners = new Map<string, Set<() => void>>();
const wants = new Map<object, readonly string[]>();
let timer: number | null = null;

/** Scrolling, or a chain being refreshed, changes the set several times in
 * a row; only where it settles is asked for. */
const SETTLE_MS = 150;

function notify(symbol: string) {
  listeners.get(symbol)?.forEach((fn) => fn());
}

function forget(keep: ReadonlySet<string>) {
  for (const symbol of [...quotes.keys()]) {
    if (keep.has(symbol)) continue;
    quotes.delete(symbol);
    notify(symbol);
  }
}

function settle() {
  timer = null;
  // The ticket's few legs first: the server cuts the end off at its cap.
  const all = new Set([...wants.values()].sort((a, b) => a.length - b.length).flat());
  // A contract nobody follows any more would only keep an ageing price.
  forget(all);
  line?.setChainContracts([...all]);
}

function schedule() {
  if (timer === null) timer = window.setTimeout(settle, SETTLE_MS);
}

/** Follow these contracts under `owner`, replacing what it followed. */
export function followQuotes(owner: object, symbols: readonly string[]): void {
  if (symbols.length) wants.set(owner, symbols);
  else wants.delete(owner);
  schedule();
}

export function getLiveQuote(symbol: string | null): LiveQuote | null {
  return symbol ? (quotes.get(symbol) ?? null) : null;
}

export function subscribeLiveQuote(symbol: string, fn: () => void): () => void {
  let set = listeners.get(symbol);
  if (!set) listeners.set(symbol, (set = new Set()));
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0 && listeners.get(symbol) === set) listeners.delete(symbol);
  };
}

export function connectQuotes(to: QuoteLine): void {
  line = to;
  if (wants.size) schedule();
}

export function takeQuotes(batch: Record<string, [number | null, number | null, string]>): void {
  for (const [symbol, [bid, ask, t]] of Object.entries(batch)) {
    quotes.set(symbol, { bid, ask, at: Date.parse(t) });
    notify(symbol);
  }
}

/** Without the line every price held is one that stopped moving. */
export function dropQuotes(): void {
  forget(new Set());
}
