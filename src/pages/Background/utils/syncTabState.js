import { sendMessageTab } from "../tabManagement";
import { diagEvent } from "../../utils/diagnosticLog";

// Recording state a tab's UI only learns by push. Sent when a page finishes
// loading, and again when the UI is injected later (freshUi, see ensureContentUi).
// A tab with only the content stub has nothing listening, so sends can fail.
const send = (tabId, message) => sendMessageTab(tabId, message).catch(() => {});

export const syncTabState = async (
  tabId,
  { navigated = false, freshUi = false } = {}
) => {
  const {
    recording,
    paused,
    pausedAt,
    totalPausedMs,
    restarting,
    tabRecordedID,
    pendingRecording,
    recordingStartTime,
    recorderSession,
  } = await chrome.storage.local.get([
    "recording",
    "paused",
    "pausedAt",
    "totalPausedMs",
    "restarting",
    "tabRecordedID",
    "pendingRecording",
    "recordingStartTime",
    "recorderSession",
  ]);

  // Check both: recorderSession persists even if the SW restarts.
  const isActivelyRecording =
    recording || (recorderSession && recorderSession.status === "recording");
  const isPendingOrRestarting = restarting || pendingRecording;

  // A UI that just mounted read the idle state from storage already, and
  // recording-ended landing after a popup toggle would close the popup.
  if (!isActivelyRecording && !isPendingOrRestarting) {
    if (!freshUi) send(tabId, { type: "recording-ended" });
  } else if (isActivelyRecording) {
    if (tabRecordedID && tabRecordedID === tabId) {
      if (navigated) diagEvent("recorded-tab-navigated");
      send(tabId, {
        type: "recording-check",
        force: true,
        recordingStartTime,
      });
    } else if (tabRecordedID && tabRecordedID !== tabId) {
      send(tabId, { type: "hide-popup-recording" });
    }
  }

  if (recordingStartTime) {
    const now = Date.now();
    const basePaused = totalPausedMs || 0;
    const extraPaused = paused && pausedAt ? Math.max(0, now - pausedAt) : 0;

    const elapsed = Math.max(
      0,
      Math.floor((now - recordingStartTime - basePaused - extraPaused) / 1000)
    );

    const { alarm } = await chrome.storage.local.get(["alarm"]);
    if (alarm) {
      const { alarmTime } = await chrome.storage.local.get(["alarmTime"]);
      const remaining = Math.max(0, Math.floor(alarmTime - elapsed));
      send(tabId, { type: "time", time: remaining });
    } else {
      send(tabId, { type: "time", time: elapsed });
    }
  }

  const commands = await chrome.commands.getAll();

  send(tabId, {
    type: "commands",
    commands: commands,
  });
};
