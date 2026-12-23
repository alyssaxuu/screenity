import { sendMessageTab, getCurrentTab } from "../tabManagement";
import { pruneRetained, registerRetainable } from "./recordingRetention";
import {
  CHUNK_SLOT_A,
  CHUNK_SLOT_B,
  instanceForSlot,
} from "../../utils/chunkStores";

// pass explicitTabId so toasts land on the original tab even after a switch
const notifyRestoreToast = async (message, explicitTabId = null) => {
  try {
    let tabId = explicitTabId;
    if (!tabId) {
      const tab = await getCurrentTab();
      tabId = tab?.id || null;
    }
    if (!tabId) return;
    sendMessageTab(tabId, {
      type: "show-toast",
      message,
      timeout: 6000,
    }).catch(() => {});
  } catch {}
};

const notifyRestoreEmpty = (tabId = null) =>
  notifyRestoreToast(
    chrome.i18n.getMessage("restoreEmptyToast") ||
      "No recoverable recording found.",
    tabId,
  );

const notifyRestoreTimeout = (tabId = null) =>
  notifyRestoreToast(
    chrome.i18n.getMessage("restoreTimeoutToast") ||
      "Recovery is taking too long. Try opening the recovered file again.",
    tabId,
  );

const OPFS_RECORDING_PREFIX = "recording-";
// mirrors reader-side threshold; below this the editor can't open the file
const MIN_VALID_RECORDING_BYTES = 4096;

// skip tiny files so crashed-session empties don't surface
const listOpfsRecordings = async () => {
  try {
    if (!navigator.storage || typeof navigator.storage.getDirectory !== "function") {
      return [];
    }
    const dir = await navigator.storage.getDirectory();
    const files = [];
    for await (const [name, handle] of dir.entries()) {
      if (!name.startsWith(OPFS_RECORDING_PREFIX)) continue;
      // WebCodecs writes .webm on the no-AAC/Linux path; matching .mp4 only left
      // crashed webm sessions as unrecoverable orphans. OpfsChunkReader infers type.
      if (!name.endsWith(".mp4") && !name.endsWith(".webm")) continue;
      try {
        const file = await handle.getFile();
        if (file.size < MIN_VALID_RECORDING_BYTES) continue;
        files.push({ name, lastModified: file.lastModified, size: file.size });
      } catch {}
    }
    return files;
  } catch {
    return [];
  }
};

// A recording with its editor still open is not lost. Recovering it would mean
// two tabs claiming one file.
const openInAnEditor = async () => {
  const alive = await pruneRetained().catch(() => []);
  return {
    fileNames: new Set(
      alive.filter((e) => e.fileName).map((e) => e.fileName),
    ),
    slots: new Set(alive.filter((e) => e.slot).map((e) => e.slot)),
  };
};

// Both slots. Retention leaves a finished recording in whichever slot the live
// one is not using, so the live slot alone would miss it.
const findIdbChunks = async (busySlots, onlySlot = null) => {
  for (const slot of onlySlot ? [onlySlot] : [CHUNK_SLOT_B, CHUNK_SLOT_A]) {
    if (busySlots.has(slot)) continue;
    const chunks = [];
    try {
      await instanceForSlot(slot).iterate((value) => {
        chunks.push(value);
      });
    } catch (err) {
      console.warn("[Screenity][BG] restoreRecording iterate failed", slot, err);
    }
    if (chunks.length) return { slot, chunks };
  }
  return { slot: null, chunks: [] };
};

// The retained recording the asking tab holds, when the ask comes from an
// editor tab. The popup has no such tab.
const ownEntryOf = async (sender) => {
  const tabId = sender?.tab?.id;
  if (typeof tabId !== "number") return null;
  const alive = await pruneRetained().catch(() => []);
  return alive.find((e) => e.tabId === tabId && !e.bytesGone) || null;
};

const isEditorPage = (sender) =>
  typeof sender?.tab?.id === "number" &&
  String(sender?.url || "").includes("/editor.html");

