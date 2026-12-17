import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { afterCandles, asCandles, once } from "./candlesFirst";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("candles first", () => {
  it("sends at once when no candles are outstanding", async () => {
    const send = vi.fn(async () => 1);
    const answer = afterCandles(send);
    await vi.advanceTimersByTimeAsync(0);
    expect(await answer).toBe(1);
  });

  it("waits for every chart's candles, one asked for just after included, and for failed ones", async () => {
    const send = vi.fn(async () => 1);
    void afterCandles(send);
    let ok = () => {};
    let fail = () => {};
    void asCandles(new Promise<void>((resolve) => (ok = resolve)));
    asCandles(new Promise<void>((_, reject) => (fail = () => reject(new Error("no"))))).catch(() => {});
    ok();
    await vi.advanceTimersByTimeAsync(10);
    expect(send).not.toHaveBeenCalled();
    fail();
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
  });

  it("gives up waiting on candles that never come", async () => {
    let end = () => {};
    void asCandles(new Promise<void>((resolve) => (end = resolve)));
    const send = vi.fn(async () => 1);
    void afterCandles(send);
    await vi.advanceTimersByTimeAsync(4100);
    expect(send).toHaveBeenCalledOnce();
    end();
  });
});

describe("once", () => {
  it("answers twins with one request and asks again later", async () => {
    const send = vi.fn(async () => 1);
    expect(once("a", send)).toBe(once("a", send));
    void once("b", send);
    expect(send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(150);
    void once("a", send);
    expect(send).toHaveBeenCalledTimes(3);
  });
});
