import { stopRecording } from "../recording/stopRecording.js";
import { sendMessageTab } from "../tabManagement";
import { sendMessageRecord } from "../recording/sendMessageRecord.js";
import {
  handleRecordingError,
  isVideoReadyForEarlierTake,
} from "../recording/recordingHelpers.js";
import { sweepRecorderTabs } from "../recording/sweepRecorderTabs.js";
import { START_WATCH_ALARM, checkStartWatch } from "../recording/startWatchdog.js";
import { diagEvent } from "../../utils/diagnosticLog";
import { lifecycle } from "../../utils/lifecycleLog";
import { chunksStore } from "../recording/chunkHandler";
import { openExistingChunksStore } from "../../CloudRecorder/recorderStorage/chooseChunksStore";
import { destroySessionDir } from "../../CloudRecorder/recorderStorage/opfsKvStore";
import { emitRecordingTelemetry } from "../recording/emitRecordingTelemetry";
import { buildWatchdogGaveUp } from "./watchdogReport";
import { clearOfferBytes } from "../../CloudRecorder/localPlaybackRetention";
import { markFastRecorderFailure } from "../../../media/fastRecorderGate";
import {
  runMicRecoveryScan,
  listPendingMicRecovery,
  MIC_AWAIT_SCENE_ALARM,
} from "../../CloudRecorder/micRecovery";
import {
  tryResumePendingUploads,
  RESUME_RETRY_ALARM,
  HELD_RETRY_ALARM,
  CONFIRM_ALARM,
} from "../recording/resumePendingUploads";
import {
  CLOUD_LOCAL_PLAYBACK_KEY,
  CLOUD_LOCAL_PLAYBACK_EVENT_KEY,
  CLOUD_LOCAL_PLAYBACK_ALARM,
} from "../recording/cloudLocalPlaybackConstants";
import {
  FIRST_CHUNK_WATCHDOG_ALARM,
  RECORDER_KEEPALIVE_ALARM,
} from "./alarmConstants";

export { FIRST_CHUNK_WATCHDOG_ALARM, RECORDER_KEEPALIVE_ALARM };

// First alarm stays short to catch a dead capture fast; once there's evidence
// of life it backs off to this. Bounded so a capture producing nothing still
// ends in an error rather than an endless zero-byte recording.
const FIRST_CHUNK_WATCHDOG_REARM_MS = 20_000;
const FIRST_CHUNK_WATCHDOG_MAX_REARMS = 3;

// WebCodecs muxer only finalizes inside the recorder tab; without this salvage
// step the MP4 moov never gets written and chunks on disk are unplayable.
const STALL_RECOVERY_TIMEOUT_MS = 5000;
export const attemptStallRecovery = (recordingTabId) => {
  return new Promise((resolve) => {
    if (!recordingTabId) {
      resolve(false);
      return;
    }
    let settled = false;
    const onMsg = (message) => {
      if (settled) return;
      if (message?.type === "video-ready") {
        // An earlier take finishing late says nothing about this one.
        isVideoReadyForEarlierTake(message).then((earlier) => {
          if (earlier || settled) return;
          settled = true;
          chrome.runtime.onMessage.removeListener(onMsg);
          resolve(true);
        });
      }
    };
    chrome.runtime.onMessage.addListener(onMsg);
    try {
      chrome.tabs.sendMessage(
        recordingTabId,
        { type: "stop-recording-tab", reason: "stall-recovery" },
        () => {
          // timeout below is authoritative; swallow lastError
          void chrome.runtime.lastError;
        },
      );
    } catch {}
    setTimeout(() => {
      if (settled) return;
      settled = true;
      chrome.runtime.onMessage.removeListener(onMsg);
      resolve(false);
    }, STALL_RECOVERY_TIMEOUT_MS);
  });
};

// `tab` fallback used when stored activeTab is stale (e.g. action-button click).
// Alarms pass null since no current tab is available.
const handleTabMessaging = async (tab) => {
  const { activeTab } = await chrome.storage.local.get(["activeTab"]);

  try {
    const targetTab = await chrome.tabs.get(activeTab);

    if (targetTab) {
      sendMessageTab(activeTab, { type: "stop-recording-tab" });
    } else if (tab?.id) {
      sendMessageTab(tab.id, { type: "stop-recording-tab" });
      chrome.storage.local.set({ activeTab: tab.id });
    }
  } catch (error) {
    console.error("Error in handleTabMessaging:", error);
  }
};