export const checkRestore = async () => {
  const busy = await openInAnEditor();
  const [idb, opfsFiles] = await Promise.all([
    findIdbChunks(busy.slots),
    listOpfsRecordings(),
  ]);
  const recoverable = opfsFiles.filter((f) => !busy.fileNames.has(f.name));
  const restore = idb.chunks.length > 0 || recoverable.length > 0;
  return { restore };
};

// A take cut off mid-recording (Chrome closed or crashed): the pointer still
// names its file, the writer never marked it finalized, and no editor holds it.
// The next start deletes it, so the popup asks first.
export const findInterruptedTake = async () => {
  const s = await chrome.storage.local.get([
    "recording",
    "pendingRecording",
    "restarting",
    "lastRecordingBackendRef",
    "lastRecordingFinalizedFileName",
  ]);
  if (s.recording || s.pendingRecording || s.restarting) return null;
  const ref = s.lastRecordingBackendRef;
  if (ref?.backend !== "opfs" || !ref.fileName) return null;
  if (s.lastRecordingFinalizedFileName === ref.fileName) return null;
  const busy = await openInAnEditor();
  if (busy.fileNames.has(ref.fileName)) return null;
  const file = (await listOpfsRecordings()).find((f) => f.name === ref.fileName);
  return file ? { fileName: file.name, size: file.size } : null;
};

