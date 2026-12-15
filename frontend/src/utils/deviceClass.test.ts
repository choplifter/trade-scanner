import { describe, expect, it } from "vitest";

import { detectDeviceClass, layoutKey } from "./deviceClass";

describe("detectDeviceClass", () => {
  it("takes an iPad Air 13 either way round for a tablet", () => {
    expect(detectDeviceClass(true, 1024, 1366)).toBe("tablet");
    expect(detectDeviceClass(true, 1366, 1024)).toBe("tablet");
  });

  it("keeps a mouse-driven screen on the desktop, however small", () => {
    expect(detectDeviceClass(false, 1280, 800)).toBe("desktop");
  });

  it("keeps a large touch monitor on the desktop", () => {
    expect(detectDeviceClass(true, 2560, 1440)).toBe("desktop");
  });
});

describe("layoutKey", () => {
  it("leaves the desktop's keys as they were and gives a tablet its own", () => {
    expect(layoutKey("layout:dock", "desktop")).toBe("layout:dock");
    expect(layoutKey("layout:dock", "tablet")).toBe("layout:dock:tablet");
  });
});
