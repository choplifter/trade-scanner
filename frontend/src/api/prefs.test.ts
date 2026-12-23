import { beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "layout:dock:profiles";
let store: Record<string, string>;
let server: Record<string, string>;

const profiles = (names: string[], active: string | null = null) =>
  JSON.stringify({ version: 1, saved: Object.fromEntries(names.map((n) => [n, { from: n }])), active });

beforeEach(() => {
  vi.resetModules();
  store = {};
  server = {};
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store[k] ?? null,
    setItem: (k: string, v: string) => void (store[k] = v),
    removeItem: (k: string) => void delete store[k],
  });
  vi.stubGlobal("window", { setTimeout: (fn: () => void) => (fn(), 0), clearTimeout: () => undefined });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "PUT") server[decodeURIComponent(url.split("/").pop()!)] = JSON.parse(init.body as string);
    return new Response(JSON.stringify({ prefs: server }));
  });
});

describe("named layouts across machines", () => {
  it("reach a browser that has none", async () => {
    server[KEY] = profiles(["Market"], "Market");
    const { hydratePrefs, subscribeRemote } = await import("./prefs");
    const seen = vi.fn();
    subscribeRemote(KEY, seen);

    await hydratePrefs(3);

    expect(seen).toHaveBeenCalledWith(server[KEY], null);
    expect(store[`${KEY}@u3`]).toBe(server[KEY]);
  });

  it("hand over what only this browser had once, then the server wins", async () => {
    server[KEY] = profiles(["Market"]);
    store[`${KEY}@u3`] = profiles(["Mine"]);
    const { hydratePrefs, subscribeRemote } = await import("./prefs");
    const seen = vi.fn();
    subscribeRemote(KEY, seen);

    await hydratePrefs(3);
    await hydratePrefs(3);

    expect(seen.mock.calls.map((c) => c[1])).toEqual([profiles(["Mine"]), null]);
  });

  it("join names from both sides, the server's version first", async () => {
    const { joinProfiles } = await import("../components/layout/dockLayouts");
    const state = (raw: string) => JSON.parse(raw) as Parameters<typeof joinProfiles>[0];
    const own = state(profiles(["Mine", "Market"], "Mine"));
    own.saved.Market = { from: "old" } as never;

    const joined = joinProfiles(state(profiles(["Market"], "Market")), own);

    expect(joined.active).toBe("Market");
    expect(joined.saved).toEqual({ Mine: { from: "Mine" }, Market: { from: "Market" } });
  });
});

describe("screener presets across machines", () => {
  it("keep what only this browser had and hand it up", async () => {
    const key = "screener.presets";
    server[key] = JSON.stringify([{ name: "A", dteMin: "30" }]);
    store[`${key}@u3`] = JSON.stringify([{ name: "A", dteMin: "7" }, { name: "B" }]);
    const { hydratePrefs } = await import("./prefs");
    await import("../components/options/screenerPresets");

    await hydratePrefs(3);

    const joined = [{ name: "A", dteMin: "30" }, { name: "B" }];
    expect(JSON.parse(store[`${key}@u3`])).toEqual(joined);
    expect(JSON.parse(server[key])).toEqual(joined);
  });

  it("follow a deletion made elsewhere once joined", async () => {
    const key = "screener.presets";
    server[key] = JSON.stringify([{ name: "A" }, { name: "B" }]);
    const { hydratePrefs } = await import("./prefs");
    await import("../components/options/screenerPresets");
    await hydratePrefs(3);

    server[key] = JSON.stringify([{ name: "A" }]);
    await hydratePrefs(3);

    expect(JSON.parse(store[`${key}@u3`])).toEqual([{ name: "A" }]);
    expect(JSON.parse(server[key])).toEqual([{ name: "A" }]);
  });
});
