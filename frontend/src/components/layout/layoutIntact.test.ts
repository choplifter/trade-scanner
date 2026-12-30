import type { SerializedDockview } from "dockview-react";
import { expect, it } from "vitest";

import { layoutIntact } from "./layoutIntact";

const leaf = (...views: string[]) => ({ type: "leaf", data: { views, activeView: views[0], id: "1" }, size: 1 });
const layout = (panels: string[], groups: unknown[], more = {}) =>
  ({
    grid: { root: { type: "branch", data: [{ type: "branch", data: groups }] }, width: 1, height: 1, orientation: "VERTICAL" },
    panels: Object.fromEntries(panels.map((id) => [id, { id }])),
    ...more,
  }) as unknown as SerializedDockview;

it("accepts an arrangement whose panels all sit in a group", () => {
  expect(layoutIntact(layout(["a", "b", "c"], [leaf("a"), leaf("b", "c")]))).toBe(true);
  expect(layoutIntact(layout(["a", "b"], [leaf("a")], { floatingGroups: [{ data: { views: ["b"], id: "2" } }] }))).toBe(true);
});

it("turns down one whose groups lost their panels, and an empty one", () => {
  expect(layoutIntact(layout(["a", "b"], [leaf(), leaf()]))).toBe(false);
  expect(layoutIntact(layout(["a", "b"], [leaf("a"), leaf()]))).toBe(false);
  expect(layoutIntact(layout([], [leaf()]))).toBe(false);
  expect(layoutIntact(null)).toBe(false);
});
