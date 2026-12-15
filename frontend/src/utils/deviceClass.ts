/**
 * Which kind of screen the dashboard is on: the desktop it was laid out
 * for, or a tablet (an iPad: a touch screen no wider than about 1400 CSS
 * pixels either way round).
 *
 * The layouts are kept per kind (see layoutKey): one arrangement synced
 * between a 2560-pixel monitor and a 1366-pixel iPad squeezed the desktop's
 * widths onto the iPad, and every change made on the iPad overwrote the
 * desktop's.
 *
 * `?device=tablet` or `?device=desktop` in the address pins the kind for
 * this browser (stored, not synced); `?device=auto` goes back to detecting
 * it. For trying the tablet layout on a desktop, and for an iPad whose
 * detection is wrong.
 */

export type DeviceClass = "desktop" | "tablet";

const OVERRIDE_KEY = "device:class";
/** The longest side of an iPad Pro 13" in CSS pixels, with a little room. */
const TABLET_MAX_SIDE = 1400;

function readOverride(): DeviceClass | null {
  try {
    const param = new URLSearchParams(window.location.search).get("device");
    if (param === "tablet" || param === "desktop") localStorage.setItem(OVERRIDE_KEY, param);
    else if (param === "auto") localStorage.removeItem(OVERRIDE_KEY);
    const stored = localStorage.getItem(OVERRIDE_KEY);
    return stored === "tablet" || stored === "desktop" ? stored : null;
  } catch {
    return null;
  }
}

/** Touch as the primary pointer on a screen no bigger than a large iPad. */
export function detectDeviceClass(coarsePointer: boolean, screenWidth: number, screenHeight: number): DeviceClass {
  return coarsePointer && Math.max(screenWidth, screenHeight) <= TABLET_MAX_SIDE ? "tablet" : "desktop";
}

function currentDeviceClass(): DeviceClass {
  if (typeof window === "undefined") return "desktop";
  const pinned = readOverride();
  if (pinned) return pinned;
  const coarse = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  return detectDeviceClass(coarse, window.screen?.width ?? 0, window.screen?.height ?? 0);
}

/** Decided once per page load: switching layouts under a running dock
 * would be worse than waiting for a reload. */
export const DEVICE_CLASS: DeviceClass = currentDeviceClass();

if (typeof document !== "undefined") document.documentElement.dataset.device = DEVICE_CLASS;

/** The storage key of a layout for this kind of screen: the desktop keeps
 * the plain key it always had, a tablet gets its own. */
export function layoutKey(base: string, device: DeviceClass = DEVICE_CLASS): string {
  return device === "tablet" ? `${base}:tablet` : base;
}
