export const HEARTBEAT_MS = 30000;
// ~3.5 min with nothing loaded.
export const MAX_HEARTBEATS = 6;
// The OPFS reader waits up to 5 min for a recording that is still being
// written, so a read in flight gets until ~6.5 min. Past that it is hung.
export const MAX_HEARTBEATS_WHILE_READING = 12;

// "stop" | "timeout" | "empty" (nothing is loading) | "wait"
export const stuckWatchdogStep = ({
  ready,
  heartbeats,
  readInFlight,
  hasActivity,
  fastEmptyFail,
}) => {
  if (ready) return "stop";
  const limit = readInFlight ? MAX_HEARTBEATS_WHILE_READING : MAX_HEARTBEATS;
  if (heartbeats >= limit) return "timeout";
  if (fastEmptyFail && !hasActivity && !readInFlight) return "empty";
  return "wait";
};
