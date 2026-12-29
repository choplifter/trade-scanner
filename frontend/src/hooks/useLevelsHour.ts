import { useSyncExternalStore } from "react";

import { levelsHour, subscribeLevelsHour } from "../utils/levelsHour";

/** Changes once an hour, on every chart at once -- see utils/levelsHour. */
export function useLevelsHour(): number {
  return useSyncExternalStore(subscribeLevelsHour, levelsHour);
}
