import { createContext, useCallback, useContext, useMemo, useState } from "react";
import type { ReactNode } from "react";

/** What the Options widget wants drawn on the chart for the selected
 * symbol: the strikes of the spread being built or held. Kept in its own context, like IndicativeLevels
 * in useTrading, so nothing that changes per poll tick has to pass through
 * App.tsx's widgets memo (which would remount the chart). */
export interface SpreadLevels {
  symbol: string;
  strikes: { label: string; price: number; role: "long" | "short" }[];
}

/** A stop or target of an option position on its underlying's price: a line
 * on that underlying's charts, dragged there. */
export interface ExitLine {
  /** The same line published twice (the Options widget and the Open spreads
   * panel both know the armed ones) is drawn once. */
  id: string;
  symbol: string;
  price: number;
  title: string;
  role: "stop" | "target" | null;
  /** Moves it. Resolves to why it was refused, null when it moved. */
  onDrag: (price: number) => Promise<string | null>;
}

interface SpreadLevelsValue {
  levels: SpreadLevels | null;
  setLevels: (levels: SpreadLevels | null) => void;
  exits: ExitLine[];
  /** One publisher's lines, replacing its earlier ones. */
  setExits: (source: string, lines: ExitLine[]) => void;
}

const SpreadLevelsContext = createContext<SpreadLevelsValue | null>(null);

export function SpreadLevelsProvider({ children }: { children: ReactNode }) {
  const [levels, setLevels] = useState<SpreadLevels | null>(null);
  const [bySource, setBySource] = useState<Record<string, ExitLine[]>>({});
  const setExits = useCallback((source: string, lines: ExitLine[]) => {
    setBySource((cur) => ((cur[source]?.length ?? 0) === 0 && lines.length === 0 ? cur : { ...cur, [source]: lines }));
  }, []);
  const exits = useMemo(
    () => [...new Map(Object.values(bySource).flat().map((line) => [line.id, line])).values()],
    [bySource],
  );
  const value = useMemo(() => ({ levels, setLevels, exits, setExits }), [levels, exits, setExits]);
  return <SpreadLevelsContext.Provider value={value}>{children}</SpreadLevelsContext.Provider>;
}

export function useSpreadLevelsContext(): SpreadLevelsValue {
  const value = useContext(SpreadLevelsContext);
  if (!value) throw new Error("useSpreadLevelsContext must be used within a SpreadLevelsProvider");
  return value;
}
