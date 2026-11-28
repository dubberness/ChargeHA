import type { ControllerAction } from "../types.ts";

// The safety cut-out (the server's Overseer) turns charging off after more
// than three start/stop changes in 60 minutes. Two starts make at most three,
// so the controller on its own never trips it; only something else fighting
// it can. The window runs a minute past the cut-out's to allow for the gap
// between a decision and its log timestamp.
export const START_LIMIT = {
  maxStarts: 2,
  windowMs: 61 * 60_000,
} as const;

// The starts still inside the window at `timestamp`, oldest first.
export function startsInWindow(
  starts: readonly number[],
  timestamp: number,
): number[] {
  return starts.filter((t) => timestamp - t < START_LIMIT.windowMs);
}

// Minutes until one more start is allowed, or 0 if one is allowed now.
export function minutesUntilNextStart(
  starts: readonly number[],
  timestamp: number,
): number {
  const recent = startsInWindow(starts, timestamp);
  if (recent.length < START_LIMIT.maxStarts) return 0;
  const leaving = recent[recent.length - START_LIMIT.maxStarts];
  return Math.ceil((leaving + START_LIMIT.windowMs - timestamp) / 60_000);
}

// Start/stop history kept per vehicle for the limit.
export interface SwitchHistory {
  // Counted starts still inside the window, oldest first.
  recentStarts: number[];
  // The last start or stop decided, or null if none yet.
  lastSwitch: "start" | "stop" | null;
}

// The history once this loop's decision is counted. A start decided again
// before any stop (a command the car did not take) is the same start, as
// the cut-out only counts changes between start and stop.
export function recordSwitch(
  history: SwitchHistory,
  action: ControllerAction,
  timestamp: number,
): SwitchHistory {
  const recentStarts = startsInWindow(history.recentStarts, timestamp);
  if (action !== "start" && action !== "stop") {
    return { recentStarts, lastSwitch: history.lastSwitch };
  }
  const counts = action === "start" && history.lastSwitch !== "start";
  return {
    recentStarts: counts ? [...recentStarts, timestamp] : recentStarts,
    lastSwitch: action,
  };
}

// Rebuilds the history from logged starts and stops (ms), oldest first.
export function replaySwitches(
  switches: ReadonlyArray<{ action: "start" | "stop"; at: number }>,
): SwitchHistory {
  return switches.reduce<SwitchHistory>(
    (history, { action, at }) => recordSwitch(history, action, at),
    { recentStarts: [], lastSwitch: null },
  );
}
