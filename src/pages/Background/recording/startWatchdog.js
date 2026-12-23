// Bounds a start from the desktop-capture message to the recorder's
// reset-active-tab handoff; startRecording's own re-check covers what follows.
// Without it a picker or getUserMedia that never settles leaves "Starting
// recording..." up until Chrome restarts.
import { dispatchLocal } from "../../../messaging/messageRouter";
import { emitRecordingTelemetry } from "./emitRecordingTelemetry";
import { readOffscreenContexts, NO_HOST_TAKE } from "../offscreen/recorderHost";

export const START_WATCH_KEY = "startWatch";
// Written by acquireDisplayMediaWithFocusRetry in the recorder frame.
export const PICKER_KEY = "recorderPicker";
export const START_WATCH_ALARM = "start-watchdog";
// Outlives the disarm: tells a stall before desktop-capture from one after.
const LAST_ARMED_KEY = "startWatchLastAttemptId";
const FRAME_LOG_KEY = "streamLifecycleLog";

// Each budget is well past the worst normal case, so a slow start isn't killed.
// The first covers the previous take's 20 s capture hold and its flush; a cloud
// flush after the close can run 25 s. The picker waits on the user.
export const STEP_BUDGET_MS = {
  "desktop-capture": 60000,
  "previous-take-released": 35000,
  "recorder-opening": 30000,
  "recorder-created": 30000,
  "streaming-data": 30000,
  "picker-open": 300000,
  // Mic, audio graph and encoder warm-up.
  "picker-done": 45000,
  // A Pro take's project create; a late start beats none.
  "project-create": 120000,
};
const DEFAULT_BUDGET_MS = 30000;
export const START_WATCH_TICK_MS = 5000;

const budgetFor = (step) => STEP_BUDGET_MS[step] ?? DEFAULT_BUDGET_MS;
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

// Which step the start is in and since when. An open picker holds its step
// whatever the worker does meanwhile.
export const currentStartStep = (watch, picker) => {
  const armedAt = watch.armedAt;
  const openAt = isNum(picker?.openAt) && picker.openAt >= armedAt ? picker.openAt : null;
  const doneAt =
    isNum(picker?.doneAt) && picker.doneAt >= armedAt && (openAt == null || picker.doneAt >= openAt)
      ? picker.doneAt
      : null;
  if (openAt != null && doneAt == null) return { step: "picker-open", at: openAt };
  const sw = { step: watch.step || "desktop-capture", at: isNum(watch.stepAt) ? watch.stepAt : armedAt };
  if (doneAt != null && doneAt >= sw.at) return { step: "picker-done", at: doneAt };
  return sw;
};

export const judgeStartWatch = (snap, now) => {
  const watch = snap?.[START_WATCH_KEY];
  if (!watch || !isNum(watch.armedAt)) return { verdict: "idle" };
  if (snap.recording) return { verdict: "done", by: "recording" };
  if (!snap.pendingRecording) return { verdict: "done", by: "cleared" };
  const errorAt = snap.lastRecordingError?.ts;
  if (isNum(errorAt) && errorAt >= watch.armedAt) return { verdict: "done", by: "error" };
  const { step, at } = currentStartStep(watch, snap[PICKER_KEY]);
  const deadline = at + budgetFor(step);
  if (now < deadline) return { verdict: "wait", step, deadline };
  return { verdict: "stuck", step, stepAgeMs: now - at, sinceArmMs: now - watch.armedAt };
};

// Error text can carry a device label or a page title, so only its error name
// leaves the machine.
export const errName = (v) => {
  const m = String(v ?? "").match(/\b[A-Z][A-Za-z]*(?:Error|Exception)\b/);
  return m ? m[0].slice(0, 40) : "na";
};

const secs = (ms) => `${Math.round(ms / 1000)}s`;

// The recorder frame's own step log: the last few tags this start wrote.
export const frameLogTail = (log, armedAt, n = 3) =>
  (Array.isArray(log) ? log : [])
    .filter((e) => isNum(e?.t) && e.t >= armedAt && typeof e.tag === "string")
    .slice(-n)
    .map((e) => e.tag.slice(0, 32))
    .join(",") || "none";

