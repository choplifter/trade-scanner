/**
 * Candles before everything drawn over them. A browser holds six requests
 * to a server at a time, so on a screen of several charts the first ones'
 * indicators, gamma and delta levels -- seconds of work each -- kept the
 * last one's candles waiting behind them.
 */

/** Extras never wait longer than this for another chart's candles. */
const MAX_WAIT_MS = 4000;

let pending = 0;
let waiting: (() => void)[] = [];

/** Counts a request for candles, from when it is sent until it answers. */
export function asCandles<T>(request: Promise<T>): Promise<T> {
  pending += 1;
  const done = () => {
    pending -= 1;
    if (pending > 0) return;
    const release = waiting;
    waiting = [];
    release.forEach((fn) => fn());
  };
  request.then(done, done);
  return request;
}

/** Sends a request once no candles are outstanding. */
export async function afterCandles<T>(send: () => Promise<T>): Promise<T> {
  // A tick first: charts mounting together ask for their candles together.
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (pending > 0) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, MAX_WAIT_MS);
      waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  return send();
}

/** Two identical requests this close together are one question asked twice,
 * as React's development mode does with every effect on mount. Anything
 * later (changed settings, a poll) gets an answer of its own. */
const TWIN_MS = 100;

const recent = new Map<string, Promise<unknown>>();

/** One request for identical ones made in the same moment. The browser
 * would hold the second back until the first is answered, and it is the
 * second whose answer the chart uses. Callers share the object: read only. */
export function once<T>(key: string, send: () => Promise<T>): Promise<T> {
  const twin = recent.get(key) as Promise<T> | undefined;
  if (twin) return twin;
  const request = send();
  recent.set(key, request);
  setTimeout(() => recent.delete(key), TWIN_MS);
  return request;
}
