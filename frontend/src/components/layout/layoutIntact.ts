import type { SerializedDockview } from "dockview-react";

/** Whether a stored arrangement still shows its panels. A panel component
 * that throws while a layout is restored leaves the dock with groups that
 * lost their tabs: the panels are still listed, no group holds them, and the
 * dashboard comes up blank. Such a state must neither be kept nor restored. */
export function layoutIntact(layout: SerializedDockview | null | undefined): layout is SerializedDockview {
  if (!layout?.panels || !layout.grid) return false;
  const shown = new Set<string>();
  // Groups sit in the grid, floating or in windows of their own.
  const collect = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "views" && Array.isArray(value)) value.forEach((id) => shown.add(String(id)));
      else collect(value);
    }
  };
  collect({ ...layout, panels: null });
  const ids = Object.keys(layout.panels);
  return ids.length > 0 && ids.every((id) => shown.has(id));
}
