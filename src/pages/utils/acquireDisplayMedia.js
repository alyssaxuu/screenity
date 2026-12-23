// getDisplayMedia needs a focused, fully-active document or it rejects with
// InvalidStateError (before any picker shows). Retry once on that after asking
// the background to refocus the recorder tab; any other error (cancel, hardware
// lock) rethrows unchanged. Pure w.r.t. injected deps so it's unit-testable.

// The background's start watchdog gives an open picker longer than any other
// step, and needs to know when the user's choice came back.
export const PICKER_KEY = "recorderPicker";
// Whole-record writes, issued in order, so a fast settle can't land under the open.
let pickerState = null;
export const notePickerToStorage = (patch) => {
  pickerState = patch.openAt ? { openAt: patch.openAt, doneAt: null } : { ...pickerState, ...patch };
  try {
    if (typeof chrome === "undefined" || !chrome.storage?.local) return;
    chrome.storage.local.set({ [PICKER_KEY]: pickerState }).catch(() => {});
  } catch {}
};

export async function acquireDisplayMediaWithFocusRetry({
  getDisplayMedia,
  constraints,
  onReactivate,
  delayMs = 250,
  notePicker = notePickerToStorage,
  now = Date.now,
}) {
  const pick = async () => {
    notePicker({ openAt: now() });
    try {
      return await getDisplayMedia(constraints);
    } finally {
      notePicker({ doneAt: now() });
    }
  };
  try {
    return await pick();
  } catch (err) {
    if (err?.name !== "InvalidStateError") throw err;
    // Refocus the recorder tab, then retry once; a second failure propagates.
    if (typeof onReactivate === "function") {
      try {
        await onReactivate();
      } catch {}
    }
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return await pick();
  }
}