// One line for the server's errMsg field (300 chars): step names, ages and
// counts only.
export const describeStuckStart = ({ verdict, watch, picker, log, frames, takeLive }) => {
  const pickerState = isNum(picker?.openAt) && picker.openAt >= watch.armedAt
    ? isNum(picker?.doneAt) && picker.doneAt >= picker.openAt
      ? "done"
      : "open"
    : "na";
  return (
    `step=${verdict.step}/${secs(verdict.stepAgeMs)} arm=${secs(verdict.sinceArmMs)}` +
    ` picker=${pickerState} frames=${frames ?? "na"} take=${takeLive}` +
    ` tail=${frameLogTail(log, watch.armedAt)}` +
    (watch.frameError ? ` rej=${watch.frameError}` : "")
  ).slice(0, 300);
};

// Bumped by every arm and disarm, so a check that read the watch before a
// handoff can tell the start it judged has since moved on.
let watchGen = 0;

let tickTimer = null;
const stopTick = () => {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = null;
};
const startTick = () => {
  if (tickTimer) return;
  tickTimer = setInterval(() => {
    void checkStartWatch();
  }, START_WATCH_TICK_MS);
};

export const armStartWatch = async () => {
  watchGen += 1;
  const now = Date.now();
  let attemptId = null;
  try {
    ({ recordingAttemptId: attemptId = null } = await chrome.storage.local.get([
      "recordingAttemptId",
    ]));
  } catch {}
  await chrome.storage.local.set({
    [START_WATCH_KEY]: { attemptId, armedAt: now, step: "desktop-capture", stepAt: now },
    [LAST_ARMED_KEY]: attemptId,
  });
  startTick();
  // The tick dies with the worker; the alarm brings a new one back to check.
  try {
    await chrome.alarms.create(START_WATCH_ALARM, { periodInMinutes: 0.5 });
  } catch {}
};

export const disarmStartWatch = async () => {
  watchGen += 1;
  stopTick();
  try {
    await chrome.storage.local.remove(START_WATCH_KEY);
  } catch {}
  try {
    await chrome.alarms.clear(START_WATCH_ALARM);
  } catch {}
};

// Only the watched start's steps move it on; a step after disarm is dropped.
const updateWatch = async (fn) => {
  try {
    const { [START_WATCH_KEY]: watch } = await chrome.storage.local.get(START_WATCH_KEY);
    if (!watch) return null;
    const next = fn(watch);
    if (next) await chrome.storage.local.set({ [START_WATCH_KEY]: next });
    return next;
  } catch {
    return null;
  }
};

export const noteStartWatchStep = (step) =>
  updateWatch((w) => ({ ...w, step, stepAt: Date.now() }));

// A frame error while a start is in flight, for the stuck or failed report:
// it may be what stopped the start. The first one only.
export const noteStartFrameError = (message) =>
  updateWatch((w) => (w.frameError ? null : { ...w, frameError: errName(message) }));

// A start that ended with an error before the handoff: which step, which code.
export const reportFailedStart = async (message) => {
  if (message?.error === "cancel-modal") return;
  try {
    const snap = await chrome.storage.local.get([START_WATCH_KEY, PICKER_KEY]);
    const watch = snap[START_WATCH_KEY];
    if (!watch) return;
    const { step, at } = currentStartStep(watch, snap[PICKER_KEY]);
    void emitRecordingTelemetry("recording_forensic_event", {
      name: "start-failed",
      reason: step,
      ...(watch.attemptId ? { recordingSessionId: watch.attemptId } : {}),
      errMsg:
        (`code=${message?.errorCode || "na"} step=${step}/${secs(Date.now() - at)}` +
        ` why=${errName(message?.why || message?.error)}` +
        (watch.frameError ? ` rej=${watch.frameError}` : "")).slice(0, 300),
    });
  } catch {}
};

