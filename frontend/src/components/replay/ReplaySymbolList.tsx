import type { ScannerRow } from "../../types/alpaca";
import { formatPct, formatPrice, formatVolume } from "../../utils/format";

interface ReplaySymbolListProps {
  symbols: string[];
  /** As of the replay clock; a symbol without a row has not traded yet that day. */
  rows: ScannerRow[];
  selectedSymbol: string | null;
  onSelectSymbol: (symbol: string) => void;
}

/** The symbols a replay was started with, in the order typed. */
export function ReplaySymbolList({ symbols, rows, selectedSymbol, onSelectSymbol }: ReplaySymbolListProps) {
  const bySymbol = new Map(rows.map((r) => [r.symbol, r]));
  return (
    <table className="scanner-table">
      <thead>
        <tr>
          <th>Symbol</th>
          <th>Last</th>
          <th title="Against the previous close">% Chg</th>
          <th title="Traded that day up to the replay clock">Volume</th>
        </tr>
      </thead>
      <tbody>
        {symbols.map((symbol) => {
          const row = bySymbol.get(symbol);
          return (
            <tr key={symbol} aria-selected={symbol === selectedSymbol} onClick={() => onSelectSymbol(symbol)}>
              <td className="symbol-cell">{symbol}</td>
              <td>{row ? formatPrice(row.last_price) : "—"}</td>
              <td className={row ? (row.pct_change > 0 ? "delta-up" : row.pct_change < 0 ? "delta-down" : undefined) : undefined}>
                {row ? formatPct(row.pct_change) : "—"}
              </td>
              <td>{row ? formatVolume(row.volume_today) : "—"}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