export const restoreRecording = async (message, sender) => {
  // capture trigger tab now; restore can take 30s+ and the user may switch
  let triggerTabId = null;
  try {
    const trigger = await getCurrentTab();
    triggerTabId = trigger?.id || null;
  } catch {}

  // WebCodecs (4.4.0+) writes here; prefer most recent
  const own = await ownEntryOf(sender);
  if (own || isEditorPage(sender)) {
    // The recorder writes the pointer once, when it opens its file. Pointing it back at an old
    // take mid-recording would hand that file to the new editor and leave the new file unprotected.
    const live = await chrome.storage.local.get([
      "recording",
      "pendingRecording",
      "restarting",
    ]);
    if (live.recording || live.pendingRecording || live.restarting) return;
  }
  const busy = await openInAnEditor();
  // The stuck tab asking is not a second claimant: it wants its own take back
  if (own?.fileName) busy.fileNames.delete(own.fileName);
  if (own?.slot) busy.slots.delete(own.slot);
  let opfsFiles = (await listOpfsRecordings()).filter(
    (f) => !busy.fileNames.has(f.name),
  );
  if (own) opfsFiles = opfsFiles.filter((f) => f.name === own.fileName);
  // The interrupted-take prompt names its file, so recovery can't open a different take.
  else if (message?.fileName) {
    const named = opfsFiles.filter((f) => f.name === message.fileName);
    if (named.length) opfsFiles = named;
  }
  if (opfsFiles.length > 0) {
    opfsFiles.sort((a, b) => b.lastModified - a.lastModified);
    const latest = opfsFiles[0];
    await chrome.storage.local.set({
      lastRecordingBackendRef: {
        backend: "opfs",
        fileName: latest.name,
      },
      // orphan from a prior session, writer is gone, reader can skip polling
      lastRecordingFinalizedFileName: latest.name,
    });
    const editorUrl = "editor.html?mode=recover";
    chrome.tabs.create({ url: editorUrl, active: true }, async (tab) => {
      chrome.storage.local.set({ sandboxTab: tab.id });
      // A recovered recording is the one most worth protecting, and it had none
      // before. The next recording wiped it.
      registerRetainable({
        recordingId: null,
        backend: "opfs",
        fileName: latest.name,
        slot: null,
        tabId: tab.id,
      }).catch(() => {});
      await new Promise((resolve) => {
        let settled = false;
        const safetyId = setTimeout(() => {
          if (settled) return;
          settled = true;
          chrome.tabs.onUpdated.removeListener(listener);
          console.warn(
            "[Screenity][BG] restore-recording (opfs) tab load timed out",
            tab.id,
          );
          notifyRestoreTimeout(triggerTabId).catch(() => {});
          setTimeout(() => {
            chrome.tabs.remove(tab.id).catch(() => {});
          }, 1000);
          resolve();
        }, 30000);
        function listener(tabId, info) {
          if (info.status === "complete" && tabId === tab.id) {
            if (settled) return;
            settled = true;
            clearTimeout(safetyId);
            chrome.tabs.onUpdated.removeListener(listener);
            setTimeout(() => {
              sendMessageTab(tab.id, { type: "restore-recording" });
              resolve();
            }, 2000);
          }
        }
        chrome.tabs.onUpdated.addListener(listener);
      });
    });
    return;
  }

  // IDB fallback: MediaRecorder produces IDB chunks. WebCodecs (4.4.0+) writes
  // OPFS, which was already handled above. Routing here is purely IDB:
  // editor.html for short, editor.html?view=1 for long. Reading fastRecorderInUse
  // here was a stale-flag hazard — a crashed WebCodecs session can leave it
  // true while no OPFS file ever made it to disk, which would route to
  // editor.html and find nothing.
  const {
    recordingDuration,
    firstChunkAt,
    lastChunkAt,
  } = await chrome.storage.local.get([
    "recordingDuration",
    "firstChunkAt",
    "lastChunkAt",
  ]);
  const chunkSpanMs =
    Number(firstChunkAt) > 0 && Number(lastChunkAt) > Number(firstChunkAt)
      ? Number(lastChunkAt) - Number(firstChunkAt)
      : 0;
  const durationMs = Math.max(Number(recordingDuration) || 0, chunkSpanMs);
  const FFMPEG_MAX_DURATION_MS = 7 * 60 * 1000;

  let editorUrl, messageType;
  if (durationMs > 0 && durationMs <= FFMPEG_MAX_DURATION_MS) {
    // recover into editor (mediabunny); reads IDB chunks via chooseReader
    editorUrl = "editor.html?mode=recover";
    messageType = "fallback-recording";
  } else {
    // long recordings stay viewer-only for now (editor.html?view=1 is edit-free)
    editorUrl = "editor.html?mode=recover&view=1";
    messageType = "viewer-recording";
  }

  const { slot: idbSlot, chunks } =
    own && !own.slot
      ? { slot: null, chunks: [] }
      : await findIdbChunks(busy.slots, own?.slot || null);
  if (chunks.length === 0) {
    console.warn("[Screenity][BG] restoreRecording: no OPFS files and no IDB chunks");
    await notifyRestoreEmpty(triggerTabId);
    return;
  }
  // force IDB reader regardless of stale backendRef, naming the slot the chunks
  // were actually found in
  await chrome.storage.local.set({
    lastRecordingBackendRef: { backend: "idb", slot: idbSlot },
  });

  chrome.tabs.create({ url: editorUrl, active: true }, async (tab) => {
    chrome.storage.local.set({ sandboxTab: tab.id });
    registerRetainable({
      recordingId: null,
      backend: "idb",
      fileName: null,
      slot: idbSlot,
      tabId: tab.id,
    }).catch(() => {});
    await new Promise((resolve) => {
      let settled = false;
      const safetyId = setTimeout(() => {
        if (settled) return;
        settled = true;
        chrome.tabs.onUpdated.removeListener(listener);
        console.warn(
          "[Screenity][BG] restore-recording (idb) tab load timed out",
          tab.id,
        );
        notifyRestoreTimeout(triggerTabId).catch(() => {});
        setTimeout(() => {
          chrome.tabs.remove(tab.id).catch(() => {});
        }, 1000);
        resolve();
      }, 30000);
      function listener(tabId, info) {
        if (info.status === "complete" && tabId === tab.id) {
          if (settled) return;
          settled = true;
          clearTimeout(safetyId);
          chrome.tabs.onUpdated.removeListener(listener);
          setTimeout(() => {
            sendMessageTab(tab.id, { type: messageType });
            resolve();
          }, 2000);
        }
      }
      chrome.tabs.onUpdated.addListener(listener);
    });
  });
};