// Coalesce stacked post-wake alarm ticks to one per 30s.
let _lastKeepaliveTickAt = 0;

export const handleAlarm = async (alarm) => {
  if (alarm.name === START_WATCH_ALARM) {
    await checkStartWatch();
    return;
  }
  if (alarm.name === RESUME_RETRY_ALARM) {
    await tryResumePendingUploads({ trigger: "retry-alarm" });
    return;
  }
  if (alarm.name === HELD_RETRY_ALARM) {
    await tryResumePendingUploads({ trigger: "held-retry-alarm" });
    return;
  }
  if (alarm.name === CONFIRM_ALARM) {
    await tryResumePendingUploads({ trigger: "confirm-alarm" });
    return;
  }
  if (alarm.name === MIC_AWAIT_SCENE_ALARM) {
    await runMicRecoveryScan().catch(() => {});
    if (!(await listPendingMicRecovery()).length) {
      await chrome.alarms.clear(MIC_AWAIT_SCENE_ALARM).catch(() => {});
    }
    return;
  }
  if (alarm.name === RECORDER_KEEPALIVE_ALARM) {
    const now = Date.now();
    if (now - _lastKeepaliveTickAt < 30_000) {
      // stacked post-wake tick; real alarms fire every 60s
      return;
    }
    _lastKeepaliveTickAt = now;

    const snap = await chrome.storage.local.get([
      "recordingTab",
      "recording",
      "pendingRecording",
      "paused",
      "firstChunkAt",
      "lastChunkAt",
      "recordingStallLevel",
    ]);
    if (!(snap.recording || snap.pendingRecording) || !snap.recordingTab) {
      await chrome.alarms.clear(RECORDER_KEEPALIVE_ALARM);
      // A live offscreen take has no recordingTab. Its stamps are what the
      // dead-host check in resumePendingUploads compares, so keep them.
      await chrome.storage.local.set(
        snap.recording || snap.pendingRecording
          ? {}
          : { recordingStallLevel: 0, firstChunkAt: null, lastChunkAt: null },
      );
      // Backstop: the session is over. Remove any recorder tab still
      // alive; a final guard if both the recorder's own abandonment
      // listener and the teardown sweep somehow missed it. Gated on no
      // active or in-flight recording so a fresh start is never killed.
      if (!snap.recording && !snap.pendingRecording) {
        const { recordingStartingAt } = await chrome.storage.local.get([
          "recordingStartingAt",
        ]);
        const startInFlight =
          typeof recordingStartingAt === "number" &&
          Date.now() - recordingStartingAt < 30_000;
        if (!startInFlight) {
          await sweepRecorderTabs();
        }
      }
      return;
    }

    try {
      await chrome.tabs.sendMessage(snap.recordingTab, {
        type: "recorder-keepalive-ping",
      });
    } catch {}

    const WATCHDOG_STALE_MS = 90_000; // chunks arrive every 2s; 45x headroom
    const notReady = !snap.firstChunkAt;
    const pausedNow = !!snap.paused;
    const age = now - (snap.lastChunkAt || 0);
    const stallLevel = snap.recordingStallLevel || 0;

    if (notReady || pausedNow || age < WATCHDOG_STALE_MS) {
      if (stallLevel !== 0) {
        await chrome.storage.local.set({ recordingStallLevel: 0 });
      }
      return;
    }

    if (stallLevel === 0) {
      diagEvent("recording-stall-detected", {
        ageMs: age,
        tabId: snap.recordingTab,
      });
      void emitRecordingTelemetry("recording_stall_detected", {
        ageMs: age,
        tabId: snap.recordingTab,
      });
      try {
        await chrome.tabs.sendMessage(snap.recordingTab, {
          type: "recorder-wake-aggressive",
        });
      } catch {}
      await chrome.storage.local.set({ recordingStallLevel: 1 });
      return;
    }

    if (stallLevel >= 1) {
      diagEvent("recording-stall-unrecoverable", {
        ageMs: age,
        tabId: snap.recordingTab,
      });
      void emitRecordingTelemetry("recording_stall_unrecoverable", {
        ageMs: age,
        tabId: snap.recordingTab,
      });

      // partially hung tabs can still deliver via `video-ready`
      const recovered = await attemptStallRecovery(snap.recordingTab);
      if (recovered) {
        diagEvent("recording-stall-recovered", {
          ageMs: age,
          tabId: snap.recordingTab,
        });
        try {
          await chrome.storage.local.set({ recordingStallLevel: 0 });
        } catch {}
        return;
      }

      void emitRecordingTelemetry("recording_outcome", {
        outcome: "unrecoverable",
        ageMs: age,
        tabId: snap.recordingTab,
      });
      try {
        await chrome.alarms.clear(RECORDER_KEEPALIVE_ALARM);
      } catch {}
      try {
        await chrome.storage.local.set({
          recording: false,
          pendingRecording: false,
          recordingStallLevel: 0,
          firstChunkAt: null,
          lastChunkAt: null,
        });
      } catch {}
      try {
        await handleRecordingError({
          error: "stream-error",
          why: "Recording stopped: the recorder tab became unresponsive.",
          errorCode: "recording-stall-unrecoverable",
        });
      } catch (err) {
        console.warn("[Screenity][BG] stall-unrecoverable handler failed", err);
      }
      return;
    }
    return;
  }

  if (alarm.name === "recording-alarm") {
    const { recording, isSubscribed, offscreen } =
      await chrome.storage.local.get(["recording", "isSubscribed", "offscreen"]);

    if (recording) {
      diagEvent("alarm-fired");
      // Cloud or offscreen: a BG stopRecording() closes the recorder doc mid-finalize.
      // The recorder stops itself via video-ready, same as a toolbar stop.
      if (!isSubscribed && !offscreen) stopRecording();
      sendMessageRecord({ type: "stop-recording-tab" });
      await handleTabMessaging(null);
    }

    await chrome.alarms.clear("recording-alarm");
    return;
  }

  if (alarm.name === FIRST_CHUNK_WATCHDOG_ALARM) {
    const { recording, firstChunkWatchdogState: watchdogState } =
      await chrome.storage.local.get([
        "recording",
        "firstChunkWatchdogState",
      ]);
    if (recording) {
      diagEvent("error", { note: "first-chunk-watchdog-fired" });
      // Snapshot the recorder first (1500ms cap so a wedged tab can't delay the
      // user-facing error) so the disable and stop decisions can read the
      // capture track's state.
      let snapshot = null;
      let snapshotError = null;
      try {
        snapshot = await Promise.race([
          sendMessageRecord({ type: "recorder-state-snapshot" }),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("snapshot-timeout")), 1500),
          ),
        ]);
      } catch (err) {
        snapshotError = err?.message || String(err);
      }
      lifecycle("BG.watchdog", "first-chunk-fired", {
        snapshot: snapshot || null,
        snapshotError,
      });
      try {
        await chrome.storage.local.set({
          lastFirstChunkWatchdog: {
            ts: Date.now(),
            snapshot: snapshot || null,
            snapshotError,
          },
        });
      } catch {}

      const vt = snapshot?.stream?.videoTrack || null;
      // Fail on missing frames, not a missing chunk. First-chunk latency is
      // unbounded (cold start, keyframe cadence, slow disk); frame arrival
      // isn't, so zero frames means capture is dead at 8s or at 80s. Slow
      // encoding is the recorder's problem, and it has its own stall watchdog.
      const progress = snapshot?.progress || null;
      const counts = snapshot?.counts || null;
      const flags = snapshot?.flags || null;
      const bytesExist =
        Boolean(counts) &&
        (Number(counts.saved) > 0 ||
          Number(counts.pendingBytes) > 0 ||
          counts.hasChunks === true);
      const framesArriving =
        Boolean(progress) &&
        (Number(progress.frameCount) > 0 ||
          Number(progress.framesFromMSTP) > 0);
      const rearmCount = Number(watchdogState?.rearms) || 0;
      const canRearm = rearmCount < FIRST_CHUNK_WATCHDOG_MAX_REARMS;

      const rearm = async (reason) => {
        diagEvent("warning", {
          note: "first-chunk-watchdog-rearm",
          reason,
          rearms: rearmCount + 1,
        });
        await chrome.storage.local.set({
          firstChunkWatchdogState: {
            rearms: rearmCount + 1,
            at: Date.now(),
            reasons: [...(watchdogState?.reasons || []), reason].slice(-8),
          },
        });
        await chrome.alarms.create(FIRST_CHUNK_WATCHDOG_ALARM, {
          delayInMinutes: FIRST_CHUNK_WATCHDOG_REARM_MS / 60000,
        });
      };

      if (bytesExist) {
        // Data is on disk; the cancel message is fire-and-forget and was lost.
        diagEvent("warning", { note: "first-chunk-watchdog-bytes-exist" });
        await chrome.alarms.clear(FIRST_CHUNK_WATCHDOG_ALARM);
        return;
      }
      if (flags?.paused === true) {
        // A long pause must never age into a failure, so this ignores the cap.
        await rearm("paused");
        return;
      }
      if (!snapshot && canRearm) {
        // A recorder too busy to answer in 1500ms isn't a dead capture; this
        // used to hard-fail.
        await rearm("no-snapshot");
        return;
      }
      if (flags?.isStarting === true && canRearm) {
        await rearm("still-starting");
        return;
      }
      if (framesArriving && canRearm) {
        // Encoder is being fed and just hasn't emitted yet: a cold start.
        await rearm("frames-arriving-no-chunk-yet");
        return;
      }
      // MediaRecorder has no frame counter; a live track plus state
      // "recording" is the best evidence of life it can offer.
      if (
        !progress &&
        snapshot?.recorder?.state === "recording" &&
        vt?.readyState === "live" &&
        vt?.muted === false &&
        canRearm
      ) {
        await rearm("mediarecorder-running-no-chunk-yet");
        return;
      }
      if (vt && vt.readyState === "live" && vt.muted === true) {
        // Capture track is live but muted: the recorded tab is backgrounded,
        // focus was lost, or the display slept, so no frames are arriving. That
        // is not an encoder defect, so don't disable WebCodecs and don't fail
        // the recording. It keeps running and the first chunk cancels this
        // watchdog once the user returns and frames resume.
        diagEvent("warning", { note: "first-chunk-watchdog-capture-muted" });
      } else {
        // Sticky-disable WebCodecs for the device only when the capture track
        // was live and unmuted yet produced no chunk (the genuine "28-byte
        // ftyp" silent-encoder defect). An ended track or no snapshot is
        // ambiguous: fail the recording but leave the fast path enabled.
        try {
          const { fastRecorderInUse } = await chrome.storage.local.get([
            "fastRecorderInUse",
          ]);
          const realEncoderDefect =
            Boolean(vt) && vt.readyState === "live" && vt.muted === false;
          if (fastRecorderInUse && realEncoderDefect) {
            await markFastRecorderFailure("webcodecs-no-first-chunk", {
              error: "WebCodecs capture produced no frames (watchdog)",
            });
          }
        } catch (err) {
          console.warn("[Screenity][BG] watchdog sticky-disable failed", err);
        }
        const gaveUp = buildWatchdogGaveUp({
          snapshot,
          snapshotError,
          reasons: watchdogState?.reasons || [],
          rearms: rearmCount,
        });
        void emitRecordingTelemetry("recording_forensic_event", {
          name: "first-chunk-watchdog-gave-up",
          reason: gaveUp.reason,
          errMsg: gaveUp.errMsg,
        });
        // handleRecordingError (not sendMessageRecord) so the editor gets notified
        try {
          await handleRecordingError({
            error: "stream-error",
            why: "Recording failed: the capture produced no video frames. The tab may have been throttled. Please try again.",
            errorCode: "no-first-chunk",
          });
        } catch (err) {
          console.warn("[Screenity][BG] first-chunk watchdog handler failed", err);
        }
      }
    }
    await chrome.alarms.clear(FIRST_CHUNK_WATCHDOG_ALARM);
    return;
  }

  if (alarm.name === CLOUD_LOCAL_PLAYBACK_ALARM) {
    const {
      [CLOUD_LOCAL_PLAYBACK_KEY]: localPlaybackOffer,
      recording,
      pendingRecording,
      restarting,
    } = await chrome.storage.local.get([
      CLOUD_LOCAL_PLAYBACK_KEY,
      "recording",
      "pendingRecording",
      "restarting",
    ]);

    if (!localPlaybackOffer?.offerId) {
      await chrome.alarms.clear(CLOUD_LOCAL_PLAYBACK_ALARM);
      return;
    }

    const hasActiveRecording = Boolean(recording || pendingRecording || restarting);
    if (hasActiveRecording) {
      // never clear chunks during an active recording
      const retryAt = Date.now() + 5 * 60 * 1000;
      await chrome.alarms
        .create(CLOUD_LOCAL_PLAYBACK_ALARM, { when: retryAt })
        .catch(() => {});
      return;
    }

    const expired = Number(localPlaybackOffer.expiresAt || 0) <= Date.now();
    if (!expired) {
      await chrome.alarms
        .create(CLOUD_LOCAL_PLAYBACK_ALARM, {
          when: Number(localPlaybackOffer.expiresAt),
        })
        .catch(() => {});
      return;
    }

    // Clearing IDB unconditionally left OPFS sessions on disk. Survivable at 250MB
    // offers, a whole-recording leak now, so route to the backend the writer used.
    // A take still draining, parked, held or awaiting Bunny keeps its bytes: the
    // timer fires at 20 minutes and a slow link outlasts it.
    await clearOfferBytes({
      offer: localPlaybackOffer,
      readSession: async (sessionId) => {
        const key = `cloudRecorderSession:${sessionId}`;
        return (await chrome.storage.local.get([key]))?.[key] || null;
      },
      clearStore: () => {
        const expiredStore =
          localPlaybackOffer.storageBackend === "opfs" &&
          localPlaybackOffer.opfsSessionId
            ? openExistingChunksStore({
                sessionId: localPlaybackOffer.opfsSessionId,
                track: "screen",
                backend: "opfs",
              }).store
            : chunksStore;
        return expiredStore.clear().catch((err) => {
          console.warn(
            "[Screenity][BG] Failed to clear chunk store for local playback expiry",
            err,
          );
        });
      },
      destroyDir: (sessionId) =>
        destroySessionDir(sessionId)
          .then((res) => {
            // The folder leaks: its snapshot keeps the orphan reaper off it.
            if (res?.removed === false) {
              lifecycle("BG", "offer-folder-left", {
                opfsSessionId: sessionId,
                error: res.error || null,
              });
            }
          })
          .catch(() => {}),
    });
    await chrome.storage.local.remove([CLOUD_LOCAL_PLAYBACK_KEY]);
    // Still "available" at TTL means the editor never collected it, the one
    // outcome nothing else reports.
    if (localPlaybackOffer.status !== "used") {
      void emitRecordingTelemetry("local_playback_outcome", {
        status: "expired",
        reason: localPlaybackOffer.status || "available",
        recordingSessionId: localPlaybackOffer.recordingSessionId || null,
        projectId: localPlaybackOffer.projectId || null,
        sceneId: localPlaybackOffer.sceneId || null,
        mediaId: localPlaybackOffer.mediaId || null,
        trackType: "screen",
        offerId: localPlaybackOffer.offerId,
        partial: Boolean(localPlaybackOffer.partial),
        chunkCount: localPlaybackOffer.chunkCount || null,
        availableBytes: localPlaybackOffer.estimatedBytes || null,
        totalBytes: localPlaybackOffer.totalBytes || null,
        elapsedMs: Number(localPlaybackOffer.createdAt)
          ? Date.now() - Number(localPlaybackOffer.createdAt)
          : null,
        storageBackend: localPlaybackOffer.storageBackend || null,
        container: localPlaybackOffer.container || null,
        encoderKind: localPlaybackOffer.encoderKind || null,
      });
    }
    await chrome.storage.local.set({
      [CLOUD_LOCAL_PLAYBACK_EVENT_KEY]: {
        event: "offer-expired",
        at: Date.now(),
        offerId: localPlaybackOffer.offerId,
        projectId: localPlaybackOffer.projectId || null,
        sceneId: localPlaybackOffer.sceneId || null,
      },
    });
    await chrome.alarms.clear(CLOUD_LOCAL_PLAYBACK_ALARM);
  }
};