const failStuckStart = async (snap, verdict, stillOurs) => {
  const watch = snap[START_WATCH_KEY];
  // The claim's placeholder names no frame; marking it failed would refuse the
  // next take recorded outside the host its streaming data.
  const active = snap.activeRecorderTakeId === NO_HOST_TAKE ? null : snap.activeRecorderTakeId || null;
  let frames = null;
  let takeLive = "na";
  try {
    const described = await readOffscreenContexts();
    frames = described.frames.length;
    takeLive = !active
      ? "none"
      : described.frames.some((f) => f.takeId === active)
      ? "live"
      : "gone";
  } catch {}
  // A handoff that landed while this check ran means the start went through.
  if (!stillOurs()) return false;
  void emitRecordingTelemetry("recording_forensic_event", {
    name: "start-stuck",
    reason: verdict.step,
    ...(watch.attemptId ? { recordingSessionId: watch.attemptId } : {}),
    errMsg: describeStuckStart({
      verdict,
      watch,
      picker: snap[PICKER_KEY],
      log: snap[FRAME_LOG_KEY],
      frames,
      takeLive,
    }),
  });
  // The same teardown a recorder's own error gets: pending cleared, the take's
  // frame removed (which ends a hung picker or getUserMedia), the page told.
  await dispatchLocal({
    type: "recording-error",
    error: "stream-error",
    why: `start stalled at ${verdict.step}`,
    errorCode: verdict.step === "picker-open" ? "REC_START_PICKER_TIMEOUT" : "REC_START_STALLED",
    ...(active ? { __takeId: active } : {}),
  });
  return true;
};

// The page's own stuck timer fired. Report only: before desktop-capture the
// page may be waiting on the user (the mic-off prompt, Chrome's permission
// prompt), and only the watch armed at desktop-capture may fail a start.
export const reportContentStuck = async ({ state } = {}) => {
  try {
    const snap = await chrome.storage.local.get([
      START_WATCH_KEY,
      LAST_ARMED_KEY,
      "recordingAttemptId",
      "recording",
      "pendingRecording",
    ]);
    if (snap[START_WATCH_KEY]) return { owner: "watchdog" };
    const attemptId = snap.recordingAttemptId || null;
    const neverArmed = Boolean(attemptId) && snap[LAST_ARMED_KEY] !== attemptId;
    const step = `content-${state === "preparing" ? "preparing" : "pending"}`;
    void emitRecordingTelemetry("recording_forensic_event", {
      name: "start-stuck",
      reason: step,
      ...(attemptId ? { recordingSessionId: attemptId } : {}),
      errMsg: `step=${step} armed=${attemptId ? (neverArmed ? "no" : "yes") : "na"}` +
        ` pending=${Boolean(snap.pendingRecording)} recording=${Boolean(snap.recording)}`,
    });
    return { owner: "none" };
  } catch {
    return null;
  }
};

let checking = false;
export const checkStartWatch = async ({ now = Date.now() } = {}) => {
  if (checking) return null;
  checking = true;
  const gen = watchGen;
  try {
    const snap = await chrome.storage.local.get([
      START_WATCH_KEY,
      PICKER_KEY,
      FRAME_LOG_KEY,
      "recording",
      "pendingRecording",
      "lastRecordingError",
      "activeRecorderTakeId",
    ]);
    const verdict = judgeStartWatch(snap, now);
    if (verdict.verdict === "wait") {
      startTick();
      return verdict;
    }
    if (verdict.verdict === "stuck") {
      if (watchGen !== gen) return { verdict: "moved-on" };
      // Disarmed before the teardown, so the error it raises is not reported
      // a second time as a failed start.
      const disarming = disarmStartWatch();
      const ownGen = watchGen;
      await disarming;
      const failed = await failStuckStart(snap, verdict, () => watchGen === ownGen);
      return failed ? verdict : { verdict: "moved-on" };
    }
    if (watchGen === gen) await disarmStartWatch();
    return verdict;
  } catch {
    return null;
  } finally {
    checking = false;
  }
};
