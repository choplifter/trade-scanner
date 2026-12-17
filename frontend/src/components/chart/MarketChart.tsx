import { useCallback, useContext, useEffect, useState } from "react";

import { chartSymbolOf } from "../../utils/occ";
import { loadMarketChart, saveMarketChart } from "../../utils/marketCharts";
import { DockPanelApiContext } from "../layout/dockShared";
import { ChartWidget } from "./ChartWidget";

/** One of the Market screen's six charts (dock panels market_1..6). Each
 * has its own symbol and does not follow the dashboard's selection; type
 * or drop another one to change it, and it stays. */
export function MarketChart({ slot }: { slot: number }) {
  const panel = useContext(DockPanelApiContext);
  const [initial] = useState(() => loadMarketChart(slot));
  const [symbol, setSymbol] = useState(initial.symbol);

  useEffect(() => {
    panel?.setTitle(chartSymbolOf(symbol));
  }, [panel, symbol]);

  const onSelectSymbol = useCallback(
    (next: string) => {
      const clean = next.trim().toUpperCase();
      if (!clean) return;
      setSymbol(clean);
      saveMarketChart(slot, { symbol: clean });
    },
    [slot],
  );
  const onTimeframeChange = useCallback((timeframe: string) => saveMarketChart(slot, { timeframe }), [slot]);

  return (
    <div className="chart-copy">
      <ChartWidget
        symbol={symbol}
        onSelectSymbol={onSelectSymbol}
        pinned
        initialTimeframe={initial.timeframe}
        onTimeframeChange={onTimeframeChange}
        chartId={`market_${slot + 1}`}
      />
    </div>
  );
}
