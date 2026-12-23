import React, { useEffect, useState, useRef, useCallback } from "react";
import RecorderUI from "./RecorderUI";
import {
  isAudioSilent,
  safeIsAudioSilent,
  SILENCE_THRESHOLD,
} from "./audioSilence";
import {
  sendRecordingError as sendRecordingErrorBase,
  sendStopRecording,
} from "../utils/recorderMessaging";
import { getResolutionForQuality } from "./recorderConfig";
import { avcCodecForSize } from "../../media/avcLevel";
import { pickEncodedDims, scaleClickEvents } from "./encodedDims";
import { resolveInsertTarget } from "./blankSceneTarget";
import {
  CAP_1080P,
  cloudBitrateForCap,
  smallerCap,
  uploadChunkSizeForCap,
} from "./cloudEncodeCap";
import {
  loadCloudEncodeCapForClick,
  prewarmCloudEncodeCap,
} from "./loadSustainedCloudCap";
import {
  requestedScreenFps,
  chosenScreenFps,
  smootherMotionActive,
} from "./screenFps";
import { advanceTimecode } from "./chunkClock";
import { stickyTelemetryFields } from "./stickyTelemetry";
import { planGapResend } from "./uploadGapRecovery";
import {
  describeTrack,
  canDeferFinalize,
  createFinalizeSettle,
  runDrain,
  shouldParkForNextTake,
  evaluateFinalizeSettle,
  planFinalizeRetry,
  canReapLocalCopy,
} from "./deferredFinalize";
import {
  canReleaseLocalCopy,
  classifyHeldTake,
  RECOVERABLE_SESSION_STATUSES,
  heldIdbTracks,
  idbStoreOwner,
  storeHoldsTake,
  storeHasTakeChunks,
  summarizeStore,
  shouldWriteBeat,
  waitForHeldTake,
  priorJournalIncomplete,
} from "./localCopyGate";
import {
  confirmDelayMs,
  confirmTrack,
  localVerdict,
  finalizeStatusIsFailure,
} from "./confirmTrack";
import { releaseSupersededTakes, holdAwaitingTakes } from "./releaseSuperseded";
import { passesTelemetryGate, resolveTelemetryIds } from "./telemetryGate";
import { getClientSessionId } from "./clientSessionId";
import { setActiveSlot } from "../utils/chunkStores";
import BunnyTusUploader from "./bunnyTusUploader";
import localforage from "localforage";
import { createVideoProject } from "./createVideoProject";
import { notifyRecordingStarted } from "./notifyRecordingStarted";
import {
  checkStoredProject,
  GONE_STATES,
  goneProjectToast,
  releaseStoredProject,
} from "./storedProject";
import { getUserMediaWithFallback } from "../utils/mediaDeviceFallback";
import {
  startAudioStream as acquireMicStream,
  describeMicSettings,
  RAW_MIC_PROCESSING,
} from "../utils/startAudioStream";
import { shouldAcquireMicAtStart } from "../utils/micAcquisitionPolicy";
import { attachAudioContextWatchdog } from "../utils/audioContextWatchdog";
import {
  createSourceProbe,
  createNodeProbe,
  snapshotProbes,
  flattenProbeDiag,
} from "../Recorder/audioSourceProbe";
import { attachGapDetector, flattenGapDiag } from "../Recorder/audioGapDetector";
import {
  longTasks,
  lagTracker,
  pressureWatcher,
  readDevice,
  flattenPerfStats,
  composeEncodeStats,
} from "../Recorder/perfTelemetry";
import { getDeviceHints } from "../Recorder/deviceHints";
import { readHeap } from "../utils/deviceSnapshot";
import {
  planStart,
  capEncodeForPlan,
  capBitrateForPlan,
} from "./adaptivePolicyRuntime";
import { createPolicyTake } from "./adaptivePolicyTake";
import { cameraReacquireConstraints } from "./adaptivePolicyApply";
import { recordTakeEvent } from "./adaptivePolicyStore";
import { degradedTakeFields } from "../utils/degradedHandoff";
import { startTabKeepalive, stopTabKeepalive } from "../utils/tabKeepalive";
import { traceStep, writeStartStages } from "../utils/startFlowTrace";
import { markStartProgress, markStartEnded } from "../utils/startProgress";
import { createStartStageLog } from "./startStages";
import { timedAcquire as timedAcquireRaw } from "./timedAcquire";
import { buildMicEndContext, probeMicEnd } from "./micEndContext";
import {
  readTrackFrameStats,
  computeHeadLossMs,
  createChunkDeltas,
} from "./frameHealth";
import { IS_OFFSCREEN_HOST, isContentIframe } from "../utils/recordingHost";
import {
  upsertPendingScene,
  removePendingScene,
  pendingSceneExpired,
  countRecoveryFailure,
  MAX_RECOVERY_ATTEMPTS,
} from "./pendingSceneStore";
import {
  ACTIVE_PIPELINE_STEPS,
  PIPELINE_ACTIVE_TTL_MS,
} from "../Background/recording/resumePendingUploads";
import { sendSystemAudioGuidanceToast } from "../utils/systemAudioGuidance";
import {
  resetRecordingSignals,
  noteRecordingSignals,
  noteTakeMic,
  reportTakeStart,
  reportTakeStop,
} from "../utils/recordingSignals";
import { isCaptureAudioSourceError } from "../utils/captureAudioFallback";
import {
  isSeparatedInFact,
  shouldDeclareSeparated,
} from "./separatedInFact";
import {
  shouldUseDisplayMediaForScreen,
  screenSurfaceSwitching,
} from "../utils/screenCaptureMode";
import {
  acquireDisplayMediaWithFocusRetry,
  notePickerToStorage,
} from "../utils/acquireDisplayMedia";
import {
  resolveCaptureSurface,
  setCapturedSurface,
  setCapturedRegion,
} from "../utils/captureSurface";
import { startPrewarm, stopPrewarm } from "../Recorder/streamWarmup";
import { preloadWebCodecsModules } from "../Recorder/webcodecs/WebCodecsRecorder";
import {
  startEncoderPrewarm,
  closeActiveEncoderPrewarm,
} from "../Recorder/encoderPrewarm";
import { perfMark, perfSpan } from "../utils/perfMarks";
import { createWriteCoalescer } from "../utils/writeCoalescer";
import {
  computeMicDropElapsedMs,
  buildMicDropInWindowEvent,
  buildMicDropRecoveredEvent,
} from "../utils/micDropElapsed";
import {
  SYSTEM_AUDIO_STOP_REASON,
  createSystemAudioEndGate,
  buildSystemAudioDropEvent,
  resolveSystemAudioDropEvent,
} from "../utils/systemAudioDrop";
import { micDropFields } from "../utils/micDropHandoff";
import {
  reconnectCloudMic,
  createMicEndHandler,
  stopReconnectedMic,
  applyBusMicMute,
  ensureLiveMic as ensureLiveMicImpl,
  clearReconnectFlag,
  voiceOnlyOnBus,
  pickVoiceSources,
  micHeardAfterReturn,
  addMicBackProbe,
} from "./micReconnect";
import {
  queueTranscription,
  queueStopTranscription,
  liveTapAtStop,
} from "./stopTranscription";
import { acquireExactMic } from "../utils/micReacquire";
import { isSameMicDevice } from "../utils/micLabelMatch";
import {
  TRACK_KEY_PREFIX,
  chooseChunksStore,
  openExistingChunksStore,
} from "./recorderStorage/chooseChunksStore";
import { destroySessionDir } from "./recorderStorage/opfsKvStore";
import {
  createTrackStallState,
  sweepTrackStalls,
  findHeaderOnlyTracks,
} from "./trackStallSweep";
import { recoveryFilename } from "./recoveryFilename";
import {
  chooseTrackEncoder,
  resetEncoderProbeCache,
  computeEncodedDimensions,
  computeCameraBitrate,
} from "./encoder/chooseEncoder";
import {
  computeCaptureCap,
  isOversampleDisabled,
  constrainTrackDown,
  enforceOversampleRatio,
} from "../utils/captureResolution";
import { getCompressedLifecycleLog } from "../utils/lifecycleLog";
import {
  CHUNK_PURGE_COMFORT_HEADROOM_BYTES,
  mayPurgeAcknowledgedChunks,
  resolvePrefixBudget,
  resolvePurgeMode,
  emptyRetainedPrefix,
  extendRetainedPrefix,
  selectChunksToPurge,
  selectPrefixChunksToDrop,
  resolveLocalPlaybackPlan,
} from "./localPlaybackRetention";
import {
  audioBufferLimitBytes,
  micUploadBudgetMs,
  skipPreSceneMicRace,
  recordingLimitSeconds,
} from "../utils/recordingLimit";

localforage.config({
  driver: localforage.INDEXEDDB,
  name: "screenity",
  version: 1,
});

import { shouldSeparateAudio } from "./shouldSeparateAudio";
import { createLiveTap, waitBounded } from "./liveTranscription/liveTap";
import {
  shouldMuxBusAudio,
  needsContextResume,
  isBusSilentFault,
  rebuildBusSources,
} from "./audioBusPolicy";
import {
  MIC_BUS_FLAG,
  micBusDisabled,
  buildMicFileBus,
  readTapRms,
  micBusVerdict,
  wireMicBusTrack,
  teardownMicFileBus,
} from "./separatedMicBus";
import {
  setPendingMicRecovery,
  setPendingMicRecoveryScene,
  clearPendingMicRecovery,
  runMicRecoveryScan,
  classifyIdbMicDebt,
  hasPendingIdbMicDebt,
  fetchScenes,
} from "./micRecovery";
import { runDismissStoreClears } from "./dismissCleanup";
import { micOutcomeFields } from "./micOutcome";
// Upload and attach separately, not through uploadAndAttachMic: the upload
// starts before the scene POST and the attach is only needed when the id did
// not make it into the payload.
import {
  collectMicChunks,
  uploadMicToStorage,
  attachSceneAudio,
} from "./uploadMicToStorage";
import {
  currentTakeId as currentTakeFrameId,
  isSupersededTake as supersededInHost,
  isSupersededByAttempt,
  markTakeFinishing,
  alreadyStoppingStopAck,
  shouldDeliverToTabRecorder,
} from "../OffscreenRecorder/takeFrameRouting";
import { micUploadFlagKey } from "../utils/micUploadFlag";
import {
  retryCreate,
  isPermanentCreateFailure,
  isAuthCreateFailure,
} from "./createRetry";
import { pendingStartStep, PENDING_START_POLL_MS } from "./pendingStart";
import { stampNoticeAttempt, trackNoticeAttempt } from "../utils/noticeAttemptStamp";
import {
  claimMultiSceneTurn,
  waitForMultiSceneTurn,
  pickMultiSceneState,
} from "./multiSceneTurn";
import {
  claimPendingScene,
  waitForPendingSceneClaim,
  recoverUnlessOwned,
} from "./pendingSceneLock";
import { LIVE_PROJECT_KEYS, takeMayDeleteProject } from "./takeProjectRule";
import {
  DISMISS_PROGRESS_TYPE,
  DISMISS_STATUS_TYPE,
} from "../utils/recorderDismissProgress";

// How long a thrown-away take waits for an upload create still in flight, so
// the stub it makes is in the take's delete. Past this nothing is deleted for it.
const CREATE_SETTLE_MS = 2000;

// Shared keys a take's finalize reads. The next take's start rewrites them.
const TAKE_CONTEXT_KEYS = [
  "projectId",
  "clickEvents",
  "capturedSurface",
  "capturedRegion",
  "multiMode",
  "multiSceneCount",
  "multiLastSceneId",
  "activeSceneId",
  "recordingToScene",
  "recordedTabDomain",
  "recordingType",
  "cameraFlipped",
  "sceneId",
  "startCreatedProjectId",
];


const API_BASE = process.env.SCREENITY_API_BASE_URL;
// Big mic file on a slow uplink, but a wedged POST must not hold the recorder
// tab open. Over budget falls to the launch scan.
// Tighter: this one sits in front of the countdown, so the user watches it.
// Over budget only the IDB chunks go, the same loss as not trying.
const START_MIC_RECOVERY_BUDGET_MS = 15000;
// Runs beside video finalize and the silence check, so it is usually done
// by the scene POST: born with the mic beats gaining a voice after the
// editor already loaded. Short because the editor waits on this POST;
// over budget falls back to the attach path.
const PRE_SCENE_MIC_UPLOAD_BUDGET_MS = 2500;
// Enable the start-flow logs unconditionally for dev builds so the
// startup timeline is visible in the cloudrecorder tab console without
// needing to set `window.SCREENITY_DEBUG_RECORDER = true` first. Prod
// builds keep the original flag.
const DEBUG_START_FLOW =
  typeof window !== "undefined"
    ? !!window.SCREENITY_DEBUG_RECORDER || process.env.NODE_ENV !== "production"
    : false;
// Statuses a plain resume() recovers. Shared by the network-online handler and
// the per-track stall sweep.
const RESUMABLE_UPLOADER_STATUSES = new Set([
  "uploading",
  "paused",
  "error",
  "ready",
]);
// Stop is user-visible, so the pre-finalize gap re-send is capped.
const GAP_RESEND_BUDGET_MS = 45000;
// prepareGapResend refuses to rewind under an in-flight PATCH, and the call
// site quiesces the queue before reading the offset it plans against.
const GAP_RESEND_ENABLED = true;
// Offscreen only: the previous-recorder gate holds the next take while this one
// is still stopping, and nothing reuses the document. The tab host opts in only
// for the mocked harness, which can't route offscreen requests.
const deferFinalizeHostAllowed = () =>
  IS_OFFSCREEN_HOST ||
  (!IS_IFRAME_CONTEXT &&
    typeof window !== "undefined" &&
    window.SCREENITY_DEFER_FINALIZE_ON_TAB === true);
const LOCAL_CHUNK_WRITE_TIMEOUT_MS = 10000;
// Memory cap, all tracks, for chunks whose local write failed. Past it they
// live only in the uploader's queue, so a full disk and a dead link can't
// pin a long take in this tab.
const PENDING_DURABLE_MAX_BYTES = 64 * 1024 * 1024;
// Two holes stay bounded, not closed: a dead page loses at most the chunk being
// written (one interval per track + LOCAL_CHUNK_WRITE_TIMEOUT_MS), and only a failing
// disk leaves chunks in memory. Past the cap they drop and localCopyGap is recorded.
const SCREEN_CHUNK_MEMORY_WINDOW = 8;
const CAMERA_CHUNK_MEMORY_WINDOW = 8;
const AUDIO_CHUNK_MEMORY_WINDOW = 8;
const STORAGE_CHECK_INTERVAL_MS = 5000;
const STORAGE_LOW_HEADROOM_BYTES = 250 * 1024 * 1024;
const STORAGE_CRITICAL_HEADROOM_BYTES = 120 * 1024 * 1024;
const AUDIO_MAX_BUFFER_BYTES = audioBufferLimitBytes();
const LOCAL_SCREEN_PLAYBACK_TTL_MS = 20 * 60 * 1000;
// The old 250MB was the base64 transport limit, not a storage or playback bound.
// The bridge passes a Blob by reference now, so headroom governs and this is a backstop.
const LOCAL_SCREEN_PLAYBACK_MAX_BYTES = 8 * 1024 * 1024 * 1024;
// Bytes kept past lastServerOffset before purging - covers in-flight PATCHes, HEAD resyncs, 409 retries.
const CHUNK_PURGE_SAFETY_WINDOW_BYTES = 32 * 1024 * 1024;
const UPLOAD_TELEMETRY_ENDPOINT = `${API_BASE}/log/upload-event`;
// Resolve the extension version at call time so upload events carry it (the
// cached telemetry runtime can come up without one). Without this the version
// only rides the BG beacon and lands on a separate, unjoinable session doc.
const resolveExtVersion = () => {
  try {
    return chrome?.runtime?.getManifest?.()?.version || null;
  } catch {
    return null;
  }
};
const createSessionTrackState = () => ({
  screen: {
    chunkCount: 0,
    bytesRecorded: 0,
    lastChunkAt: null,
    inMemoryChunkCount: 0,
    droppedInMemoryChunks: 0,
    durableChunkCount: 0,
    lastPersistedChunkIndex: null,
    lastPersistedAt: null,
    lastUploadOffset: 0,
    uploaderUpdatedAt: null,
  },
  camera: {
    chunkCount: 0,
    bytesRecorded: 0,
    lastChunkAt: null,
    inMemoryChunkCount: 0,
    droppedInMemoryChunks: 0,
    durableChunkCount: 0,
    lastPersistedChunkIndex: null,
    lastPersistedAt: null,
    lastUploadOffset: 0,
    uploaderUpdatedAt: null,
  },
  audio: {
    chunkCount: 0,
    bytesRecorded: 0,
    lastChunkAt: null,
    inMemoryChunkCount: 0,
    droppedInMemoryChunks: 0,
    durableChunkCount: 0,
    lastPersistedChunkIndex: null,
    lastPersistedAt: null,
    lastUploadOffset: 0,
    uploaderUpdatedAt: null,
  },
});
const SESSION_STATE_INDEX_KEY = "cloudRecorderSessionStateIndex";
// Chunk and upload-progress snapshots share one write per window. Recovery
// counts chunks on disk and resumes from uploadJournal, not these counters.
const SESSION_PROGRESS_PERSIST_MS = 5000;
const HOST_BUSY_BEAT_MS = 15000;
const HOST_HEALTH_STAMP_MS = 5000;
const HOST_HEALTH_IDLE_GRACE_MS = 60_000;

const stampHostHealth = () => {
  try {
    chrome.storage.local
      .set({
        recorderHostHealth: {
          ...readHeap(),
          ...readDevice(),
          lagP90Ms: lagTracker.snapshot().p90Ms,
          lagMaxMs: lagTracker.snapshot().maxMs,
          cpuPressure: pressureWatcher.snapshot().state,
          cpuPressureWorst: pressureWatcher.snapshot().worst,
          cpuPressureStatus: pressureWatcher.snapshot().status,
          at: Date.now(),
        },
      })
      .catch(() => {});
  } catch {}
};

// `let` (not `const`) so ensureChunkStoreReady() can swap each instance
// from the IDB default to an OPFS-backed adapter at session start. All
// callsites in this file see the new reference via closure.
let chunksStore = localforage.createInstance({ name: "chunks" });
let audioChunksStore = localforage.createInstance({ name: "audioChunks" });
let cameraChunksStore = localforage.createInstance({ name: "cameraChunks" });
// Backend tag per track, written into recorderSession so restore /
// download / cloud-local-playback paths can route to the same backend
// the writer used.
let storageBackends = { screen: "idb", audio: "idb", camera: "idb" };
// Telemetry only: why the screen store is IDB, whether an earlier take's
// journal was still holding its copy at start, and which refusal blocked it.
let storageFallbackReason = null;
let priorJournalIncompleteAtStart = null;
let idbStartRefusedKind = null;
// A start that was refused or captured nothing: its dismiss clears no store.
let startRefusedNoCapture = false;
let storageOpfsSessionId = null;
// Encoder kind chosen per track ("webcodecs" | "mediarecorder"). Persisted
// into recorderSession so the resume / Download recovery paths know what
// container the chunks are in (mp4 vs webm).
let encoderKinds = {
  screen: "mediarecorder",
  audio: "mediarecorder",
  camera: "mediarecorder",
};
let trackContainers = {
  screen: "video/webm",
  audio: "video/webm",
  camera: "video/webm",
};
let trackCodecs = { screen: "vp9", audio: "opus", camera: "vp9" };
let encoderHwSlots = null;
// Per-track encoder-selection reason from inspectTrackPlan ("ok",
// "aac-unsupported", "fastRecorderGate-sticky-disabled", ...). null until start.
let encoderReasons = { screen: null, audio: null, camera: null };
// WebCodecs sticky-disable device state at plan time, from
// getFastRecorderStickyState().
// Stop's onstop wait on the save path is 5 s; this adds 10 s. With the 5 s
// pending-write drain, 20 s worst case, equal to the previous-recorder hold.
const STOP_SAVE_EXTRA_WAIT_MS = 10_000;
let encoderSticky = { disabled: null, reason: null, details: null };

// Diagnostic-only snapshot taken once at session start. userAgent is
// fingerprinting-grade but is already covered by the crash-reports
// clause in the privacy policy; the rest are aggregate.
const captureSessionDiag = () => {
  try {
    const nav = navigator || {};
    return {
      userAgentFull:
        typeof nav.userAgent === "string" ? nav.userAgent.slice(0, 256) : null,
      platformFull:
        typeof nav.platform === "string" ? nav.platform.slice(0, 64) : null,
      hardwareConcurrency: Number.isFinite(nav.hardwareConcurrency)
        ? nav.hardwareConcurrency
        : null,
      deviceMemoryGb: Number.isFinite(nav.deviceMemory)
        ? nav.deviceMemory
        : null,
      pageVisibilityStateAtStart:
        typeof document !== "undefined" && document.visibilityState
          ? document.visibilityState
          : null,
    };
  } catch {
    return null;
  }
};

const urlParams = new URLSearchParams(window.location.search);
const IS_INJECTED_IFRAME = urlParams.has("injected");
// Run the encode speed test while the hidden iframe loads, so the click finds it cached.
if (IS_INJECTED_IFRAME) prewarmCloudEncodeCap();
const IS_IFRAME_CONTEXT = isContentIframe({
  injected: IS_INJECTED_IFRAME,
  isTakeFrame: urlParams.has("take"),
  framed: window.top !== window.self,
  referrer: document.referrer,
});

const CloudRecorder = () => {
  const screenTimer = useRef({ start: null, total: 0, paused: false });
  const cameraTimer = useRef({ start: null, total: 0, paused: false });
  const liveDeclaredAtRef = useRef(null);
  // The mic records on its own recorder, started after the video ones and able
  // to die without them, so its length is measured rather than inherited.
  const audioTimer = useRef({
    start: null,
    total: 0,
    paused: false,
    everStarted: false,
  });
  const [started, setStarted] = useState(false);
  const [initProject, setInitProject] = useState(false);
  const [finalizeFailure, setFinalizeFailure] = useState(null);
  const finalizeFailureRef = useRef(null);
  const finalizeContextRef = useRef(null);
  // Timing trace for the stop→finalize→scene-create→close pipeline.
  // Populated when stopRecording fires; ticked at each milestone so
  // dead time is visible in the console.
  const stopFlowRef = useRef(null);
  const simulateFinalizeFailureConsumedRef = useRef(false);
  const [retryingFinalize, setRetryingFinalize] = useState(false);
  // Set when a close that settled after the scene POST failed. Its retry only
  // re-closes those tracks: the scene and the mic are already out.
  const deferredFinalizeRef = useRef(null);
  const deferredSettleRef = useRef(null);
  // A take drained after Stop: its bytes are still going up and the take is
  // not in a stopping state any other part of the extension waits for.
  const drainActiveRef = useRef(false);
  // Set when the next recording's start parked that drain. The take keeps its
  // bytes and journal and resumes after the next Stop.
  const parkedRef = useRef(false);
  const drainContextRef = useRef(null);

  const retryFinalize = async () => {
    setRetryingFinalize(true);
    // clear first so a re-failure re-sets it (and re-opens the content modal);
    // if it's still null after, the retry succeeded.
    finalizeFailureRef.current = null;
    setFinalizeFailure(null);
    try {
      if (deferredFinalizeRef.current) {
        await deferredFinalizeRef.current.retry();
        return;
      }
      retryingStopRef.current = true;
      await stopRecording(true, "retry-finalize");
      if (!finalizeFailureRef.current && IS_OFFSCREEN_HOST) {
        chrome.runtime
          .sendMessage({ type: "finalize-recovered" })
          .catch(() => {});
      }
    } catch (err) {
      console.warn("Retry finalize failed:", err);
    } finally {
      retryingStopRef.current = false;
      setRetryingFinalize(false);
    }
  };

  const isTab = useRef(false);
  const tabID = useRef(null);
  const audioIntent = useRef({ micActive: false, systemAudio: false });
  const recordingTabId = useRef(null);
  const tabPreferred = useRef(false);

  const screenStream = useRef(null);
  // What the capture was asked for, so a MediaRecorder fallback can constrain a
  // supersampled track back down before it encodes at 2x the intended size.
  const captureCapRef = useRef(null);
  // Null means CAP_1080P; set only when the display-media branch resolved a larger box.
  const encodeCapRef = useRef(null);
  // Encoder fps: 60 only when requested and the capture delivered it.
  const screenFpsRef = useRef(30);
  const prewarmRef = useRef(null);
  const cameraStream = useRef(null);
  const chunkDeltas = useRef(createChunkDeltas());
  // Adaptive policy (server flag, default off); null when off.
  const policyTake = useRef(null);
  if (!policyTake.current) {
    policyTake.current = createPolicyTake({
      recordEvent: (marks) => recordTakeEvent(chrome.storage.local, marks),
    });
  }
  const startStageLog = useRef(createStartStageLog());
  const timedAcquire = (kind, fn) =>
    timedAcquireRaw(kind, fn, { mark: perfMark });
  const micStream = useRef(null);
  const rawMicStream = useRef(null);
  // A separated mic's own Web Audio bus (separatedMicBus.js), built with the
  // graph unless the kill-switch is set. micBusLive: this take's mic recorder
  // reads it (decided per take).
  const micFileBus = useRef(null);
  const micBusLive = useRef(false);
  const micBusNote = useRef(null);
  // Set at start and not re-read, so a take stays separated or muxed for its
  // whole length.
  const separatedAudio = useRef(false);
  // While a separated mic still owes an upload, so the success path leaves its
  // chunks on disk instead of clearing them from under the scan.
  const micRecoveryPending = useRef(false);
  const micUploadFlagKeyRef = useRef(null);
  // Multi mode: this take's place in the project's scene order (multiSceneTurn.js).
  const multiSceneTurnRef = useRef(null);
  // This frame's claims on the scenes it is finishing (pendingSceneLock.js).
  const pendingSceneClaimsRef = useRef(new Map());
  // A separated mic is the only copy of the voice until it is attached.
  const micAttachedRef = useRef(false);

  const screenRecorder = useRef(null);
  const cameraRecorder = useRef(null);
  const audioRecorder = useRef(null);

  const screenUploader = useRef(null);
  const cameraUploader = useRef(null);
  const audioUploader = useRef(null);
  // Live transcription sidecar: needs the build flag and a single MediaRecorder
  // mic stream feeding audioUploader.
  const liveTapRef = useRef(null);
  const liveIdsRef = useRef(null);
  const liveStopRef = useRef(null);
  const uploadMetaRef = useRef(null);
  const localScreenPlaybackOfferRef = useRef(null);
  const emptyCleanupRef = useRef(false);
  // Deletes this take has sent: { projectId, deleteVideo, ids }.
  const sentDeletesRef = useRef([]);
  // This take's deletes in the order they were asked for.
  const deleteChainRef = useRef(Promise.resolve());
  // When this take stops waiting for its creates: one bound for all its deletes.
  const createSettleByRef = useRef(null);
  // The dismiss the background is holding its teardown on.
  const dismissStatusRef = useRef(null);

  const audioInputGain = useRef(null);
  const audioOutputGain = useRef(null);
  // Set only when we force the bus to mono, since getSettings() can report 2
  // while mixing mono. Null lets the encoder read the track it actually encodes.
  const audioBusChannels = useRef(null);

  const uploadersInitialized = useRef(false);
  // Uploader objects exist with container, codec and dims. Server creates may
  // still be in flight; chunks wait on disk meanwhile.
  const uploadersPrepared = useRef(false);
  const createsAbandonedRef = useRef(false);
  // False from initializeUploaders until a screen or camera create lands for this
  // take; null in a recorder that never started one, which keeps the old behavior.
  const videoCreatedRef = useRef(null);
  const uploadGenRef = useRef(0);
  const createRefusedRef = useRef(null);
  // The start has passed its uploaders gate: a refusal from here on is mid-take.
  const startPastGateRef = useRef(false);
  // The last init failed with its error already sent; a later start is dropped,
  // not answered with a second error.
  const initFailedRef = useRef(false);
  const pendingStartRef = useRef(false);
  const pendingStartAttempts = useRef(0);
  const pendingStartTimer = useRef(null);
  const pendingStartSinceRef = useRef(0);
  const pendingStartMarkAtRef = useRef(null);

  const isRestarting = useRef(false);
  const isFinishing = useRef(false);
  // Sticky, unlike isFinishing (a failed finalize clears that).
  const takeStoppedRef = useRef(false);
  // Stopped to be saved: the background must not tear this take down for a
  // dismiss (dismiss-recording-status). Cleared when it ends with nothing to save.
  const takeSavingRef = useRef(false);
  // The shared per-take keys as they were at this take's Stop.
  const takeContextRef = useRef(null);
  // Set when a mic drop stops the take; sent with editor-ready for the web editor.
  const micDropRef = useRef(null);
  const micReconnectGen = useRef(0);
  const micReconnectBudget = useRef({ recent: [] });
  const liveMicTrackRef = useRef(null);
  const micReconnectFlagSet = useRef(false);
  const micDropHistory = useRef(null);
  // Level probes on the bus mic gain, one per mic return: whether the voice
  // after a return is actually on the bus (a mute reads as silence there).
  const micBackProbes = useRef([]);
  const reconnectedMicStream = useRef(null);
  // Bumped when a take starts or is dismissed, so a system-audio end that was
  // waiting never acts on a later take.
  const takeSeqRef = useRef(0);
  const stopPromiseRef = useRef(null);
  // Re-entry guard for setMic()'s lazy acquire branch (see Recorder.jsx).
  const isLazyAcquiringMic = useRef(false);
  // Latest mic-toggle intent so a mid-acquire toggle-off is honored.
  const pendingMicIntent = useRef(null);
  const sentLast = useRef(false);
  const lastTimecode = useRef(0);
  const hasChunks = useRef(false);
  const index = useRef(0);

  const target = useRef(null);
  const regionRef = useRef(null);
  const regionWidth = useRef(0);
  const regionHeight = useRef(0);

  const screenChunks = useRef([]);
  const cameraChunks = useRef([]);
  const audioChunks = useRef([]);

  const recordingType = useRef("screen");

  const instantMode = useRef(false);

  const consecutiveScreenFailures = useRef(0);
  const consecutiveCameraFailures = useRef(0);
  const consecutiveAudioFailures = useRef(0);
  // Chunks whose local write failed or timed out, per track, oldest first.
  // Each stays here until it reaches disk or the server confirms its bytes.
  const pendingDurableRef = useRef({ screen: [], camera: [], audio: [] });
  // Per track: until when a store whose write just timed out is left alone,
  // and the first chunk the pending cap could not keep.
  const durableBackoffUntilRef = useRef({});
  const pendingDurableGapRef = useRef({});
  const firstChunkTime = useRef(null);
  const firstChunkLoggedRef = useRef(false);

  const recorderSession = useRef(null);
  const recordingSessionId = useRef(null);
  // BG's attempt id for this take, taken from its start-recording-tab message
  // (never read back from storage, which a newer take overwrites). video-ready
  // carries it so a late one cannot clear the next take's state.
  const takeAttemptIdRef = useRef(null);
  const takeStartTimeRef = useRef(null);
  // Lets the SW hold this take's notices once a newer take records.
  const [noticeAttempt] = useState(() => trackNoticeAttempt(takeAttemptIdRef));
  useEffect(() => stampNoticeAttempt(chrome.runtime, noticeAttempt.get), []);
  // The attempt id in storage, which the next Start click claims.
  const storedAttemptIdRef = useRef(null);
  // SW push + tab pull both deliver streaming-data by design (push at
  // openRecorderTab.js:163, pull from our "loaded" handler). Without this
  // guard, both fire startStreaming → two getDisplayMedia prompts and a
  // silent recorder close. Mirrors the same guard in legacy Recorder.jsx.
  const streamingDataReceivedAt = useRef(null);
  const streamingDataRetryTimer = useRef(null);
  // Backup guard: even if a future code path bypasses the message-level
  // dedup, this prevents startStreaming itself from running twice.
  const startStreamingInFlight = useRef(false);
  const unloadGuardRef = useRef({
    pagehideSeen: false,
    beforeUnloadSeen: false,
    abandonedSent: false,
    stopTriggeredFromUnload: false,
  });
  const telemetryRuntimeRef = useRef({
    extensionVersion: null,
    browserVersion: null,
    platform: null,
    arch: null,
    os: null,
  });
  const uploadTelemetryTokenRef = useRef(null);
  const uploadTelemetryNetworkDisabledRef = useRef(false);
  const audioChunkStoreReadyRef = useRef(false);
  const audioChunkIndexRef = useRef(0);
  const cameraChunkStoreReadyRef = useRef(false);
  const cameraChunkIndexRef = useRef(0);
  const screenChunkByteRangesRef = useRef([]);
  const cameraChunkByteRangesRef = useRef([]);
  const audioChunkByteRangesRef = useRef([]);
  // Bytes of each track placed in its file so far, failed or paused uploads included.
  // The uploader's own count stops when write() refuses, so Stop saw no gap and closed
  // the file short. A track whose uploader is behind this is caught up from disk.
  const takeBytesRef = useRef({ screen: 0, camera: 0, audio: 0 });
  const uploadBehindRef = useRef({ screen: false, camera: false, audio: false });
  const catchUpRef = useRef({});
  const catchUpStoppedRef = useRef(false);
  const chunksPurgedDuringRecordingRef = useRef(false);
  const screenChunksPurgedCountRef = useRef(0);
  const cameraChunksPurgedCountRef = useRef(0);
  const chunksPurgedBytesRef = useRef(0);
  // A healthy OPFS write is a few ms. Sustained spikes while the page lags is
  // the local-disk-contention signature.
  const localWriteStatsRef = useRef({
    count: 0,
    totalMs: 0,
    maxMs: 0,
    slowCount: 0,
  });
  // Leading screen chunks [0, chunks) still on disk. `dropped` is sticky so a
  // hole can never be reported as a contiguous prefix.
  const screenRetainedPrefixRef = useRef(emptyRetainedPrefix());
  const purgeModeRef = useRef("none");
  const lowDiskReleaseLoggedRef = useRef(false);
  // purgeConfirmedChunks runs un-awaited per chunk write. Overlapping passes
  // would both consume ranges, leaving live chunks untracked and never deleted.
  const purgeInFlightRef = useRef({ screen: false, camera: false });
  const sessionStateIndexedRef = useRef(false);
  const sessionHeartbeat = useRef(null);
  const sessionPersistCoalescer = useRef(null);
  const pendingSessionOverrides = useRef({});
  const chunkStallTimer = useRef(null);
  const uploadHeartbeatTimer = useRef(null);
  const trackSweepTicks = useRef(0);
  // Set when the resend budget expires. finalize starts the moment the outer
  // race resolves, and a write landing after that is lost bytes.
  const gapResendAbortRef = useRef(false);
  const lastUploadProgress = useRef({
    screen: 0,
    camera: 0,
    ts: 0,
    lastPersistAt: 0,
  });
  const stallNotified = useRef(false);
  const fatalErrorRef = useRef(false);
  const idbReadyRef = useRef(false);
  const recoveryAttempted = useRef(false);
  const purgeMarksRef = useRef({});
  const purgeMarkChainRef = useRef(Promise.resolve());
  const recoveryExportedRef = useRef(false);
  const screenTrackLostRef = useRef(false);
  const screenTrackMonitor = useRef(null);
  // null = not muted; the reported flag keeps the breadcrumb to one per
  // mute stretch.
  const screenTrackMutedSinceRef = useRef(null);
  const screenTrackMuteReportedRef = useRef(false);
  // Capture identity (recordingType/surface enums only, no labels/URLs) for
  // forensic telemetry, so a frozen session's capture mechanism is known.
  const captureContextRef = useRef(null);
  const startupStageRef = useRef(null);
  const startupClickLookupRef = useRef(null);
  const startupCaptureStartedAtRef = useRef(null);
  // Set once this start has reported its own error, so the flush that follows
  // does not replace it with a generic cancel.
  const startErrorSentRef = useRef(false);
  const pausedStateRef = useRef(false);
  const audioCaptureDegradedRef = useRef(false);
  const storagePressureRef = useRef({
    lastEstimateAt: 0,
    quota: null,
    usage: null,
    headroom: null,
    lowSpace: false,
    critical: false,
    warned: false,
    stopSent: false,
  });
  const networkStateRef = useRef({
    online: navigator.onLine,
    offlineSince: null,
  });
  const sessionTrackState = useRef(createSessionTrackState());

  const isInit = useRef(false);

  const aCtx = useRef(null);
  // audioCtxWallMs minus audioCtxTimeMs growing = the mix bus underran
  // (samples never rendered, the drift source).
  const aCtxCreatedAtRef = useRef(null);
  // Live AudioContext interruption stats from attachAudioContextWatchdog,
  // folded into the audio diag snapshot at finalize for upload telemetry.
  const audioHealthRef = useRef(null);
  // What is actually wired into the bus, not what the user asked for.
  // The mux decision reads this so an empty bus is never encoded.
  const busSources = useRef({ mic: false, system: false });
  // audioRecorder is null for all of startStream (startRecording waits on
  // uploader init), so it can't tell "too late to separate" from "not built yet".
  const recordersBuilt = useRef(false);
  // audioRecorder is never nulled, so after a restart it still points at the
  // previous take's recorder.
  const micRecordedThisTake = useRef(false);
  // stopAllRecorders() resets the refs above, and every consumer in
  // stopRecording runs after it. Teardown must not clear this one.
  const stopAudioVerdict = useRef(null);
  const currentStopAudioVerdict = () => ({
    separated: separatedNow(),
    micRecorded: micRecordedThisTake.current,
    systemAudioOnScreen: Boolean(busSources.current.system),
    voiceOnBus: voiceOnlyOnBus({
      separated: separatedNow(),
      history: micDropHistory.current,
      heardAfterReturn: micHeardAfterReturn(
        micBackProbes.current.map((p) => p.probe.snapshot())
      ),
    }),
  });
  // True while Retry re-runs the stop: the mic graph is gone, so the verdict
  // taken at the first stop is the only record of whether a mic was separated.
  const retryingStopRef = useRef(false);
  // Read this, not separatedAudio, anywhere the answer decides what the
  // server is told about where the voice lives.
  const separatedNow = () =>
    isSeparatedInFact({
      separatedAudio: separatedAudio.current,
      hasAudioRecorder: micRecordedThisTake.current,
      busHasMic: Boolean(busSources.current.mic),
    });
  // Bus health at recording start, folded into the audio diag snapshot.
  const busWarmupRef = useRef({
    ran: false,
    rms: null,
    silentFault: false,
    ctxResumedAtStart: false,
    ctxStateAtStart: null,
  });
  const busTap = useRef(null);
  // The source nodes feeding audioInputGain / audioOutputGain, kept so a take
  // starting on a suspended graph can swap them for fresh ones.
  const busSourceNodes = useRef({ mic: null, system: null });
  const sourceProbes = useRef({});
  // Separated mic only: gap detector on a second tap of the raw track, and
  // what Chrome applied to it at acquisition.
  const micGapDetector = useRef(null);
  const micSettingsRef = useRef(null);
  const micAcquireRef = useRef(null);
  const sourceProbeTimer = useRef(null);
  const destination = useRef(null);

  // Single handle covering audio osc, navigator.locks, mediaSession,
  // and the loopback RTC priority boost (see utils/tabKeepalive.js).
  const keepAliveHandle = useRef(null);

  const logDebugEvent = async () => {};

  // Also kept in memory: a failure between heartbeat writes should report the
  // stage in flight, not the last completed one.
  const markCloudStartProgress = (stage) => {
    startupStageRef.current = { stage, ts: Date.now() };
    startStageLog.current.note(stage);
    markStartProgress(stage);
  };

  // logDebugEvent is a no-op, so anything that has to reach a diag zip goes
  // here. The BG handler drops names outside its prefix allowlist.
  const diagForward = (event, data = null) => {
    try {
      chrome.runtime
        .sendMessage({
          type: "diag-forward",
          event: `cloudrecorder-${event}`,
          data,
        })
        .catch(() => {});
      // diag-forward only reaches the zip; mirror to the BG console so a live
      // failure is watchable.
      chrome.runtime
        .sendMessage({ type: "offscreen-diag", source: event, payload: data })
        .catch(() => {});
    } catch {}
  };

  const setCloudRestartPhase = async (phase, details = {}) => {
    try {
      await chrome.storage.local.set({
        lastCloudRegionRestartPhase: {
          phase,
          ts: Date.now(),
          isIframe: Boolean(IS_IFRAME_CONTEXT),
          ...details,
        },
      });
    } catch {}
  };

  const clearPendingStart = () => {
    pendingStartRef.current = false;
    pendingStartAttempts.current = 0;
    if (pendingStartTimer.current) {
      clearTimeout(pendingStartTimer.current);
      pendingStartTimer.current = null;
    }
  };

  const maybeStartRecording = (reason = "unknown") => {
    if (!pendingStartRef.current || isFinishing.current) return;
    const now = Date.now();
    if (pendingStartAttempts.current === 0) {
      pendingStartSinceRef.current = now;
      pendingStartMarkAtRef.current = null;
    }
    const attempt = pendingStartAttempts.current + 1;
    const step = pendingStartStep({
      elapsedMs: now - pendingStartSinceRef.current,
      sinceMarkMs:
        pendingStartMarkAtRef.current == null
          ? null
          : now - pendingStartMarkAtRef.current,
      hasStreams:
        Boolean(screenStream.current) || Boolean(cameraStream.current),
      uploadersReady: Boolean(uploadersPrepared.current),
    });
    if (step.action === "start") {
      if (pendingStartAttempts.current > 0) {
        perfMark("CloudRecorder capture-late-recovered", {
          polls: pendingStartAttempts.current,
          approxLostMs: pendingStartAttempts.current * 200,
        });
        // Not a step in the trace's t map, so this merges the counts without
        // stamping a timestamp. Survives the perf timeline's event cap.
        traceStep("captureLate", {
          captureLatePolls: pendingStartAttempts.current,
          captureLateApproxMs: pendingStartAttempts.current * 200,
        });
      }
      clearPendingStart();
      startRecording();
      return;
    }

    if (step.action === "fail") {
      clearPendingStart();
      sendRecordingError(
        "Recording is taking too long to start. Please try again."
      );
      return;
    }
    pendingStartAttempts.current = attempt;
    if (attempt === 1) {
      // The countdown finished before the recorder was ready, so capture
      // starts late and the user loses the head of the recording. Each poll
      // is 200ms; the attempt count at start tells us how much was lost.
      perfMark("CloudRecorder capture-late-after-countdown", { reason });
    }
    if (step.mark) {
      pendingStartMarkAtRef.current = now;
      markCloudStartProgress(step.mark);
    }

    if (pendingStartTimer.current) {
      clearTimeout(pendingStartTimer.current);
    }
    pendingStartTimer.current = setTimeout(() => {
      pendingStartTimer.current = null;
      maybeStartRecording(reason);
    }, PENDING_START_POLL_MS);
  };

  const logStartFlow = (event, data = {}) => {
    if (!DEBUG_START_FLOW) return;
    const payload = { ts: Date.now(), event, ...data };
    // console.warn (not console.info); Terser drop_console removes
    // info/log/debug in prod builds.
    console.warn("[Screenity][StartFlow]", payload);
    // Mirror to BG so the timeline is visible even if the cloud
    // recorder tab closes mid-sequence (e.g. an unhandled error
    // tearing the tab down before the user can read the console).
    try {
      chrome.runtime.sendMessage({
        type: "start-flow-tick",
        event,
        data,
        ts: payload.ts,
      });
    } catch {}
    try {
      const update = {
        startFlowDebug: {
          ...(data || {}),
          event,
          ts: payload.ts,
        },
      };
      if (event === "recording_start") {
        update.recordingStartAt = payload.ts;
      } else if (event === "first_chunk") {
        update.firstChunkAt = payload.ts;
      } else if (event === "recording_stop") {
        update.recordingStopAt = payload.ts;
      } else if (event === "recording_error") {
        update.recordingErrorAt = payload.ts;
      }
      chrome.storage.local.set(update);
    } catch {}
  };

  const assertCountdownBeforeFirstChunk = async (firstChunkAt) => {
    if (!DEBUG_START_FLOW) return;
    try {
      const { countdownFinishedAt } = await chrome.storage.local.get([
        "countdownFinishedAt",
      ]);
      if (
        typeof countdownFinishedAt === "number" &&
        firstChunkAt < countdownFinishedAt
      ) {
        console.error("[Screenity][StartFlow] Chunk before countdown end", {
          firstChunkAt,
          countdownFinishedAt,
        });
      }
    } catch (err) {
      console.warn("[Screenity][StartFlow] Countdown assert failed", err);
    }
  };

  const ensureRecordingSessionId = () => {
    if (!recordingSessionId.current) {
      recordingSessionId.current = crypto.randomUUID();
      try {
        chrome.storage.local.set({
          recordingSessionId: recordingSessionId.current,
        });
      } catch {}
    }
    return recordingSessionId.current;
  };

  const getBrowserVersion = () => {
    const ua = navigator.userAgent || "";
    const chromeMatch = ua.match(/Chrome\/([0-9.]+)/);
    return chromeMatch?.[1] || null;
  };

  const getBrowserName = () => {
    const ua = navigator.userAgent || "";
    if (ua.includes("Edg/")) return "Edge";
    if (ua.includes("Chrome/")) return "Chrome";
    if (ua.includes("Firefox/")) return "Firefox";
    if (ua.includes("Safari/") && !ua.includes("Chrome/")) return "Safari";
    return "Other";
  };

  const getOsName = () => {
    const p = navigator.platform || "";
    if (p.includes("Mac")) return "macOS";
    if (p.includes("Win")) return "Windows";
    if (p.includes("Linux")) return "Linux";
    return "Other";
  };

  const ensureTelemetryRuntimeContext = async () => {
    if (telemetryRuntimeRef.current.extensionVersion) {
      return telemetryRuntimeRef.current;
    }
    const manifestVersion = chrome?.runtime?.getManifest?.()?.version || null;
    let platformInfo = null;
    try {
      platformInfo = await chrome.runtime.sendMessage({
        type: "get-platform-info",
      });
    } catch {
      platformInfo = null;
    }
    telemetryRuntimeRef.current = {
      // BG (get-platform-info) is the authoritative version source since it
      // always has manifest access; fall back through the local manifest read.
      extensionVersion:
        manifestVersion || platformInfo?.extVersion || resolveExtVersion(),
      browserVersion: getBrowserVersion(),
      platform: platformInfo?.os || navigator.platform || null,
      arch: platformInfo?.arch || null,
      os: platformInfo?.os || null,
    };
    return telemetryRuntimeRef.current;
  };

  // Route telemetry writes through BG. window.close() races the
  // storage IPC when written from this tab and the event drops; BG
  // outlives the tab. Counter so the pre-close flush can await sends.
  const inflightTelemetryWritesRef = useRef(new Set());
  const appendUploadTelemetryEvent = async (eventPayload) => {
    const p = (async () => {
      try {
        await chrome.runtime.sendMessage({
          type: "cloud-telemetry-event",
          event: eventPayload,
        });
      } catch (err) {
        console.warn("Failed to forward upload telemetry event:", err);
      }
    })();
    inflightTelemetryWritesRef.current.add(p);
    p.finally(() => inflightTelemetryWritesRef.current.delete(p));
    return p;
  };

  // Called by the close paths just before window.close() so any
  // event emitted in the last microtask actually lands in BG storage.
  const flushInflightTelemetry = async () => {
    const writes = Array.from(inflightTelemetryWritesRef.current);
    if (writes.length === 0) return;
    try {
      await Promise.race([
        Promise.allSettled(writes),
        // Hard cap so a wedged BG SW can't block tab close forever.
        new Promise((r) => setTimeout(r, 1500)),
      ]);
    } catch {}
  };

  const resolveUploadTelemetryToken = async () => {
    if (uploadTelemetryTokenRef.current) {
      return uploadTelemetryTokenRef.current;
    }
    try {
      const { screenityToken } = await chrome.storage.local.get([
        "screenityToken",
      ]);
      if (screenityToken) {
        uploadTelemetryTokenRef.current = screenityToken;
        return screenityToken;
      }
    } catch {}

    try {
      const res = await fetch(`${API_BASE}/auth/get-extension-token`, {
        method: "GET",
        credentials: "include",
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const token = data?.token || data?.extensionToken || null;
        if (token) {
          uploadTelemetryTokenRef.current = token;
          return token;
        }
      }
    } catch {}
    return null;
  };

  const toUploadTelemetryRequest = async (eventPayload) => {
    const { mediaId, recordingId: recordingIdForRequest } =
      resolveTelemetryIds({
        event: eventPayload.event,
        payloadMediaId: eventPayload.mediaId,
        recordingSessionId: eventPayload.recordingSessionId,
        uploaderMediaId:
          screenUploader.current?.getMeta?.()?.mediaId ||
          cameraUploader.current?.getMeta?.()?.mediaId ||
          null,
      });
    // Diagnostic events fire before mediaId exists; keep them and let the
    // server attach them by recordingSessionId instead.
    if (!passesTelemetryGate(eventPayload.event, mediaId)) {
      return null;
    }

    const browserVersion = eventPayload.browserVersion || null;
    const browserMajor =
      browserVersion && Number.isFinite(parseInt(browserVersion, 10))
        ? parseInt(browserVersion, 10)
        : null;

    return {
      recordingId: recordingIdForRequest,
      recordingSessionId: eventPayload.recordingSessionId || null,
      projectId: eventPayload.projectId || null,
      sceneId: eventPayload.sceneId || null,
      mediaId: eventPayload.mediaId || null,
      bunnyVideoId: eventPayload.bunnyVideoId || null,
      source: "extension",
      extVersion: eventPayload.extensionVersion || null,
      env: {
        os: getOsName(),
        browser: getBrowserName(),
        browserMajor,
        // Carry the version on env.appVersion so it's queryable. Was hardcoded
        // null, so per-version upload attribution only had the event/header.
        appVersion: eventPayload.extensionVersion || null,
      },
      event: {
        type: eventPayload.event,
        t: eventPayload.ts || Date.now(),
        // `recording_forensic_event` is one type covering many events (track
        // mute/end, visibility, focus, page freeze). Without name/tMs the
        // whole forensic channel lands indistinguishable.
        name: typeof eventPayload.name === "string" ? eventPayload.name : null,
        tMs: typeof eventPayload.tMs === "number" ? eventPayload.tMs : null,
        // How long the screen track stayed `muted`
        // (screen-track-muted-sustained / -mute-cleared).
        mutedMs:
          typeof eventPayload.mutedMs === "number"
            ? eventPayload.mutedMs
            : null,
        trackType: eventPayload.trackType || null,
        offsetBytes:
          typeof eventPayload.offset === "number" ? eventPayload.offset : null,
        fileSize:
          typeof eventPayload.totalBytes === "number"
            ? eventPayload.totalBytes
            : typeof eventPayload.finalizedBytes === "number"
            ? eventPayload.finalizedBytes
            : null,
        // The heartbeat schema reads totalBytes, the fileSize mapping above
        // serves the upload events.
        totalBytes:
          typeof eventPayload.totalBytes === "number"
            ? eventPayload.totalBytes
            : null,
        // Uploader emits this on upload_error but the mapping never forwarded it,
        // so a failed chunk's status was only recoverable by parsing errMsg.
        httpStatus:
          typeof eventPayload.httpStatus === "number"
            ? eventPayload.httpStatus
            : null,
        // One id per host (page load). Two ids on one bunnyVideoId means two
        // writers. The same id twice means one host re-signed.
        clientSessionId: eventPayload.clientSessionId || null,
        trackSweepTicks:
          typeof eventPayload.trackSweepTicks === "number"
            ? eventPayload.trackSweepTicks
            : null,
        queueLength:
          typeof eventPayload.queueLength === "number"
            ? eventPayload.queueLength
            : null,
        // PATCH accounting. This shaper has no passthrough, so a field that
        // is not named here never leaves the extension.
        patchAttempts:
          typeof eventPayload.patchAttempts === "number"
            ? eventPayload.patchAttempts
            : null,
        patchResponses:
          typeof eventPayload.patchResponses === "number"
            ? eventPayload.patchResponses
            : null,
        patchThrows:
          typeof eventPayload.patchThrows === "number"
            ? eventPayload.patchThrows
            : null,
        patchInFlight:
          typeof eventPayload.patchInFlight === "boolean"
            ? eventPayload.patchInFlight
            : null,
        lastPatchStatus:
          typeof eventPayload.lastPatchStatus === "number"
            ? eventPayload.lastPatchStatus
            : null,
        lastPatchOutcome:
          typeof eventPayload.lastPatchOutcome === "string"
            ? eventPayload.lastPatchOutcome
            : null,
        sinceLastPatchStartMs:
          typeof eventPayload.sinceLastPatchStartMs === "number"
            ? eventPayload.sinceLastPatchStartMs
            : null,
        sinceLastPatchEndMs:
          typeof eventPayload.sinceLastPatchEndMs === "number"
            ? eventPayload.sinceLastPatchEndMs
            : null,
        // Allowlisting here is necessary but not sufficient: the server sanitizer
        // needs them too. Folded into `reason`, which survives either way.
        queuedBytes:
          typeof eventPayload.queuedBytes === "number"
            ? eventPayload.queuedBytes
            : null,
        stallMs:
          typeof eventPayload.stallMs === "number"
            ? eventPayload.stallMs
            : null,
        serverOffset:
          typeof eventPayload.serverOffset === "number"
            ? eventPayload.serverOffset
            : null,
        clientOffset:
          typeof eventPayload.clientOffset === "number"
            ? eventPayload.clientOffset
            : null,
        divergence:
          typeof eventPayload.divergence === "number"
            ? eventPayload.divergence
            : null,
        gapBytes:
          typeof eventPayload.gapBytes === "number"
            ? eventPayload.gapBytes
            : null,
        sentBytes:
          typeof eventPayload.sentBytes === "number"
            ? eventPayload.sentBytes
            : null,
        stuckAtInit:
          typeof eventPayload.stuckAtInit === "boolean"
            ? eventPayload.stuckAtInit
            : null,
        siblingProgressing:
          typeof eventPayload.siblingProgressing === "boolean"
            ? eventPayload.siblingProgressing
            : null,
        // isPaused true + patchAttempts 0 means processQueue never ran, not a hung PATCH.
        isPaused:
          typeof eventPayload.isPaused === "boolean"
            ? eventPayload.isPaused
            : null,
        isFinalizing:
          typeof eventPayload.isFinalizing === "boolean"
            ? eventPayload.isFinalizing
            : null,
        resUrlMatches:
          typeof eventPayload.resUrlMatches === "boolean"
            ? eventPayload.resUrlMatches
            : null,
        trigger:
          typeof eventPayload.trigger === "string"
            ? eventPayload.trigger
            : null,
        // Set on recording_heartbeat. These existed in the server schema but
        // no client path ever sent them.
        availableBytes:
          typeof eventPayload.availableBytes === "number"
            ? eventPayload.availableBytes
            : null,
        localBytes:
          typeof eventPayload.localBytes === "number"
            ? eventPayload.localBytes
            : null,
        storageQuotaBytes:
          typeof eventPayload.storageQuotaBytes === "number"
            ? eventPayload.storageQuotaBytes
            : null,
        storageUsageBytes:
          typeof eventPayload.storageUsageBytes === "number"
            ? eventPayload.storageUsageBytes
            : null,
        localWriteStats: eventPayload.localWriteStats || null,
        online: typeof navigator !== "undefined" ? navigator.onLine : null,
        visibilityState:
          typeof document !== "undefined" ? document.visibilityState : null,
        errCode: eventPayload.errorCode || null,
        // errMsg first: callers passing the server's own field name were
        // silently nulled here for as long as the mapping has existed.
        errMsg:
          eventPayload.errMsg ||
          eventPayload.message ||
          eventPayload.error ||
          null,
        reason: eventPayload.reason || null,
        // Left out when absent: the server reads a null number as 0.
        ...(Number.isFinite(eventPayload.bunnyStatus)
          ? { bunnyStatus: eventPayload.bunnyStatus }
          : {}),
        ...(Number.isFinite(eventPayload.confirmMs)
          ? { confirmMs: eventPayload.confirmMs }
          : {}),
        ...(Number.isFinite(eventPayload.checks)
          ? { checks: eventPayload.checks }
          : {}),
        mediaId: eventPayload.mediaId || null,
        bunnyVideoId: eventPayload.bunnyVideoId || null,
        projectId: eventPayload.projectId || null,
        sceneId: eventPayload.sceneId || null,
        recordingSessionId: eventPayload.recordingSessionId || null,
        codec: eventPayload.codec || null,
        container: eventPayload.container || null,
        // Fall back to the module globals so post-startup events carry
        // these without every caller threading them through. Events before
        // encoder selection still get null, which is correct.
        encoderKind:
          eventPayload.encoderKind ||
          encoderKinds.screen ||
          encoderKinds.camera ||
          null,
        encoderHwSlots: eventPayload.encoderHwSlots || encoderHwSlots || null,
        // Why this track's encoder was chosen (fallback attribution). Falls
        // back to the per-track module global keyed off the event's track,
        // then screen, so post-selection events carry it without threading.
        encoderReason:
          eventPayload.encoderReason ||
          encoderReasons[eventPayload.trackType] ||
          encoderReasons.screen ||
          encoderReasons.camera ||
          null,
        // Device WebCodecs sticky-disable state at plan time.
        encoderStickyDisabled:
          typeof eventPayload.encoderStickyDisabled === "boolean"
            ? eventPayload.encoderStickyDisabled
            : typeof encoderSticky.disabled === "boolean"
            ? encoderSticky.disabled
            : null,
        encoderStickyReason:
          eventPayload.encoderStickyReason || encoderSticky.reason || null,
        ...stickyTelemetryFields(encoderSticky.details),
        // Capture identity. `event` is a fixed allowlist, so these were
        // dropped client-side before the server sanitizer saw them: that's
        // why upload_sessions logs recordingType/isTab/region as "unknown" on
        // every session. Enums and booleans only, no labels or URLs.
        recordingType:
          eventPayload.recordingType || recordingType.current || null,
        isTab:
          typeof eventPayload.isTab === "boolean"
            ? eventPayload.isTab
            : Boolean(isTab.current),
        region:
          typeof eventPayload.region === "boolean"
            ? eventPayload.region
            : Boolean(regionRef.current),
        // Null on tab capture: displaySurface only exists on getDisplayMedia
        // tracks, so isTab/region are what separate tab from screen.
        screenSurface:
          eventPayload.screenSurface ||
          captureContextRef.current?.screenSurface ||
          null,
        // "No sound in my recording" is unanswerable without knowing whether
        // they asked for sound at all.
        micActive:
          typeof eventPayload.micActive === "boolean"
            ? eventPayload.micActive
            : Boolean(audioIntent.current?.micActive),
        systemAudio:
          typeof eventPayload.systemAudio === "boolean"
            ? eventPayload.systemAudio
            : Boolean(audioIntent.current?.systemAudio),
        // Every event once the screen store is chosen, so a take's backend
        // is on its first event and not only on upload_local_backup_enabled.
        storageBackend:
          eventPayload.storageBackend ||
          (idbReadyRef.current ? storageBackends.screen : null),
        // Enum, set only when storageBackend is idb.
        storageFallbackReason:
          (eventPayload.storageBackend || storageBackends.screen) === "idb"
            ? eventPayload.storageFallbackReason || storageFallbackReason
            : null,
        priorJournalIncomplete:
          typeof eventPayload.priorJournalIncomplete === "boolean"
            ? eventPayload.priorJournalIncomplete
            : priorJournalIncompleteAtStart,
        idbStartRefused:
          eventPayload.idbStartRefused || idbStartRefusedKind || null,
        storageInitMs:
          typeof eventPayload.storageInitMs === "number"
            ? eventPayload.storageInitMs
            : null,
        // Set on the mic-track-ended forensic event.
        micAcquireAgeMs:
          typeof eventPayload.micAcquireAgeMs === "number"
            ? eventPayload.micAcquireAgeMs
            : null,
        countdownEndAgeMs:
          typeof eventPayload.countdownEndAgeMs === "number"
            ? eventPayload.countdownEndAgeMs
            : null,
        micListed:
          typeof eventPayload.micListed === "boolean"
            ? eventPayload.micListed
            : null,
        micPermission:
          typeof eventPayload.micPermission === "string"
            ? eventPayload.micPermission
            : null,
        screenStorageBackend: eventPayload.screenStorageBackend || null,
        cameraStorageBackend: eventPayload.cameraStorageBackend || null,
        audioStorageBackend: eventPayload.audioStorageBackend || null,
        // Diagnostic event fields. Only populated on the diagnostic
        // event types (recording_heartbeat, recording_stop_diag,
        // recording_failed_bundle); null otherwise. The server
        // sanitizer drops them cleanly when absent.
        // In `event`, not at the request root: nested objects here are a
        // shape the server sanitizes, an unknown root key risks the body.
        encodeStats: eventPayload.encodeStats || null,
        screenDiag: eventPayload.screenDiag || null,
        cameraDiag: eventPayload.cameraDiag || null,
        audioDiag: eventPayload.audioDiag || null,
        lifecycleBundle: eventPayload.lifecycleBundle || null,
        status: eventPayload.status || null,
        // Finalize reconciliation from bunnyTusUploader: tail bytes lost to a
        // truncated prefix, prior-session bytes recovered from the server
        // offset. Undefined on normal events; truncatedBytes > 0 means loss.
        truncatedBytes:
          typeof eventPayload.truncatedBytes === "number"
            ? eventPayload.truncatedBytes
            : null,
        recoveredBytes:
          typeof eventPayload.recoveredBytes === "number"
            ? eventPayload.recoveredBytes
            : null,
      },
    };
  };

  const sendUploadTelemetryNetwork = async (eventPayload) => {
    if (uploadTelemetryNetworkDisabledRef.current) return;
    try {
      const requestBody = await toUploadTelemetryRequest(eventPayload);
      if (!requestBody) {
        return;
      }
      const body = JSON.stringify(requestBody);
      const token = await resolveUploadTelemetryToken();
      const headers = {
        "Content-Type": "application/json",
        "x-screenity-source": "extension",
      };
      if (eventPayload.extensionVersion) {
        headers["x-screenity-ext-version"] = String(
          eventPayload.extensionVersion
        );
      }
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      if (
        (eventPayload.event === "upload_pagehide" ||
          eventPayload.event === "upload_abandoned_on_unload") &&
        navigator.sendBeacon
      ) {
        const sent = navigator.sendBeacon(
          UPLOAD_TELEMETRY_ENDPOINT,
          new Blob([body], { type: "application/json" })
        );
        if (sent) return;
      }
      const res = await fetch(UPLOAD_TELEMETRY_ENDPOINT, {
        method: "POST",
        headers,
        credentials: "include",
        keepalive: true,
        body,
      });
      if (res.status === 404 || res.status === 405 || res.status === 413) {
        uploadTelemetryNetworkDisabledRef.current = true;
      }
    } catch {}
  };

  const emitUploadTelemetry = async (event, payload = {}) => {
    const runtime = await ensureTelemetryRuntimeContext();
    const screenSceneId = screenUploader.current?.getMeta?.()?.sceneId || null;
    const cameraSceneId = cameraUploader.current?.getMeta?.()?.sceneId || null;
    const eventPayload = {
      event,
      ts: Date.now(),
      recordingSessionId:
        payload.recordingSessionId ||
        recorderSession.current?.id ||
        recordingSessionId.current ||
        null,
      projectId:
        payload.projectId || recorderSession.current?.projectId || null,
      sceneId: payload.sceneId || screenSceneId || cameraSceneId || null,
      mediaId: payload.mediaId || null,
      bunnyVideoId: payload.bunnyVideoId || null,
      trackType: payload.trackType || null,
      uploaderType: payload.uploaderType || "cloud_recorder",
      extensionVersion: runtime.extensionVersion || resolveExtVersion(),
      browserVersion: runtime.browserVersion,
      platform: runtime.platform,
      arch: runtime.arch,
      os: runtime.os,
      ...payload,
    };

    await appendUploadTelemetryEvent(eventPayload);
    if (event !== "upload_progress") {
      void sendUploadTelemetryNetwork(eventPayload);
    }
  };

  // Stamps a lifecycle/focus/track event with ms-since-start so a frozen
  // session can be reconstructed. Enums and ms only, no labels/URLs/titles.
  const logForensicEvent = (name, extra = {}) => {
    try {
      const startedAt = recorderSession.current?.startedAt || null;
      // Only during an active recording; capture-context is exempt (fires at acquire).
      if (!startedAt && name !== "capture-context" && name !== "mic-state")
        return;
      const host = IS_OFFSCREEN_HOST
        ? "offscreen"
        : IS_IFRAME_CONTEXT
        ? "iframe"
        : "tab";
      void emitUploadTelemetry("recording_forensic_event", {
        name,
        tMs: startedAt ? Date.now() - startedAt : null,
        host,
        ...(captureContextRef.current || {}),
        ...extra,
      });
    } catch {}
  };

  // The mic ending is the one event whose cause (device or load) is in question,
  // so it carries its own context: mic age, device listing, permission, audio
  // and host health. Not awaited by the stop.
  const emitMicEndTelemetry = (track, endedAt) => {
    try {
      const startedAt = recorderSession.current?.startedAt || null;
      const tMs = startedAt ? endedAt - startedAt : null;
      const sessionId =
        recorderSession.current?.id || recordingSessionId.current || null;
      const micAcquiredAt = micAcquireRef.current?.at ?? null;
      const audioDiag = getAudioDiagSnapshot();
      const encodeStats = buildEncodeStats();
      const deviceId = track?.getSettings?.().deviceId || null;
      const host = IS_OFFSCREEN_HOST
        ? "offscreen"
        : IS_IFRAME_CONTEXT
        ? "iframe"
        : "tab";
      void probeMicEnd(deviceId)
        .then(async ({ devices, permissionState }) => {
          const st = await chrome.storage.local
            .get(["countdownFinishedAt"])
            .catch(() => ({}));
          const ctx = buildMicEndContext({
            now: Date.now(),
            micAcquiredAt,
            countdownEndAt: st?.countdownFinishedAt,
            deviceId,
            devices,
            permissionState,
          });
          void emitUploadTelemetry("recording_forensic_event", {
            name: "mic-track-ended",
            recordingSessionId: sessionId,
            tMs,
            host,
            ...(captureContextRef.current || {}),
            ...ctx,
            audioDiag,
            encodeStats,
          });
        })
        .catch(() => {});
    } catch {}
  };

  // Uncoded failures are raw encoder errors; name and message are what tell a codec/OS problem apart.
  const describeRecorderError = (err) => {
    const name = String(err?.name || "?").slice(0, 40);
    const message = String(err?.message || err || "")
      .replace(/\s+/g, " ")
      .slice(0, 120);
    return { name, message };
  };

  // Sends recorder failure code and counters (no first chunk, zero frames, stall) to the session.
  const reportRecorderFailure = (err, track) => {
    try {
      const d = err?.detail || {};
      const sw = d.swRetry ? d.swRetry.reason || 1 : 0;
      const { name, message } = describeRecorderError(err);
      const code = typeof err?.code === "string" && err.code ? err.code : null;
      logForensicEvent("recorder-failure", {
        trackType: track,
        reason: (code || name).slice(0, 120),
        errMsg: `frames=${d.framesEncoded ?? "?"} mstp=${
          d.framesFromMSTP ?? "?"
        } chunk=${d.firstChunkSeen ? 1 : 0} sw=${sw} vis=${
          d.visibility?.changes ?? "?"
        } q=${d.peakEncodeQueueSize?.video ?? "?"} drop=${
          d.droppedForBackpressure?.video ?? "?"
        } dec=${String(d.decision || "?").slice(0, 45)} n=${name} m=${message}`,
      });
    } catch {}
  };

  // Chunks flowed after the error, so the device is not held against WebCodecs.
  const reportRecorderRecovered = (err, track) => {
    try {
      const { name, message } = describeRecorderError(err);
      logForensicEvent("recorder-failure-recovered", {
        trackType: track,
        reason: name.slice(0, 120),
        errMsg: `n=${name} m=${message}`,
      });
    } catch {}
  };

  // Host health for the zip and, when signed in, the telemetry. The tier sits
  // beside the fps it achieved, since the ladder only measures an idle encoder.
  const collectPerf = () => {
    const recorder = screenRecorder.current || cameraRecorder.current;
    const snap = recorder?.getPerfSnapshot?.() || null;
    return {
      device: { ...readDevice(), ...getDeviceHints() },
      fps: snap?.fps || null,
      longTask: longTasks.snapshot(),
      lag: lagTracker.snapshot(),
      pressure: pressureWatcher.snapshot(),
      encodeHardware: snap?.encodeHardware ?? null,
      tier: encodeCapRef.current?.tier ?? null,
      targetFps: screenFpsRef.current ?? null,
    };
  };

  // The perf keys ride only with a token: signed-out takes keep them in the
  // diagnostic zip. They go on the MediaRecorder path too, which has no counters.
  const buildEncodeStats = () =>
    composeEncodeStats({
      screenStats: screenRecorder.current?.getEncodeStats?.() || null,
      cameraStats: cameraRecorder.current?.getEncodeStats?.() || null,
      track: screenRecorder.current
        ? "screen"
        : cameraRecorder.current
        ? "camera"
        : null,
      perf: uploadTelemetryTokenRef.current
        ? flattenPerfStats(collectPerf())
        : null,
    });

  const emitRecordingOutcome = (outcome, extra = {}) => {
    const session = recorderSession.current;
    const startedAt = session?.startedAt || null;
    const durationMs = startedAt ? Date.now() - startedAt : null;
    const screenState = sessionTrackState.current?.screen || {};
    const cameraState = sessionTrackState.current?.camera || {};
    const chunksPersisted =
      (screenState.durableChunkCount || 0) +
      (cameraState.durableChunkCount || 0);
    const screenServerBytes =
      Number(screenUploader.current?.lastServerOffset) ||
      Number(screenUploader.current?.offset) ||
      0;
    const cameraServerBytes =
      Number(cameraUploader.current?.lastServerOffset) ||
      Number(cameraUploader.current?.offset) ||
      0;
    const serverBytesConfirmed = screenServerBytes + cameraServerBytes;
    // Peak queue depth and backpressure drops ride the outcome event: it's
    // the only fleet-wide read on whether the steady cap fits hardware we
    // can't test. Tagged by track, since a hardware screen encoder and a
    // software camera encoder queue very differently.
    const encodeStats = buildEncodeStats();
    void emitUploadTelemetry("recording_outcome", {
      outcome,
      durationMs,
      chunksPersisted,
      serverBytesConfirmed,
      uploaderType: "cloud_recorder",
      encodeStats,
      // recording_outcome always lands, unlike upload_track_stalled itself.
      trackSweepTicks: trackSweepTicks.current,
      ...extra,
    });
  };

  const resetUnloadGuard = () => {
    unloadGuardRef.current = {
      pagehideSeen: false,
      beforeUnloadSeen: false,
      abandonedSent: false,
      stopTriggeredFromUnload: false,
    };
  };

  const emitAbandonedOnUnloadOnce = (reason, extra = {}) => {
    if (unloadGuardRef.current.abandonedSent) return;
    unloadGuardRef.current.abandonedSent = true;
    void emitUploadTelemetry("upload_abandoned_on_unload", {
      reason,
      ...extra,
    });
  };

  const resetSessionTrackState = () => {
    sessionTrackState.current = createSessionTrackState();
  };

  const trimChunkBuffer = (ref, maxChunks) => {
    if (!ref?.current || ref.current.length <= maxChunks) return 0;
    const removed = ref.current.length - maxChunks;
    ref.current.splice(0, removed);
    return removed;
  };

  // Capture counters for the stuck-state report. Written to storage rather
  // than answered over messaging, which is the suspect part when the UI hangs.
  const liveProgressAt = useRef(0);
  const writeLiveProgress = () => {
    const ts = Date.now();
    if (ts - liveProgressAt.current < 2000) return;
    liveProgressAt.current = ts;
    const tracks = sessionTrackState.current || {};
    const total = (key) =>
      (tracks.screen?.[key] || 0) +
      (tracks.camera?.[key] || 0) +
      (tracks.audio?.[key] || 0);
    chrome.storage.local
      .set({
        recorderLiveProgress: {
          ts,
          chunks: total("chunkCount"),
          bytes: total("bytesRecorded"),
        },
      })
      .catch(() => {});
  };

  const noteTrackChunk = (track, blob, extra = {}) => {
    if (!blob || !track || !sessionTrackState.current[track]) return;
    const current = sessionTrackState.current[track];
    const firstChunk = !(current.chunkCount > 0);
    const at = Date.now();
    sessionTrackState.current[track] = {
      ...current,
      chunkCount: (current.chunkCount || 0) + 1,
      bytesRecorded: (current.bytesRecorded || 0) + (blob.size || 0),
      lastChunkAt: at,
      ...extra,
    };
    if (firstChunk) {
      // Head of the take lost to a late start: first chunk minus countdown end.
      try {
        chrome.storage.local
          .get(["countdownFinishedAt"])
          .then((st) =>
            patchTrackState(track, {
              headLossMs: computeHeadLossMs(st?.countdownFinishedAt, at),
            })
          )
          .catch(() => {});
      } catch {}
    }
    writeLiveProgress();
  };

  const patchTrackState = (track, extra = {}) => {
    if (!track || !sessionTrackState.current[track]) return;
    sessionTrackState.current[track] = {
      ...sessionTrackState.current[track],
      ...extra,
    };
  };

  const getUploaderResumeMeta = (uploaderRef) => {
    if (!uploaderRef?.current) return null;
    if (typeof uploaderRef.current.getResumeState === "function") {
      return uploaderRef.current.getResumeState();
    }
    if (typeof uploaderRef.current.getMeta === "function") {
      return uploaderRef.current.getMeta();
    }
    return null;
  };

  const buildTrackSnapshot = () => ({
    screen: {
      ...sessionTrackState.current.screen,
      inMemoryChunkCount: screenChunks.current.length,
      hasDurableLocalChunks: true,
      uploader: getUploaderResumeMeta(screenUploader),
    },
    camera: {
      ...sessionTrackState.current.camera,
      inMemoryChunkCount: cameraChunks.current.length,
      hasDurableLocalChunks: cameraChunkStoreReadyRef.current,
      uploader: getUploaderResumeMeta(cameraUploader),
    },
    audio: {
      ...sessionTrackState.current.audio,
      inMemoryChunkCount: audioChunks.current.length,
      hasDurableLocalChunks: audioChunkStoreReadyRef.current,
      uploader: null,
      hasUploader: Boolean(audioUploader.current),
    },
  });

  const setPipelineState = async (step, extra = {}) => {
    const state = {
      step,
      ts: Date.now(),
      projectId: extra.projectId || null,
      sceneId: extra.sceneId || null,
      status: extra.status || null,
      details: extra.details || null,
    };
    try {
      await chrome.storage.local.set({ recorderPipelineState: state });
    } catch {}
  };

  const getOrCreateSceneId = async ({ forceNew = false } = {}) => {
    try {
      const { sceneId, sceneIdStatus } = await chrome.storage.local.get([
        "sceneId",
        "sceneIdStatus",
      ]);
      if (!forceNew && sceneId && sceneIdStatus === "recording") {
        return sceneId;
      }
    } catch {}
    const next = crypto.randomUUID();
    try {
      await chrome.storage.local.set({
        sceneId: next,
        sceneIdStatus: "recording",
      });
    } catch {}
    return next;
  };

  const markSceneComplete = async (sceneId) => {
    if (!sceneId || supersededTake()) return;
    try {
      await chrome.storage.local.set({
        sceneIdStatus: "completed",
        lastCompletedSceneId: sceneId,
      });
    } catch {}
  };

  const getSceneCreateStatus = async (sceneId) => {
    if (!sceneId) return null;
    const key = `sceneCreateStatus:${sceneId}`;
    const result = await chrome.storage.local.get([key]);
    return result?.[key] || null;
  };

  const setSceneCreateStatus = async (sceneId, status, extra = {}) => {
    if (!sceneId) return;
    const key = `sceneCreateStatus:${sceneId}`;
    await chrome.storage.local.set({
      [key]: {
        status,
        updatedAt: Date.now(),
        ...extra,
      },
    });
  };

  const linkMediaToScene = async (projectId, sceneId, mediaId) => {
    if (!projectId || !sceneId || !mediaId) return;
    const { screenityToken } = await chrome.storage.local.get([
      "screenityToken",
    ]);
    await fetch(`${API_BASE}/media/${mediaId}/scene/`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        ...(screenityToken
          ? { Authorization: `Bearer ${screenityToken}` }
          : {}),
      },
      body: JSON.stringify({ projectId, sceneId }),
    });
  };

  const confirmLinkedMedia = async (projectId, sceneId, mediaIds = []) => {
    const filtered = mediaIds.filter(Boolean);
    if (!projectId || !sceneId || filtered.length === 0) return;
    const { screenityToken } = await chrome.storage.local.get([
      "screenityToken",
    ]);
    await fetch(`${API_BASE}/media/confirm-linked/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(screenityToken
          ? { Authorization: `Bearer ${screenityToken}` }
          : {}),
      },
      body: JSON.stringify({ mediaIds: filtered, projectId, sceneId }),
    });
  };

  const ensureMediaLinked = async ({ projectId, sceneId, mediaIds }) => {
    const filtered = (mediaIds || []).filter(Boolean);
    if (!projectId || !sceneId || filtered.length === 0) return;
    await Promise.allSettled(
      filtered.map((mediaId) => linkMediaToScene(projectId, sceneId, mediaId))
    );
    await confirmLinkedMedia(projectId, sceneId, filtered);
  };

  const recoverScene = async ({
    projectId,
    sceneId,
    screenMediaId,
    cameraMediaId,
    audioMediaId,
    audioLayout = null,
    durations = null,
    dimensions = null,
  }) => {
    if (!projectId || !sceneId) return { ok: false, error: "missing-ids" };
    const mediaIds = [screenMediaId, cameraMediaId, audioMediaId].filter(
      Boolean
    );
    const { screenityToken } = await chrome.storage.local.get([
      "screenityToken",
    ]);
    const res = await fetch(`${API_BASE}/videos/${projectId}/recover-scene/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(screenityToken
          ? { Authorization: `Bearer ${screenityToken}` }
          : {}),
      },
      body: JSON.stringify({
        sceneId,
        mediaIds,
        screenMediaId: screenMediaId || null,
        cameraMediaId: cameraMediaId || null,
        audioMediaId: audioMediaId || null,
        ...(audioLayout ? { audioLayout } : {}),
        // Server stamps these onto media docs so scenes land with the
        // real length instead of waiting for Bunny's encoded webhook.
        durations: durations || undefined,
        dimensions: dimensions || undefined,
      }),
    });
    if (!res.ok) {
      const errorText = await res.text();
      return {
        ok: false,
        status: res.status,
        error: errorText || "recover-scene-failed",
      };
    }
    // The server files the take under its own scene when the media carry no
    // pre-allocated one.
    const body = await res.json().catch(() => null);
    // recover-scene files a scene for every orphaned pending media in the
    // project, so the ids can belong to other takes: only the scene holding
    // this take's own media is this take's.
    const filedIds = (Array.isArray(body?.sceneIds) ? body.sceneIds : []).filter(
      (id) => typeof id === "string" && id
    );
    const takeMedia = [screenMediaId, cameraMediaId].filter(Boolean);
    const scenes = takeMedia.length
      ? await fetchScenes({ projectId }, screenityToken).catch(() => null)
      : null;
    const lookedUp = !!scenes && typeof scenes === "object";
    const holds = (s) =>
      takeMedia.includes(s?.screen?.mediaId) ||
      takeMedia.includes(s?.camera?.mediaId);
    if (filedIds.length) {
      const own = lookedUp ? filedIds.find((id) => holds(scenes[id])) : null;
      if (own) return { ok: true, sceneId: own };
      // Nothing verifiable: one id is the take's, several are a guess.
      return { ok: true, sceneId: filedIds.length === 1 ? filedIds[0] : null };
    }
    // A scene that already existed answers with no ids, and may sit under
    // another id than the minted one. The scene holding the take's screen or
    // camera media is the real one; unresolved keeps the minted id.
    if (!lookedUp) return { ok: true, sceneId: null };
    if (holds(scenes[sceneId])) return { ok: true, sceneId };
    const holder = Object.keys(scenes).find((id) => holds(scenes[id]));
    return { ok: true, sceneId: holder || null };
  };

  // Tab keep-alive: Chrome throttles/freezes background tabs after ~5 minutes
  // of inactivity. Multi-layered signals (silent audio, web lock, mediaSession)
  // are needed because throttling stacks them.
  const startTabKeepAlive = () => {
    if (IS_OFFSCREEN_HOST) return;

    // The pinned cloudrecorder tab isn't visible while recording the source
    // tab, so without keepalive the renderer backgrounds and the encode loop
    // lags into VFR. Layers live in utils/tabKeepalive.js.
    if (!keepAliveHandle.current) {
      keepAliveHandle.current = startTabKeepalive();
    }

    chrome.runtime.sendMessage({
      type: "set-tab-auto-discardable",
      discardable: false,
    });
    chrome.runtime
      .sendMessage({ type: "start-recorder-keepalive-alarm" })
      .catch(() => {});
  };

  const stopTabKeepAlive = () => {
    try {
      if (keepAliveHandle.current) {
        stopTabKeepalive(keepAliveHandle.current);
        keepAliveHandle.current = null;
      }

      chrome.runtime.sendMessage({
        type: "set-tab-auto-discardable",
        discardable: true,
      });
      chrome.runtime
        .sendMessage({ type: "stop-recorder-keepalive-alarm" })
        .catch((err) => {
          // Surface failures: a leftover alarm can outlive the recording and re-wake the SW.
          console.warn(
            "[CloudRecorder] stop-recorder-keepalive-alarm failed",
            err
          );
        });

      chrome.runtime
        .sendMessage({ type: "cancel-first-chunk-watchdog" })
        .catch((err) => {
          console.warn(
            "[CloudRecorder] cancel-first-chunk-watchdog failed",
            err
          );
        });

      if (globalThis.SCREENITY_VERBOSE_LOGS) {
        if (DEBUG_START_FLOW) {
          console.log("[CloudRecorder] Tab keep-alive stopped");
        }
      }
    } catch (err) {
      console.warn("[CloudRecorder] Failed to stop tab keep-alive:", err);
    }
  };

  const logScreenTrackEvent = async (event, track) => {
    try {
      const settings = track?.getSettings?.() || {};
      const now = Date.now();
      const data = {
        event,
        ts: now,
        label: track?.label || null,
        readyState: track?.readyState || null,
        muted: track?.muted || false,
        settings,
      };
      const { screenTrackLog = [] } = await chrome.storage.local.get([
        "screenTrackLog",
      ]);
      const next = [...screenTrackLog, data].slice(-50);
      chrome.storage.local.set({ screenTrackLog: next });
    } catch (err) {
      console.warn("Failed to log screen track event", err);
    }
  };

  const bindScreenTrack = (track) => {
    if (!track) return;
    screenTrackLostRef.current = false;
    screenTrackMutedSinceRef.current = null;
    screenTrackMuteReportedRef.current = false;
    // Capture identity from the bound track (fires on every acquisition path).
    // Enums and booleans only, no track.label/title/URL.
    try {
      const trackSettings = track.getSettings?.() || {};
      captureContextRef.current = {
        recordingType: recordingType.current || null,
        displaySurface: trackSettings.displaySurface || null,
        screenSurface: trackSettings.displaySurface || null,
        isTab: !!isTab.current,
        region: Boolean(regionRef.current),
      };
      logForensicEvent("capture-context");
    } catch {}
    logScreenTrackEvent("track-start", track);

    track.onended = () => {
      screenTrackLostRef.current = true;
      logScreenTrackEvent("track-ended", track);
      const label = track?.label || null;

      const diagnosticInfo = {
        reason: "screen-track-ended",
        tabId: recordingTabId.current || null,
        label,
        readyState: track?.readyState || null,
        ts: Date.now(),
        isTab: isTab.current,
        recordingType: recordingType.current,
        isIframe: IS_IFRAME_CONTEXT,
        documentHidden: document.hidden,
        documentVisibility: document.visibilityState,
        recorderState: screenRecorder.current?.state || null,
        hasChunks: hasChunks.current,
        chunkCount: index.current,
        lastChunkTime: lastTimecode.current,
        timeSinceLastChunk: lastTimecode.current
          ? Date.now() - lastTimecode.current
          : null,
      };

      console.error("🔴 Screen track ended unexpectedly!", diagnosticInfo);

      // Forward to remote, redacting the window/tab label the local diag keeps.
      logForensicEvent("screen-track-ended", {
        readyState: track?.readyState || null,
        hasChunks: hasChunks.current,
      });

      chrome.storage.local.set({
        screenTrackLost: true,
        lastTrackEndedEvent: diagnosticInfo,
        lastTrackEnded: diagnosticInfo,
      });

      // Track end means we'd record frozen/black video silently; stop instead.
      if (!isFinishing.current && !sentLast.current) {
        console.warn("⚠️ Screen track ended - stopping recording");
        stopRecording(true, "screen-track-ended");
      }
    };

    track.onmute = () => {
      screenTrackLostRef.current = true;
      logScreenTrackEvent("track-muted", track);
      logForensicEvent("screen-track-muted");
    };
    track.onunmute = () => {
      screenTrackLostRef.current = false;
      logScreenTrackEvent("track-unmuted", track);
      logForensicEvent("screen-track-unmuted");
    };

    startScreenTrackMonitor();
  };

  // Camera-track lifecycle listener. Unlike bindScreenTrack, a camera
  // unplug doesn't tear down the recording: screen + audio are still
  // healthy, so we only log diag and surface a non-fatal toast.
  const bindCameraTrack = (track) => {
    if (!track) return;
    try {
      // onmute only fires on a transition. A camera held by another app hands
      // back a live-but-muted track that delivers no frames and never fires it.
      if (track.muted === true || track.readyState !== "live") {
        try {
          chrome.runtime.sendMessage({
            type: "diag-forward",
            event: "cloudrecorder-camera-track-dead-at-bind",
            data: {
              label: track?.label || null,
              readyState: track?.readyState || null,
              muted: Boolean(track.muted),
              enabled: Boolean(track.enabled),
              ts: Date.now(),
            },
          });
        } catch {}
      }
      track.onended = () => {
        const diag = {
          reason: "camera-track-ended",
          label: track?.label || null,
          readyState: track?.readyState || null,
          ts: Date.now(),
          hasChunks: hasChunks.current,
          recorderState: cameraRecorder.current?.state || null,
        };
        console.warn(
          "🔴 Camera track ended unexpectedly (e.g. USB unplug)",
          diag
        );
        try {
          chrome.runtime.sendMessage({
            type: "diag-forward",
            event: "cloudrecorder-camera-track-ended",
            data: diag,
          });
        } catch {}
      };
      track.onmute = () => {
        try {
          chrome.runtime.sendMessage({
            type: "diag-forward",
            event: "cloudrecorder-camera-track-muted",
            data: { label: track?.label || null },
          });
        } catch {}
      };
    } catch {}
  };

  const startScreenTrackMonitor = () => {
    if (screenTrackMonitor.current) clearInterval(screenTrackMonitor.current);
    screenTrackMonitor.current = setInterval(() => {
      const track = screenStream.current?.getVideoTracks?.()[0] || null;
      if (!track) return;
      if (track.readyState === "ended" && !screenTrackLostRef.current) {
        screenTrackLostRef.current = true;
        logScreenTrackEvent("monitor-ended", track);

        if (!isFinishing.current && !sentLast.current) {
          console.warn(
            "⚠️ Screen track monitor detected ended track - stopping recording"
          );
          stopRecording(true, "screen-track-monitor-ended");
        }
        return;
      }

      // `muted` with readyState still "live" delivers nothing, but the
      // static-frame fallback keeps re-encoding the last frame so every other
      // guard sees a healthy recording. Observe-only: mute fires transiently
      // (crbug 40200910), so stopping here would kill recoverable sessions.
      const muted = track.muted === true;
      if (muted && !screenTrackMutedSinceRef.current) {
        screenTrackMutedSinceRef.current = Date.now();
      } else if (!muted && screenTrackMutedSinceRef.current) {
        logForensicEvent("screen-track-mute-cleared", {
          mutedMs: Date.now() - screenTrackMutedSinceRef.current,
        });
        screenTrackMutedSinceRef.current = null;
        screenTrackMuteReportedRef.current = false;
      }
      if (
        muted &&
        screenTrackMutedSinceRef.current &&
        !screenTrackMuteReportedRef.current &&
        Date.now() - screenTrackMutedSinceRef.current >= 10000
      ) {
        // Once per sustained mute, not every 5s tick.
        screenTrackMuteReportedRef.current = true;
        logScreenTrackEvent("monitor-muted-sustained", track);
        logForensicEvent("screen-track-muted-sustained", {
          mutedMs: Date.now() - screenTrackMutedSinceRef.current,
        });
      }
    }, 5000);
  };

  const ensureChunkStoreReady = async () => {
    if (idbReadyRef.current) return true;
    const sessionId = ensureRecordingSessionId();
    storageOpfsSessionId = sessionId;
    try {
      const result = await chooseChunksStore({ sessionId, track: "screen" });
      chunksStore = result.store;
      storageBackends.screen = result.backend;
      storageFallbackReason =
        result.backend === "idb" ? result.fallbackReason || "other" : null;
      if (priorJournalIncompleteAtStart === null) {
        try {
          priorJournalIncompleteAtStart = priorJournalIncomplete(
            (await chrome.storage.local.get(null)) || {},
            { excludeSessionId: sessionId }
          );
        } catch {}
      }
      if (result.backend === "idb") {
        // chooseChunksStore returned IDB without probing it; verify writability
        // here so the failure path matches the previous behaviour.
        await chunksStore.setItem("__probe", { ts: Date.now() });
        await chunksStore.removeItem("__probe");
      }
      idbReadyRef.current = true;
      void emitUploadTelemetry("upload_local_backup_enabled", {
        backupType: "screen",
        storageBackend: result.backend,
        storageInitMs: result.initMs,
        storageFallbackReason,
        priorJournalIncomplete: priorJournalIncompleteAtStart,
      });
      return true;
    } catch (err) {
      fatalErrorRef.current = true;
      void emitUploadTelemetry("upload_local_backup_unavailable", {
        backupType: "screen",
        storageBackend: storageBackends.screen,
        error: err?.message || String(err),
      });
      sendRecordingError("Local storage is blocked. Recording cannot start.");
      return false;
    }
  };

  const ensureSideChunkStoreReady = async (track, readyRef, setStore) => {
    if (readyRef.current) return true;
    const sessionId = ensureRecordingSessionId();
    storageOpfsSessionId = sessionId;
    try {
      const result = await chooseChunksStore({ sessionId, track });
      setStore(result.store);
      storageBackends[track] = result.backend;
      if (result.backend === "idb") {
        await result.store.setItem("__probe", { ts: Date.now() });
        await result.store.removeItem("__probe");
      }
      readyRef.current = true;
      void emitUploadTelemetry("upload_local_backup_enabled", {
        backupType: track,
        storageBackend: result.backend,
        storageInitMs: result.initMs,
      });
      return true;
    } catch (err) {
      readyRef.current = false;
      void emitUploadTelemetry("upload_local_backup_degraded", {
        backupType: track,
        storageBackend: storageBackends[track],
        error: err?.message || String(err),
      });
      return false;
    }
  };

  const ensureAudioChunkStoreReady = () =>
    ensureSideChunkStoreReady("audio", audioChunkStoreReadyRef, (store) => {
      audioChunksStore = store;
    });

  const clearSideChunkStore = async (track, indexRef, getStore, reason) => {
    indexRef.current = 0;
    // Clear unconditionally: if IDB degraded mid-session the ready flag is false,
    // but partial chunks written before degradation must still be cleared.
    if (await idbClearBlocked(storageBackends[track], track)) return;
    try {
      await getStore().clear();
      console.info(
        `[CloudRecorder] clear${track === "audio" ? "Audio" : "Camera"}ChunkStore:`,
        reason
      );
    } catch (err) {
      console.warn(`Failed to clear ${track} chunk store:`, err);
    }
  };

  const clearAudioChunkStore = (reason = "unknown") =>
    clearSideChunkStore(
      "audio",
      audioChunkIndexRef,
      () => audioChunksStore,
      reason
    );

  const ensureCameraChunkStoreReady = () =>
    ensureSideChunkStoreReady("camera", cameraChunkStoreReadyRef, (store) => {
      cameraChunksStore = store;
    });

  const clearCameraChunkStore = (reason = "unknown") =>
    clearSideChunkStore(
      "camera",
      cameraChunkIndexRef,
      () => cameraChunksStore,
      reason
    );

  // Bounded so a hung store can't hold the chunk handler forever.
  const writeChunkDurably = (store, key, value) => {
    let timer = null;
    const write = Promise.race([
      store.setItem(key, value),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("local-chunk-write-timeout")),
          LOCAL_CHUNK_WRITE_TIMEOUT_MS
        );
      }),
    ]);
    // Returned as is: a .finally() wrapper would add ticks to every chunk.
    const stop = () => clearTimeout(timer);
    write.then(stop, stop);
    return write;
  };

  const PENDING_DURABLE_TRACKS = {
    screen: {
      store: () => chunksStore,
      key: (i) => `chunk_${i}`,
      uploader: () => screenUploader.current,
    },
    camera: {
      store: () => cameraChunksStore,
      key: (i) => `camera_chunk_${i}`,
      uploader: () => cameraUploader.current,
    },
    audio: {
      store: () => audioChunksStore,
      key: (i) => `audio_chunk_${i}`,
      uploader: () => audioUploader.current,
    },
  };
  const pendingDurableBusy = useRef({});

  // A store that let a write time out is not asked again for one timeout, so
  // a hung disk costs the chunks behind it nothing instead of 10 s each.
  // Until a write succeeds, one write at a time probes it.
  const noteDurableWriteFailed = (track, err) => {
    if (err?.message === "local-chunk-write-timeout") {
      durableBackoffUntilRef.current[track] =
        Date.now() + LOCAL_CHUNK_WRITE_TIMEOUT_MS;
    }
  };
  const durableBackingOff = (track) =>
    Date.now() < (durableBackoffUntilRef.current[track] || 0);
  const beginDurableWrite = (track) => {
    if (durableBackoffUntilRef.current[track]) {
      durableBackoffUntilRef.current[track] =
        Date.now() + LOCAL_CHUNK_WRITE_TIMEOUT_MS;
    }
  };
  const noteDurableWriteOk = (track) => {
    if (durableBackoffUntilRef.current[track]) {
      durableBackoffUntilRef.current[track] = 0;
    }
  };

  // A chunk whose local write failed lives only in memory and the uploader's
  // queue. Each later chunk and Stop retry it, oldest first, until it is on
  // disk or the server's offset covers it. The first failure ends the pass.
  const retryPendingDurable = async (track, { force = false } = {}) => {
    const list = pendingDurableRef.current[track];
    if (!list?.length || pendingDurableBusy.current[track]) return;
    if (!force && durableBackingOff(track)) return;
    pendingDurableBusy.current[track] = true;
    const cfg = PENDING_DURABLE_TRACKS[track];
    try {
      while (list.length) {
        const entry = list[0];
        const confirmedTo = Number(cfg.uploader()?.lastServerOffset) || 0;
        if (entry.endByte > 0 && entry.endByte <= confirmedTo) {
          list.shift();
          continue;
        }
        try {
          beginDurableWrite(track);
          await writeChunkDurably(cfg.store(), cfg.key(entry.index), entry.value);
          noteDurableWriteOk(track);
        } catch (err) {
          noteDurableWriteFailed(track, err);
          return;
        }
        list.shift();
        diagForward("pending-chunk-written", { track, index: entry.index });
      }
    } finally {
      pendingDurableBusy.current[track] = false;
    }
  };

  const pendingDurableBytes = () =>
    Object.values(pendingDurableRef.current).reduce(
      (n, list) =>
        n + list.reduce((m, e) => m + (Number(e.value?.chunk?.size) || 0), 0),
      0
    );

  const notePendingDurable = (track, index, value) => {
    const held = pendingDurableBytes();
    if (held + (Number(value?.chunk?.size) || 0) > PENDING_DURABLE_MAX_BYTES) {
      notePendingDurableCapped(track, index, held);
      return null;
    }
    const entry = { index, value, endByte: 0 };
    pendingDurableRef.current[track].push(entry);
    return entry;
  };

  // The local copy now has a hole from this chunk on. Said once per take, and
  // the first missing index per track goes on the snapshot.
  const notePendingDurableCapped = (track, index, heldBytes) => {
    if (Number.isInteger(pendingDurableGapRef.current[track])) return;
    const first = Object.keys(pendingDurableGapRef.current).length === 0;
    pendingDurableGapRef.current[track] = index;
    void persistSessionState({
      localCopyGap: { ...pendingDurableGapRef.current },
    }).catch(() => {});
    if (!first) return;
    console.warn(
      `[CloudRecorder] local copy incomplete from ${track} chunk ${index}: ${heldBytes} bytes already waiting for the disk`
    );
    void emitUploadTelemetry("upload_local_backup_degraded", {
      backupType: track,
      reason: "pending-durable-cap",
    });
    diagForward("pending-durable-capped", { track, index, heldBytes });
    const why =
      chrome.i18n.getMessage("toastLocalCopyIncomplete") ||
      "Local backup stopped. If the upload fails, part of this recording can't be recovered.";
    // The background only logs a stream-warning; the toast is what the user sees.
    chrome.runtime
      .sendMessage({ type: "show-toast", message: why, timeout: 10000 })
      .catch(() => {});
    chrome.runtime
      .sendMessage({ type: "recording-error", error: "stream-warning", why })
      .catch(() => {});
  };

  const currentPrefixBudget = () =>
    resolvePrefixBudget({
      headroom: storagePressureRef.current.headroom,
      transportCapBytes: LOCAL_SCREEN_PLAYBACK_MAX_BYTES,
      comfortBytes: CHUNK_PURGE_COMFORT_HEADROOM_BYTES,
      lowBytes: STORAGE_LOW_HEADROOM_BYTES,
    });

  const currentPurgeMode = () =>
    resolvePurgeMode({
      headroom: storagePressureRef.current.headroom,
      lowBytes: STORAGE_LOW_HEADROOM_BYTES,
    });

  // chunk_0 stays: it's the init segment the crash-recovery and Download
  // paths need. Unconfirmed chunks stay too, see selectPrefixChunksToDrop.
  const dropRetainedPrefix = async (
    store,
    keyPrefix,
    uploader,
    rangesRef,
    confirmedOffset = null,
    markIndex = Infinity
  ) => {
    const prefix = screenRetainedPrefixRef.current;
    const selected = selectPrefixChunksToDrop({
      prefix,
      lastServerOffset:
        confirmedOffset ?? (Number(uploader?.lastServerOffset) || 0),
      safetyWindowBytes: CHUNK_PURGE_SAFETY_WINDOW_BYTES,
    });
    const keptUnconfirmed = selected.keptUnconfirmed;
    const drop = selected.drop.filter((i) => i <= markIndex);
    // Stop offering local playback either way: the opening is about to be
    // partly gone, so an offer built from it would not decode.
    screenRetainedPrefixRef.current = {
      chunks: 0,
      bytes: 0,
      dropped: true,
      endBytes: [],
    };
    if (!drop.length) return;

    const endBytes = prefix.endBytes || [];
    let removed = 0;
    let freedBytes = 0;
    for (const i of drop) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await store.removeItem(`${keyPrefix}${i}`);
      } catch (err) {
        console.warn(
          `[CloudRecorder] purge retained prefix chunk_${i} failed`,
          err
        );
        break;
      }
      removed += 1;
      freedBytes += (endBytes[i] || 0) - (endBytes[i - 1] || 0);
    }
    if (removed > 0) {
      // The trailing pass below still sees these entries otherwise and bills
      // the same bytes a second time.
      const dropped = new Set(drop.slice(0, removed));
      const tracked = rangesRef?.current;
      if (Array.isArray(tracked)) {
        for (let i = tracked.length - 1; i >= 0; i -= 1) {
          if (dropped.has(tracked[i]?.index)) tracked.splice(i, 1);
        }
      }
      chunksPurgedDuringRecordingRef.current = true;
      screenChunksPurgedCountRef.current += removed;
      // Only what actually left disk, or the heartbeat reports reclaimed
      // space that is still occupied.
      chunksPurgedBytesRef.current += freedBytes;
      console.info(
        "[CloudRecorder] Dropped retained playback prefix under storage pressure",
        {
          removed,
          freedBytes,
          keptUnconfirmed,
          headroom: storagePressureRef.current.headroom,
        }
      );
    }
  };

  // Where a track's chunks on disk pick up after the purged gap. Resume can't
  // place the bytes that follow a gap without it.
  const persistPurgeMark = (track, entry) => {
    // Screen and camera share one key, so writes run one at a time or one
    // track can put back the other's older mark after its chunks are gone.
    const run = purgeMarkChainRef.current.then(() =>
      writePurgeMark(track, entry)
    );
    purgeMarkChainRef.current = run.catch(() => false);
    return run;
  };

  const writePurgeMark = async (track, entry) => {
    const sessionId = recorderSession.current?.id;
    if (!sessionId) return false;
    if ((purgeMarksRef.current[track]?.index ?? -1) >= entry.index) return true;
    const key = `chunkPurgeMarks:${sessionId}`;
    const next = {
      ...purgeMarksRef.current,
      [track]: { index: entry.index, endByte: entry.endByte },
    };
    try {
      await chrome.storage.local.set({ [key]: next });
      // The offscreen storage proxy swallows a failed write, so only a read
      // back proves the mark exists before anything is deleted.
      const { [key]: stored } = await chrome.storage.local.get([key]);
      if (stored?.[track]?.index !== entry.index) return false;
    } catch {
      return false;
    }
    purgeMarksRef.current = next;
    return true;
  };

  // Purge IDB chunks Bunny has confirmed. chunk_0 (webm init segment) is preserved.
  const purgeConfirmedChunks = async (
    store,
    rangesRef,
    uploader,
    keyPrefix,
    trackLabel
  ) => {
    if (!uploader || !rangesRef.current.length) return;
    const mode = currentPurgeMode();
    purgeModeRef.current = mode;
    if (purgeInFlightRef.current[trackLabel]) return;
    purgeInFlightRef.current[trackLabel] = true;
    try {
      await runPurgePass(
        store,
        rangesRef,
        uploader,
        keyPrefix,
        trackLabel,
        mode
      );
    } finally {
      purgeInFlightRef.current[trackLabel] = false;
    }
  };

  const runPurgePass = async (
    store,
    rangesRef,
    uploader,
    keyPrefix,
    trackLabel,
    mode
  ) => {
    const isScreen = trackLabel === "screen";
    // Bytes the server only acknowledged stay on disk until Bunny confirms the
    // take, unless the disk is known to be short. An unknown estimate keeps all.
    if (
      !mayPurgeAcknowledgedChunks({
        headroom: storagePressureRef.current.headroom,
        comfortBytes: CHUNK_PURGE_COMFORT_HEADROOM_BYTES,
      })
    ) {
      return;
    }
    // A deferred close needs the whole camera file on disk, so keep it like the
    // screen's opening until headroom runs low or the same 8 GB bound is hit.
    if (
      !isScreen &&
      mode !== "all" &&
      storageBackends.camera === "opfs" &&
      deferFinalizeHostAllowed() &&
      (Number(uploader.totalBytes) || 0) <= LOCAL_SCREEN_PLAYBACK_MAX_BYTES
    ) {
      return;
    }
    // One reading per pass. A PATCH landing mid-pass would otherwise widen the
    // deletes past the mark just saved.
    const confirmedOffset = Number(uploader.lastServerOffset) || 0;
    const { untrack: confirmed } = selectChunksToPurge({
      ranges: rangesRef.current,
      lastServerOffset: confirmedOffset,
      safetyWindowBytes: CHUNK_PURGE_SAFETY_WINDOW_BYTES,
      prefixChunks: 0,
    });
    // Written before anything leaves disk, so a crash can't leave a gap
    // resume has no position for.
    const lastConfirmed = confirmed[confirmed.length - 1];
    if (lastConfirmed && !(await persistPurgeMark(trackLabel, lastConfirmed))) {
      return;
    }
    const markIndex = purgeMarksRef.current[trackLabel]?.index ?? -1;
    if (isScreen && mode === "all") {
      await dropRetainedPrefix(
        store,
        keyPrefix,
        uploader,
        rangesRef,
        confirmedOffset,
        markIndex
      );
    }
    const ranges = rangesRef.current;
    const { untrack, purge } = selectChunksToPurge({
      ranges,
      lastServerOffset: confirmedOffset,
      safetyWindowBytes: CHUNK_PURGE_SAFETY_WINDOW_BYTES,
      prefixChunks: isScreen ? screenRetainedPrefixRef.current.chunks : 0,
    });
    if (!untrack.length) return;
    let purgedCount = 0;
    let purgedBytes = 0;
    for (const entry of purge) {
      if (entry.index > markIndex) break;
      try {
        // eslint-disable-next-line no-await-in-loop
        await store.removeItem(`${keyPrefix}${entry.index}`);
      } catch (err) {
        console.warn(
          `[CloudRecorder] purge ${trackLabel} chunk_${entry.index} failed`,
          err
        );
        break;
      }
      purgedCount++;
      purgedBytes += entry.size || 0;
    }
    // Stop at the first chunk whose delete failed so it's retried next pass.
    // Retained chunks leave the tracking list even though their files stay.
    const consumed =
      purgedCount === purge.length
        ? untrack.length
        : untrack.indexOf(purge[purgedCount]);
    // splice, not reassignment: this runs un-awaited while ondataavailable
    // pushes new ranges onto the tail.
    ranges.splice(0, Math.max(0, consumed));
    if (purgedCount > 0) {
      if (!lowDiskReleaseLoggedRef.current) {
        lowDiskReleaseLoggedRef.current = true;
        void emitUploadTelemetry("upload_local_released_unconfirmed", {
          reason: "low-disk",
        });
      }
      chunksPurgedDuringRecordingRef.current = true;
      chunksPurgedBytesRef.current += purgedBytes;
      if (trackLabel === "screen") {
        screenChunksPurgedCountRef.current += purgedCount;
      } else if (trackLabel === "camera") {
        cameraChunksPurgedCountRef.current += purgedCount;
      }
    }
  };

  const clearLocalScreenPlaybackOffer = async (reason = "unknown") => {
    const existingOffer = localScreenPlaybackOfferRef.current;
    localScreenPlaybackOfferRef.current = null;
    try {
      const result = await chrome.runtime.sendMessage({
        type: "cloud-local-playback-clear",
        offerId: existingOffer?.offerId || null,
        reason,
      });
      if (result?.ok) {
        console.info("[CloudRecorder] Cleared local screen playback offer", {
          reason,
          offerId: existingOffer?.offerId || null,
        });
      }
    } catch (err) {
      console.warn(
        "[CloudRecorder] Failed to clear local screen playback offer",
        {
          reason,
          error: err?.message || err,
        }
      );
    }
  };

  // BG turns this into a /log/upload-event. chrome.storage.local alone told
  // us nothing about whether local playback actually worked.
  const reportLocalPlaybackOutcome = (outcome, detail = {}) => {
    try {
      chrome.runtime
        .sendMessage({
          type: "cloud-local-playback-report",
          outcome,
          recordingSessionId:
            recorderSession.current?.id || recordingSessionId.current || null,
          ...detail,
        })
        .catch(() => {});
    } catch {}
  };

  const registerLocalScreenPlaybackOffer = async ({
    projectId,
    sceneId,
    uploadMeta,
  }) => {
    if (!projectId || !sceneId) {
      return null;
    }

    let storeChunkCount = 0;
    try {
      storeChunkCount = await chunksStore.length();
    } catch {
      storeChunkCount = 0;
    }
    if (!storeChunkCount) {
      console.info(
        "[CloudRecorder] Local-first screen offer unavailable: no local chunks",
        {
          projectId,
          sceneId,
        }
      );
      reportLocalPlaybackOutcome("skipped", {
        projectId,
        sceneId,
        reason: "no-local-chunks",
      });
      return null;
    }

    const totalBytes =
      screenUploader.current?.offset ||
      sessionTrackState.current?.screen?.bytesRecorded ||
      0;
    if (!totalBytes || totalBytes <= 0) {
      console.info(
        "[CloudRecorder] Local-first screen offer unavailable: no byte estimate",
        {
          projectId,
          sceneId,
          chunkCount: storeChunkCount,
        }
      );
      reportLocalPlaybackOutcome("skipped", {
        projectId,
        sceneId,
        reason: "no-byte-estimate",
        chunkCount: storeChunkCount,
      });
      return null;
    }

    const plan = resolveLocalPlaybackPlan({
      // The camera purge sets the shared flag too, which marked a fully
      // retained screen source partial and sent the editor to a 404.
      purged: screenChunksPurgedCountRef.current > 0,
      prefix: screenRetainedPrefixRef.current,
      totalBytes,
      storeChunkCount,
      maxBytes: LOCAL_SCREEN_PLAYBACK_MAX_BYTES,
    });
    if (!plan.chunkCount || !plan.availableBytes) {
      console.info("[CloudRecorder] Local-first screen offer skipped", {
        projectId,
        sceneId,
        reason: plan.reason,
        totalBytes,
        storeChunkCount,
        purgedScreenChunks: screenChunksPurgedCountRef.current,
        purgedBytes: chunksPurgedBytesRef.current,
      });
      reportLocalPlaybackOutcome("skipped", {
        projectId,
        sceneId,
        reason: plan.reason,
        totalBytes,
        chunkCount: storeChunkCount,
        purgeMode: purgeModeRef.current,
      });
      return null;
    }

    const chunkCount = plan.chunkCount;
    const estimatedBytes = plan.availableBytes;

    const now = Date.now();
    const screenBackend = storageBackends.screen || "idb";
    const offerOpfsSessionId =
      screenBackend === "opfs"
        ? storageOpfsSessionId ||
          recorderSession.current?.opfsSessionId ||
          recorderSession.current?.id ||
          null
        : null;
    const screenContainer = trackContainers.screen || "video/webm";
    const nextOffer = {
      offerId: crypto.randomUUID(),
      projectId,
      sceneId,
      recordingSessionId:
        recorderSession.current?.id || recordingSessionId.current || null,
      trackType: "screen",
      chunkCount,
      estimatedBytes,
      // partial = the offer covers only the opening of the recording, so the
      // editor falls back to the remote URL at the end.
      partial: plan.partial,
      availableBytes: estimatedBytes,
      totalBytes,
      mediaId: uploadMeta?.screen?.mediaId || null,
      bunnyVideoId: uploadMeta?.screen?.videoId || null,
      createdAt: now,
      expiresAt: now + LOCAL_SCREEN_PLAYBACK_TTL_MS,
      status: "available",
      source:
        screenBackend === "opfs"
          ? "opfs-screen-chunks"
          : "indexeddb-screen-chunks",
      storageBackend: screenBackend,
      opfsSessionId: offerOpfsSessionId,
      // Container drives the mimeType the editor uses for `<video>`. WebM
      // for the legacy MediaRecorder path, MP4 for the WebCodecs path.
      container: screenContainer,
      encoderKind: encoderKinds.screen || "mediarecorder",
    };

    try {
      const result = await chrome.runtime.sendMessage({
        type: "cloud-local-playback-register",
        offer: nextOffer,
      });
      if (result?.ok && result.offer) {
        localScreenPlaybackOfferRef.current = result.offer;
        console.info("[CloudRecorder] Local-first screen offer registered", {
          projectId,
          sceneId,
          offerId: result.offer.offerId,
          chunkCount: result.offer.chunkCount,
          estimatedBytes: result.offer.estimatedBytes,
          partial: result.offer.partial,
          totalBytes,
          expiresAt: result.offer.expiresAt,
        });
        return result.offer;
      }
      reportLocalPlaybackOutcome("skipped", {
        projectId,
        sceneId,
        reason: result?.error || "register-rejected",
        chunkCount,
        availableBytes: estimatedBytes,
        totalBytes,
        partial: plan.partial,
        purgeMode: purgeModeRef.current,
      });
    } catch (err) {
      console.warn(
        "[CloudRecorder] Failed to register local-first screen offer",
        {
          projectId,
          sceneId,
          error: err?.message || err,
        }
      );
      reportLocalPlaybackOutcome("skipped", {
        projectId,
        sceneId,
        reason: "register-failed",
        chunkCount,
        availableBytes: estimatedBytes,
        totalBytes,
        partial: plan.partial,
      });
    }

    return null;
  };

  // Mislabelling mp4 chunks as webm breaks decodeAudioData (and so the
  // silence check) plus the recovery download's extension.
  const audioBlobType = () =>
    trackContainers.audio === "audio/mp4" ? "audio/mp4" : "audio/webm";

  const buildAudioBlobFromDurableStore = async () => {
    // Try IDB even if audioChunkStoreReadyRef is false: partial pre-degradation
    // data is more complete than the 8-chunk memory window.
    try {
      const recovered = [];
      await audioChunksStore.iterate((value) => {
        if (value?.chunk) {
          recovered.push(value);
        }
      });
      recovered.sort((a, b) => (a.index || 0) - (b.index || 0));
      if (recovered.length > 0) {
        console.info(
          "[CloudRecorder] buildAudioBlobFromDurableStore: using IDB",
          {
            chunks: recovered.length,
            storeWasReady: audioChunkStoreReadyRef.current,
          }
        );
        return createBlobFromChunks(
          recovered.map((entry) => entry.chunk),
          audioBlobType()
        );
      }
      console.info(
        "[CloudRecorder] buildAudioBlobFromDurableStore: IDB empty, using memory",
        {
          memoryChunks: audioChunks.current.length,
          storeWasReady: audioChunkStoreReadyRef.current,
        }
      );
    } catch (err) {
      console.warn(
        "[CloudRecorder] buildAudioBlobFromDurableStore: IDB read failed, falling back to memory",
        {
          error: err?.message || String(err),
          memoryChunks: audioChunks.current.length,
          storeWasReady: audioChunkStoreReadyRef.current,
        }
      );
      void emitUploadTelemetry("upload_local_backup_degraded", {
        backupType: "audio",
        reason: "audio-idb-read-failed-at-finalize",
        error: err?.message || String(err),
      });
    }
    return createBlobFromChunks(audioChunks.current, audioBlobType());
  };

  const getSessionStateKey = (sessionId) =>
    sessionId ? `cloudRecorderSession:${sessionId}` : null;

  const persistSessionState = async (overrides = {}) => {
    if (!recorderSession.current) return;
    sessionPersistCoalescer.current?.noteWrite();
    pendingSessionOverrides.current = {};
    const tracks = buildTrackSnapshot();
    const sessionStateKey = getSessionStateKey(recorderSession.current.id);
    const nextState = {
      ...recorderSession.current,
      recordingSessionId: recorderSession.current.id,
      lastChunkIndex: index.current - 1,
      lastChunkTime: lastTimecode.current || null,
      lastUploadOffset: {
        screen: screenUploader.current?.offset || 0,
        camera: cameraUploader.current?.offset || 0,
      },
      tracks,
      network: {
        online: networkStateRef.current.online,
        offlineSince: networkStateRef.current.offlineSince,
      },
      storagePressure: {
        quota: storagePressureRef.current.quota,
        usage: storagePressureRef.current.usage,
        headroom: storagePressureRef.current.headroom,
        lowSpace: storagePressureRef.current.lowSpace,
        critical: storagePressureRef.current.critical,
      },
      // Tracks which backend each track wrote to so restore / Download.jsx /
      // cloud-local-playback handlers can route reads to the same backend.
      // opfsSessionId is the directory key under cloud-chunks/ for OPFS
      // tracks; safe to keep null when all tracks are IDB.
      storageBackends: { ...storageBackends },
      opfsSessionId:
        storageOpfsSessionId || recorderSession.current?.id || null,
      // Encoder + container per track so Download.jsx writes the right
      // file extension on recovery and cloud-local-playback returns the
      // right mimeType to the editor.
      encoderKinds: { ...encoderKinds },
      trackContainers: { ...trackContainers },
      trackCodecs: { ...trackCodecs },
      encoderHwSlots,
      // Resume holds a separated mic's chunks on this. The container can't tell.
      separatedAudio: separatedAudio.current,
      updatedAt: Date.now(),
      ...overrides,
    };
    recorderSession.current = nextState;
    try {
      const payload = {
        // The pointer names the current take; a newer one owns it now.
        ...(supersededTake() ? {} : { recorderSession: nextState }),
        [sessionStateKey]: nextState,
      };
      if (!sessionStateIndexedRef.current) {
        const existing = await chrome.storage.local.get([
          SESSION_STATE_INDEX_KEY,
        ]);
        const index = Array.isArray(existing?.[SESSION_STATE_INDEX_KEY])
          ? existing[SESSION_STATE_INDEX_KEY]
          : [];
        payload[SESSION_STATE_INDEX_KEY] = index.includes(
          recorderSession.current.id
        )
          ? index
          : [...index, recorderSession.current.id].slice(-30);
        sessionStateIndexedRef.current = true;
      }
      await chrome.storage.local.set(payload);
    } catch (err) {
      console.warn("Failed to persist recorder session state:", err);
    }
  };

  // For per-chunk and upload-progress refreshes only. Any persistSessionState
  // call in between carries the same state and drops the pending one.
  const requestSessionPersist = (overrides = {}) => {
    if (!recorderSession.current) return;
    pendingSessionOverrides.current = {
      ...pendingSessionOverrides.current,
      ...overrides,
    };
    if (!sessionPersistCoalescer.current) {
      sessionPersistCoalescer.current = createWriteCoalescer({
        minIntervalMs: SESSION_PROGRESS_PERSIST_MS,
        run: () => {
          void persistSessionState(pendingSessionOverrides.current);
        },
      });
    }
    sessionPersistCoalescer.current.request();
  };

  const startRecorderSession = async (meta = {}) => {
    let recorderOwnerTabId = null;
    try {
      const tabRes = await chrome.runtime.sendMessage({ type: "get-tab-id" });
      recorderOwnerTabId = tabRes?.tabId || null;
    } catch {}

    const sessionId = meta.sessionId || ensureRecordingSessionId();
    const session = {
      id: sessionId,
      recordingSessionId: sessionId,
      // Lets recovery code stamp this take's video-ready after a reload.
      recordingAttemptId: takeAttemptIdRef.current || null,
      startedAt: Date.now(),
      recorderTabId: recorderOwnerTabId,
      capturedTabId: recordingTabId.current || null,
      tabId: recordingTabId.current || null,
      tabCaptureId: tabID.current || null,
      isTab: isTab.current,
      region: Boolean(regionRef.current),
      status: "recording",
      tracks: buildTrackSnapshot(),
      network: {
        online: networkStateRef.current.online,
        offlineSince: networkStateRef.current.offlineSince,
      },
      storageBackends: { ...storageBackends },
      // Its IDB chunks carry its id, so an untagged chunk is never its own.
      chunksTagged: true,
      opfsSessionId: storageOpfsSessionId || sessionId || null,
      encoderKinds: { ...encoderKinds },
      trackContainers: { ...trackContainers },
      trackCodecs: { ...trackCodecs },
      encoderHwSlots,
      separatedAudio: separatedAudio.current,
      diag: captureSessionDiag(),
      ...meta,
    };
    recorderSession.current = session;
    const sessionStateKey = getSessionStateKey(sessionId);
    const existing = await chrome.storage.local.get([SESSION_STATE_INDEX_KEY]);
    const index = Array.isArray(existing?.[SESSION_STATE_INDEX_KEY])
      ? existing[SESSION_STATE_INDEX_KEY]
      : [];
    const nextIndex = index.includes(sessionId)
      ? index
      : [...index, sessionId].slice(-30);
    await chrome.storage.local.set({
      recorderSession: session,
      [sessionStateKey]: session,
      [SESSION_STATE_INDEX_KEY]: nextIndex,
    });
    sessionStateIndexedRef.current = true;
    logDebugEvent("recorder-session-started", {
      sessionId: session.id,
      projectId: meta.projectId || null,
    });
    try {
      const result = await chrome.runtime.sendMessage({
        type: "register-recording-session",
        session,
      });
      if (result?.ok === false) {
        fatalErrorRef.current = true;
        recorderSession.current = null;
        recordingSessionId.current = null;
        sessionStateIndexedRef.current = false;
        const sessionStateKey = getSessionStateKey(sessionId);
        chrome.storage.local.remove(["recorderSession", sessionStateKey]);
        sendRecordingError(
          result?.error ||
            "Another Screenity recorder is already running. Please close it and try again."
        );
        return false;
      }
    } catch (err) {
      console.warn(
        "Failed to register recording session with background:",
        err
      );
    }
    return true;
  };

  // Read the mixed bus for a moment after start. A silent bus with a live
  // mic is the signature that costs the user their voice for the whole take.
  const measureBusWarmup = async () => {
    const analyser = busTap.current;
    if (!analyser || busWarmupRef.current.ran) return;
    busWarmupRef.current.ran = true;
    const buf = new Float32Array(analyser.fftSize);
    let peak = 0;
    for (let i = 0; i < 6; i++) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (isFinishing.current) return;
      try {
        analyser.getFloatTimeDomainData(buf);
      } catch {
        return;
      }
      let sum = 0;
      for (let j = 0; j < buf.length; j++) sum += buf[j] * buf[j];
      peak = Math.max(peak, Math.sqrt(sum / buf.length));
    }
    busWarmupRef.current.rms = peak;
    const micTrack = rawMicStream.current?.getAudioTracks?.()[0] || null;
    const fault = isBusSilentFault({
      rms: peak,
      micIntended: busSources.current.mic,
      hasLiveMicTrack: Boolean(micTrack && micTrack.readyState === "live"),
    });
    busWarmupRef.current.silentFault = fault;
    if (!fault) return;
    // Backstop for anything that suspends the graph after start. Safe while
    // unpaused, and never touches the gain the user muted deliberately.
    if (
      aCtx.current &&
      needsContextResume({
        state: aCtx.current.state,
        paused: pausedStateRef.current,
      })
    ) {
      try {
        await aCtx.current.resume();
      } catch {}
    }
    diagForward("audio-bus-silent-at-start", {
      rms: peak,
      ctxState: aCtx.current?.state ?? null,
      ctxStateAtStart: busWarmupRef.current.ctxStateAtStart,
      ctxResumedAtStart: busWarmupRef.current.ctxResumedAtStart,
      busHasMic: busSources.current.mic,
      busHasSystem: busSources.current.system,
      micGain: audioInputGain.current?.gain?.value ?? null,
      trackMuted: micTrack ? Boolean(micTrack.muted) : null,
      trackEnabled: micTrack ? Boolean(micTrack.enabled) : null,
    });
  };

  // For the failed-take bundle and heartbeat, to tell a dead capture from a slow one.
  // Adds uploader-side bytes and the live track to the WebCodecs counters; it is all
  // the MediaRecorder path has, since it lacks getDiagSnapshot().
  const withScreenDiagBasics = (diag, { deltas = false } = {}) => {
    try {
      const st = sessionTrackState.current?.screen || {};
      const track = screenStream.current?.getVideoTracks?.()[0] || null;
      return {
        ...(diag || {}),
        encoderKind: encoderKinds.screen || "mediarecorder",
        container: trackContainers.screen || null,
        chunksOut: diag?.chunksOut ?? (st.chunkCount || 0),
        bytesRecorded: st.bytesRecorded || 0,
        lastChunkAt: st.lastChunkAt || null,
        trackMuted: track ? Boolean(track.muted) : null,
        trackReadyState: track?.readyState || null,
        ...frameHealthFields("screen", diag, st, track, deltas),
      };
    } catch {
      return diag || null;
    }
  };

  // Frame delivery on the MediaRecorder path, which has no recorder-side counters.
  const frameHealthFields = (name, diag, st, track, deltas) => {
    const frame = readTrackFrameStats(track);
    return {
      trackStats: diag?.trackStats ?? frame.trackStats,
      frameRateActual: diag?.frameRateActual ?? frame.frameRateActual,
      msSinceLastChunk:
        diag?.msSinceLastChunk ??
        (st.lastChunkAt ? Date.now() - st.lastChunkAt : null),
      headLossMs: st.headLossMs ?? null,
      ...(deltas
        ? chunkDeltas.current.take(
            name,
            diag?.chunksOut ?? (st.chunkCount || 0),
            st.bytesRecorded || 0
          )
        : {}),
    };
  };

  // No recorder-side snapshot for the camera on the MediaRecorder path; the
  // heartbeat builds the basics from its track.
  const withCameraDiagBasics = (diag) => {
    try {
      const track = cameraStream.current?.getVideoTracks?.()[0] || null;
      if (!diag && !track) return null;
      const st = sessionTrackState.current?.camera || {};
      return {
        ...(diag || {}),
        chunksOut: diag?.chunksOut ?? (st.chunkCount || 0),
        trackReadyState: track?.readyState || null,
        trackMuted: track ? Boolean(track.muted) : null,
        ...frameHealthFields("camera", diag, st, track, true),
      };
    } catch {
      return diag || null;
    }
  };

  // MediaRecorder has no getDiagSnapshot(), so assemble the equivalent from
  // sessionTrackState plus the live mic track. Null only when the mic wasn't
  // part of the recording; zero bytes still returns a snapshot.
  const getAudioDiagSnapshot = () => {
    try {
      const micChosen = audioIntent.current?.micActive === true;
      const hasUploader = Boolean(audioUploader.current);
      const hasRecorder = Boolean(audioRecorder.current);
      // System-audio-only sessions have no mic/uploader/recorder but still carry
      // audio via the screen (or camera, camera-only mode) WebCodecs recorder;
      // null there means the MediaRecorder fallback.
      const muxAudioDiag =
        screenRecorder.current?.getAudioDiag?.() ||
        cameraRecorder.current?.getAudioDiag?.() ||
        null;
      if (!micChosen && !hasUploader && !hasRecorder && !muxAudioDiag) {
        return null;
      }

      const track = rawMicStream.current?.getAudioTracks?.()[0] || null;
      const audioState = sessionTrackState.current?.audio || {};
      const uploaderMeta = audioUploader.current?.getMeta?.() || null;
      return {
        // Authoritative user intent, the disambiguator that keeps a
        // user-disabled mic from ever being read as a failure.
        micChosen,
        encoderKind: encoderKinds.audio || null,
        recorderState: audioRecorder.current?.state || null,
        // Live mic-track health. A missing/ended/system-muted track with
        // micChosen=true is the genuine fault signature.
        trackCount: rawMicStream.current?.getAudioTracks?.().length || 0,
        trackReadyState: track?.readyState || null,
        trackMuted: track ? Boolean(track.muted) : null,
        trackEnabled: track ? Boolean(track.enabled) : null,
        // Data flow. chunksOut === 0 with micChosen=true === empty audio.
        chunksOut: audioState.chunkCount || 0,
        bytesRecorded: audioState.bytesRecorded || 0,
        durableChunkCount: audioState.durableChunkCount || 0,
        lastChunkAt: audioState.lastChunkAt || null,
        captureDegraded: Boolean(audioCaptureDegradedRef.current),
        uploaderStatus: uploaderMeta?.status || null,
        uploaderOffset:
          typeof uploaderMeta?.offset === "number" ? uploaderMeta.offset : null,
        // Throttling context: a backgrounded tab starves MediaRecorder.
        documentHidden:
          typeof document !== "undefined" ? document.hidden : null,
        visibilityState:
          typeof document !== "undefined" ? document.visibilityState : null,
        // What the mux actually got. micChosen true with busHasMic false is
        // the separated take, and both false with a silent bus is the fault.
        busHasMic: Boolean(busSources.current.mic),
        busHasSystem: Boolean(busSources.current.system),
        // Warm-up level on the mixed bus. Zero here with a live mic track is
        // the full length silent AAC signature, readable without the file.
        busRmsAtStart:
          typeof busWarmupRef.current.rms === "number"
            ? busWarmupRef.current.rms
            : null,
        busSilentAtStart: Boolean(busWarmupRef.current.silentFault),
        ctxStateAtStart: busWarmupRef.current.ctxStateAtStart,
        ctxResumedAtStart: Boolean(busWarmupRef.current.ctxResumedAtStart),
        // AudioContext interruption cause-signal: an OS "interrupted" state
        // feeds the destination silence, so chunksOut===0 here with
        // sawInterrupted distinguishes a silent gap from a dead mic track.
        audioContextState: aCtx.current?.state ?? null,
        audioInterruptedCount: audioHealthRef.current?.interruptedCount ?? 0,
        audioInterruptedMs: audioHealthRef.current?.interruptedTotalMs ?? 0,
        audioSawInterrupted: audioHealthRef.current?.sawInterrupted ?? false,
        // Loss-stage discriminator: ctxTime lagging wall = mix-bus underrun.
        // ctxTime tracking wall while receivedMs lags = reader loss after the bus.
        audioCtxTimeMs: aCtx.current
          ? Math.round((aCtx.current.currentTime || 0) * 1000)
          : null,
        audioCtxWallMs: aCtxCreatedAtRef.current
          ? Date.now() - aCtxCreatedAtRef.current
          : null,
        // Raw per-source levels, tapped ahead of the bus. Silent bus with a
        // live raw source means we lost it; silent raw means we never got it.
        ...flattenProbeDiag(
          snapshotProbes(sourceProbes.current, { resetWindow: true })
        ),
        ...flattenGapDiag(micGapDetector.current?.snapshot()),
        ...(muxAudioDiag || {}),
      };
    } catch {
      return null;
    }
  };

  const stopSourceProbes = ({ summarize = false } = {}) => {
    if (sourceProbeTimer.current) {
      clearInterval(sourceProbeTimer.current);
      sourceProbeTimer.current = null;
    }
    const probes = sourceProbes.current;
    const gaps = micGapDetector.current?.finish() || null;
    if (summarize && Object.keys(probes).length) {
      diagForward("cloudrecorder-audio-sources-summary", {
        sources: snapshotProbes(probes),
        micSettings: micSettingsRef.current,
        micGaps: gaps,
      });
    }
    micGapDetector.current?.dispose();
    micGapDetector.current = null;
    Object.values(probes).forEach((p) => p.dispose());
    sourceProbes.current = {};
  };

  const startSourceProbes = () => {
    stopSourceProbes();
    try {
      const sysTrack = screenStream.current?.getAudioTracks?.()[0];
      if (sysTrack) {
        sourceProbes.current.sys = createSourceProbe(aCtx.current, sysTrack);
      }
      const micTrack = rawMicStream.current?.getAudioTracks?.()[0];
      if (micTrack) {
        sourceProbes.current.mic = createSourceProbe(aCtx.current, micTrack);
        if (separatedAudio.current) {
          micGapDetector.current = attachGapDetector(aCtx.current, micTrack, {
            isPaused: () => pausedStateRef.current,
            onGap: (gap) => diagForward("separated-mic-gap", gap),
          });
        }
      }
    } catch {}
    if (!Object.keys(sourceProbes.current).length) return;
    sourceProbeTimer.current = setInterval(() => {
      if (isFinishing.current || aCtx.current?.state !== "running") return;
      Object.values(sourceProbes.current).forEach((p) => {
        try {
          p.sample();
        } catch {}
      });
    }, 500);
    navigator.mediaDevices
      ?.enumerateDevices?.()
      .then((devices) => {
        diagForward("cloudrecorder-audio-output-devices", {
          outputs: devices
            .filter((d) => d.kind === "audiooutput")
            .map((d) => String(d.label || "").slice(0, 80))
            .slice(0, 8),
        });
      })
      .catch(() => {});
  };

  const finalizeRecorderSession = async (
    status = "completed",
    { keepOpfsSession = false, awaitingOutcome = null, micAttached = false } = {}
  ) => {
    if (!recorderSession.current) return;
    // Folds a batched snapshot into recorderSession.current before the final
    // write copies it, and leaves nothing to land after it.
    sessionPersistCoalescer.current?.flush();
    const sessionId = recorderSession.current.id;
    // Final snapshot before the recorders get cleared, emitted even on
    // cancel/failed so a recording that never finalizes is still
    // observable. The lifecycle bundle attaches only on suspected
    // failures to keep healthy payloads small.
    try {
      const rawScreenDiag = screenRecorder.current?.getDiagSnapshot?.() || null;
      const screenDiag =
        rawScreenDiag || (screenStream.current && status !== "restarting")
          ? withScreenDiagBasics(rawScreenDiag)
          : null;
      const cameraDiag = cameraRecorder.current?.getDiagSnapshot?.() || null;
      const audioDiag = getAudioDiagSnapshot();
      if (screenDiag || cameraDiag || audioDiag) {
        // Silent-audio failure: mic chosen, zero audio bytes, another track
        // fine. Reads from sessionTrackState not the WebCodecs diags, so it
        // still fires on MediaRecorder, and skips fully-failed recordings.
        const otherTrackRecorded =
          (sessionTrackState.current.screen?.bytesRecorded || 0) > 0 ||
          (sessionTrackState.current.camera?.bytesRecorded || 0) > 0;
        const audioEmptyDespiteIntent =
          audioDiag &&
          audioDiag.micChosen === true &&
          audioDiag.chunksOut === 0 &&
          otherTrackRecorded;
        const suspectedFailed =
          finalizeStatusIsFailure(status, awaitingOutcome) ||
          (screenDiag && screenDiag.chunksOut === 0) ||
          (cameraDiag && cameraDiag.chunksOut === 0) ||
          audioEmptyDespiteIntent;
        const eventType = suspectedFailed
          ? "recording_failed_bundle"
          : "recording_stop_diag";
        let lifecycleBundle = null;
        if (suspectedFailed) {
          try {
            lifecycleBundle = await getCompressedLifecycleLog();
          } catch {}
        }
        // stop_diag has no wall clock, so a short capture can't be told from a
        // late start or early stop. The sanitizer drops unknown fields; errMsg survives.
        try {
          const nowMs = Date.now();
          const liveAt = liveDeclaredAtRef.current;
          logForensicEvent("recording-timing", {
            tMs: liveAt ? nowMs - liveAt : null,
            errMsg:
              `live=${liveAt ? nowMs - liveAt : "na"} ` +
              `timer=s${screenTimer.current.total || 0}/c${cameraTimer.current.total || 0} ` +
              `frames=s${screenDiag?.framesFed ?? "na"}/c${cameraDiag?.framesFed ?? "na"} ` +
              `micB=${audioDiag?.bytesRecorded ?? "na"} reason=${status}`,
          });
        } catch {}
        // The server accepts encodeStats on any event type, so attach it here too.
        endPolicyForTake();
        void emitUploadTelemetry(eventType, {
          status,
          screenDiag,
          cameraDiag,
          audioDiag,
          lifecycleBundle,
          encodeStats: buildEncodeStats(),
          ...policyTelemetry(),
        });
        diagForward("recorder-perf", collectPerf());
      }
    } catch {}
    const opfsSessionId =
      recorderSession.current.opfsSessionId ||
      storageOpfsSessionId ||
      sessionId;
    const usedOpfs = Object.values(
      recorderSession.current.storageBackends || storageBackends || {}
    ).some((b) => b === "opfs");
    const sessionStateKey = getSessionStateKey(sessionId);
    logDebugEvent("recorder-session-finalize-start", {
      status,
      sessionId,
    });
    try {
      const finishedAt = Date.now();
      const finalizedState = {
        ...recorderSession.current,
        status,
        finishedAt,
        // A take whose uploads all closed waits for Bunny to confirm it before
        // any byte leaves disk. The service worker's alarm drives the checks.
        ...(status === "awaiting-confirm"
          ? {
              awaitingSince: finishedAt,
              confirmChecks: 0,
              nextConfirmAt: finishedAt + confirmDelayMs(0),
              awaitingOutcome: awaitingOutcome === "failed" ? "failed" : "completed",
              micAttached: micAttached === true,
            }
          : {}),
      };
      await chrome.storage.local.set({
        ...(supersededTake() ? {} : { recorderSession: finalizedState }),
        [sessionStateKey]: finalizedState,
      });
      await chrome.runtime.sendMessage({
        type: "clear-recording-session",
        reason: `cloud-finalize-${status}`,
        sessionId,
      });
      if (status === "awaiting-confirm") {
        // The page cannot set alarms; a lost message is covered by the next
        // startup, click or resume pass.
        await chrome.runtime
          .sendMessage({ type: "arm-confirm-alarm" })
          .catch(() => {});
      }
      logDebugEvent("recorder-session-finalize-complete", { status });
    } catch (err) {
      console.warn("Failed to finalize recorder session cleanly:", err);
      chrome.runtime
        .sendMessage({
          type: "clear-recording-session-safe",
          reason: `cloud-finalize-fallback-${status}`,
        })
        .catch(() => {});
      throw err;
    } finally {
      if (status === "awaiting-confirm") {
        // The marks say which chunks left disk, which settle needs to judge it.
        chrome.storage.local.remove(["cloudRecorderHostBusy"]).catch(() => {});
      } else if (!RECOVERABLE_SESSION_STATUSES.has(status)) {
        chrome.storage.local
          .remove([`chunkPurgeMarks:${sessionId}`, "cloudRecorderHostBusy"])
          .catch(() => {});
      }
      purgeMarksRef.current = {};
      recorderSession.current = null;
      recordingSessionId.current = null;
      sessionStateIndexedRef.current = false;
      resetSessionTrackState();
      // Force the next recording on this component instance to re-probe and
      // re-bind chunksStore/audioChunksStore/cameraChunksStore so they don't
      // keep pointing at the previous session's OPFS directory.
      idbReadyRef.current = false;
      audioChunkStoreReadyRef.current = false;
      cameraChunkStoreReadyRef.current = false;
      // Left set, the next take skips its own chunk clear and keeps its OPFS
      // dir alive for a debt belonging to the previous one.
      micRecoveryPending.current = false;
      chunksStore = localforage.createInstance({ name: "chunks" });
      audioChunksStore = localforage.createInstance({ name: "audioChunks" });
      cameraChunksStore = localforage.createInstance({ name: "cameraChunks" });
      storageBackends = { screen: "idb", audio: "idb", camera: "idb" };
      storageFallbackReason = null;
      priorJournalIncompleteAtStart = null;
      idbStartRefusedKind = null;
      storageOpfsSessionId = null;
      // Null, not "mediarecorder": upload events after stop fall back to these,
      // and the server merge would overwrite the take's real kind with it.
      encoderKinds = { screen: null, audio: null, camera: null };
      encoderReasons = { screen: null, audio: null, camera: null };
      encoderSticky = { disabled: null, reason: null, details: null };
      trackContainers = {
        screen: "video/webm",
        audio: "video/webm",
        camera: "video/webm",
      };
      trackCodecs = { screen: "vp9", audio: "opus", camera: "vp9" };
      encoderHwSlots = null;
      // Re-probe HW slots + sticky-disabled state on the next recording
      // (encoders chosen per session, not per component-mount).
      resetEncoderProbeCache();
      // Reap the OPFS session dir; awaited because window.close()
      // follows and fire-and-forget delete races teardown. Skipped
      // when a local-playback offer is still holding chunks (editor
      // clears via cloud-local-playback-clear; TTL alarm is the safety).
      if (usedOpfs && opfsSessionId && !keepOpfsSession) {
        try {
          await destroySessionDir(opfsSessionId);
        } catch {}
      }
      logDebugEvent("recorder-session-finalized", { status });
    }
  };

  const startSessionHeartbeat = () => {
    if (sessionHeartbeat.current) clearInterval(sessionHeartbeat.current);
    sessionHeartbeat.current = setInterval(() => {
      if (!recorderSession.current) return;
      persistSessionState({
        heartbeatAt: Date.now(),
      });
    }, 5000);
  };

  const startChunkWatchdog = () => {
    if (chunkStallTimer.current) clearInterval(chunkStallTimer.current);
    chunkStallTimer.current = setInterval(() => {
      if (!hasChunks.current || fatalErrorRef.current) return;
      const last = lastTimecode.current || 0;
      if (!last) return;
      if (Date.now() - last > 15000) {
        if (!stallNotified.current) {
          stallNotified.current = true;
          chrome.runtime.sendMessage({
            type: "recording-error",
            error: "stream-warning",
            why: "No video data received for 15 seconds. Recording may be stalled.",
          });
        }
      }
    }, 5000);
  };

  // A paused uploader takes no chunks. They wait on disk for catch-up, counted
  // here so the skip is not silent.
  const pausedDropsRef = useRef({ screen: 0, camera: 0, audio: 0 });

  const notePausedDrop = (track, blob) => {
    const next = (pausedDropsRef.current[track] || 0) + 1;
    pausedDropsRef.current[track] = next;
    patchTrackState(track, { droppedWhilePaused: next });
    // First drop only: the rest ride track state and the finalize diag.
    if (next === 1) {
      console.warn(`[CloudRecorder] ${track} uploader paused, chunks wait on disk`);
      void emitUploadTelemetry("upload_chunks_dropped_while_paused", {
        trackType: track,
        reason: `paused-drop-${track}`,
        bytes: blob?.size || 0,
      });
    }
  };

  // Resolves true once every byte the server is missing was handed back to
  // the uploader. Mid-take catch-up passes no size cap and its own abort.
  const resendUploadGap = async (
    track,
    uploaderRef,
    store,
    keyPrefix,
    rangesRef,
    { maxGapBytes, abort = () => gapResendAbortRef.current } = {}
  ) => {
    const uploader = uploaderRef?.current;
    if (!uploader || !store || typeof uploader.getServerOffset !== "function") {
      return false;
    }
    try {
      // The plan is built from this HEAD, so the queue has to stop moving
      // before it is read or the rewind lands under a live PATCH.
      if (typeof uploader.waitForInFlightChunk === "function") {
        await uploader.waitForInFlightChunk();
      }
      const serverOffset = await uploader.getServerOffset();
      if (serverOffset === null) return false;
      // What the take placed in the file, not what the uploader accepted.
      const clientBytes = Math.max(
        Number(uploader.totalBytes) || 0,
        takeBytesRef.current[track] || 0
      );
      const plan = planGapResend({
        ranges: rangesRef.current,
        serverOffset,
        clientBytes,
        ...(maxGapBytes ? { maxGapBytes } : {}),
      });
      if (!plan.covered) {
        if (plan.gapBytes > 0) {
          console.warn(
            `[CloudRecorder] ${track} upload gap unrecoverable`,
            plan
          );
          void emitUploadTelemetry("upload_gap_unrecoverable", {
            trackType: track,
            gapBytes: plan.gapBytes,
            reason: `${plan.reason}-gap-${plan.gapBytes}`,
            serverOffset,
            clientBytes,
          });
        }
        return plan.gapBytes === 0 && serverOffset >= clientBytes;
      }
      if (!uploader.prepareGapResend(serverOffset)) return false;
      void emitUploadTelemetry("upload_gap_resend_started", {
        trackType: track,
        gapBytes: plan.gapBytes,
        chunks: plan.plan.length,
        serverOffset,
        clientBytes,
      });
      let sentBytes = 0;
      for (const step of plan.plan) {
        if (abort()) {
          void emitUploadTelemetry("upload_gap_resend_aborted", {
            trackType: track,
            reason: `budget-expired-after-${sentBytes}-of-${plan.gapBytes}`,
            sentBytes,
            gapBytes: plan.gapBytes,
          });
          return false;
        }
        const chunk = await readLocalChunk(
          track,
          store,
          keyPrefix,
          step.index,
          step.skipBytes + step.sendBytes
        );
        if (!chunk) {
          // Stopping here is safe: everything sent so far was contiguous from
          // the server's offset, so the file is short, not holed.
          void emitUploadTelemetry("upload_gap_resend_incomplete", {
            trackType: track,
            missingIndex: step.index,
            sentBytes,
            gapBytes: plan.gapBytes,
          });
          break;
        }
        const blob = step.skipBytes > 0 ? chunk.slice(step.skipBytes) : chunk;
        await uploader.write(blob);
        sentBytes += step.sendBytes;
      }
      await uploader.waitForPendingUploads?.().catch(() => {});
      const afterOffset = await uploader.getServerOffset();
      void emitUploadTelemetry("upload_gap_resend_completed", {
        trackType: track,
        reason: `sent-${sentBytes}-of-${plan.gapBytes}`,
        gapBytes: plan.gapBytes,
        sentBytes,
        serverOffsetAfter: afterOffset,
        recovered: afterOffset !== null && afterOffset > serverOffset,
      });
      return sentBytes === plan.gapBytes;
    } catch (err) {
      console.warn(`[CloudRecorder] ${track} gap resend failed:`, err);
      void emitUploadTelemetry("upload_gap_resend_failed", {
        trackType: track,
        error: err?.message || String(err),
      });
      return false;
    }
  };

  const gapResendArgs = () => ({
    screen: [screenUploader, chunksStore, "chunk_", screenChunkByteRangesRef],
    camera: [
      cameraUploader,
      cameraChunksStore,
      "camera_chunk_",
      cameraChunkByteRangesRef,
    ],
    audio: [
      audioUploader,
      audioChunksStore,
      "audio_chunk_",
      audioChunkByteRangesRef,
    ],
  });

  // A chunk whose local write failed is still in memory. A failed write can also leave
  // an empty file, so a chunk not at its range's size counts as missing: sending it
  // would shift every byte after it in the server's file.
  const readLocalChunk = async (track, store, keyPrefix, index, size) => {
    const pending = (pendingDurableRef.current[track] || []).find(
      (e) => e.index === index
    );
    const chunk =
      pending?.value?.chunk ||
      (await store.getItem(`${keyPrefix}${index}`).catch(() => null))?.chunk;
    return chunk && chunk.size === size ? chunk : null;
  };

  const UPLOADER_REFUSES = new Set(["error", "stood-down", "completed", "aborted"]);
  const uploaderTakesWrites = (u) =>
    Boolean(u?.uploadUrl) &&
    !u.isPaused &&
    !u.isFinalizing &&
    !UPLOADER_REFUSES.has(u.status);

  // Places one chunk at the end of its track's file. The range is what the gap
  // re-send and catch-up read it back by. Returns the uploader's write, or null
  // when the upload is behind and the chunk waits on disk for catch-up.
  const placeChunk = (track, uploader, blob, index) => {
    const start = takeBytesRef.current[track] || 0;
    const size = blob?.size || 0;
    const endByte = start + size;
    takeBytesRef.current[track] = endByte;
    // Before the write: the uploader must never be level with a take it has
    // not seen all of, or it closes the upload short on its own.
    uploader?.setTakeBytes?.(endByte);
    if (index !== null && index !== undefined && size > 0) {
      gapResendArgs()[track][3].current.push({ index, endByte, size });
    }
    if (
      !uploadBehindRef.current[track] &&
      uploaderTakesWrites(uploader) &&
      (Number(uploader.totalBytes) || 0) === start
    ) {
      return { endByte, write: uploader.write(blob) };
    }
    if (uploader?.isPaused) notePausedDrop(track, blob);
    uploadBehindRef.current[track] = true;
    void catchUpUpload(track);
    return { endByte, write: null };
  };

  // A write() that refused left the chunk out of the uploader's count.
  const noteChunkWriteFailed = (track, uploader, endByte) => {
    if ((Number(uploader?.totalBytes) || 0) === endByte) return;
    uploadBehindRef.current[track] = true;
    void catchUpUpload(track);
  };

  const CATCH_UP_RETRY_MS = 15000;
  const CATCH_UP_QUEUE_BYTES = 8 * 1024 * 1024;

  // Brings a track's upload back level with the take, mid-recording: chunk by
  // chunk from disk while the uploader takes writes, else a rewind to the
  // server's offset. Stop takes over once it begins.
  const catchUpUpload = (track) => {
    if (!catchUpRef.current[track]) {
      catchUpRef.current[track] = { running: null, retryAt: 0 };
    }
    const state = catchUpRef.current[track];
    if (state.running || catchUpStoppedRef.current) return state.running;
    if (Date.now() < state.retryAt) return null;
    state.running = runCatchUp(track, state)
      .catch((err) => {
        console.warn(`[CloudRecorder] ${track} upload catch-up failed:`, err);
        state.retryAt = Date.now() + CATCH_UP_RETRY_MS;
      })
      .finally(() => {
        state.running = null;
      });
    return state.running;
  };

  const runCatchUp = async (track, state) => {
    const [uploaderRef, store, keyPrefix, rangesRef] = gapResendArgs()[track];
    const later = () => {
      state.retryAt = Date.now() + CATCH_UP_RETRY_MS;
    };
    while (uploadBehindRef.current[track] && !catchUpStoppedRef.current) {
      const uploader = uploaderRef.current;
      if (!uploader || uploader.isFinalizing) return;
      if (["completed", "aborted", "stood-down"].includes(uploader.status)) {
        return;
      }
      // Its server create is still pending; the create's success starts this.
      if (!uploader.uploadUrl) return;
      if (uploader.isPaused || networkStateRef.current.online === false) {
        return later();
      }
      const at = Number(uploader.totalBytes) || 0;
      const target = takeBytesRef.current[track] || 0;
      if (uploaderTakesWrites(uploader) && at === target) {
        uploadBehindRef.current[track] = false;
        return;
      }
      const next =
        uploaderTakesWrites(uploader) && at < target
          ? rangesRef.current.find((r) => r.endByte - r.size === at)
          : null;
      if (next) {
        const chunk = await readLocalChunk(
          track,
          store,
          keyPrefix,
          next.index,
          next.size
        );
        if (!chunk) return later();
        if (catchUpStoppedRef.current) return;
        if (
          uploaderRef.current !== uploader ||
          !uploaderTakesWrites(uploader) ||
          (Number(uploader.totalBytes) || 0) !== at
        ) {
          continue;
        }
        // Enqueued before write() first awaits, so a chunk that arrives after
        // this sees the upload level and goes straight to the uploader.
        const write = uploader.write(chunk);
        if ((Number(uploader.totalBytes) || 0) === takeBytesRef.current[track]) {
          uploadBehindRef.current[track] = false;
        }
        await write.catch(() => {});
        if ((Number(uploader.queuedBytes) || 0) > CATCH_UP_QUEUE_BYTES) {
          await uploader.waitForPendingUploads?.().catch(() => {});
        }
        continue;
      }
      // In error, or its count is not where a chunk starts: rewind to the
      // server's offset and re-send from disk.
      const sent = await resendUploadGap(
        track,
        uploaderRef,
        store,
        keyPrefix,
        rangesRef,
        {
          maxGapBytes: Number.MAX_SAFE_INTEGER,
          abort: () => catchUpStoppedRef.current,
        }
      );
      if (!sent) return later();
    }
  };

  // Stop's gap re-send takes over from a catch-up still running.
  const stopCatchUp = async () => {
    catchUpStoppedRef.current = true;
    const running = Object.values(catchUpRef.current)
      .map((s) => s?.running)
      .filter(Boolean);
    if (running.length) await waitBounded(Promise.allSettled(running), 15000);
  };

  const uploadShortBy = (track, uploader) =>
    Math.max(
      0,
      (takeBytesRef.current[track] || 0) - (Number(uploader?.totalBytes) || 0)
    );

  // Closing an upload short of the take drops the rest for good, so a track
  // still behind is held for Retry or resume instead.
  const finalizeTrackUpload = (track, uploader) => {
    if (!uploader) return undefined;
    const missing = uploadShortBy(track, uploader);
    if (missing > 0) {
      void emitUploadTelemetry("upload_error", {
        reason: `finalize-short-of-take-${track}`,
        uploaderType: "cloud_recorder",
        trackType: track,
        missingBytes: missing,
      });
      return Promise.reject(
        new Error(`${track} upload is ${missing} bytes short of the take`)
      );
    }
    return uploader.finalize?.();
  };

  // maxGapBytes unset keeps planGapResend's 64 MB cap for Stop.
  const resendGapsWithinBudget = async (
    tracks = ["screen", "camera", "audio"],
    { maxGapBytes } = {}
  ) => {
    const args = gapResendArgs();
    gapResendAbortRef.current = false;
    const budgetTimer = setTimeout(() => {
      gapResendAbortRef.current = true;
    }, GAP_RESEND_BUDGET_MS);
    await Promise.race([
      Promise.allSettled(
        tracks.map((track) =>
          resendUploadGap(track, ...args[track], { maxGapBytes })
        )
      ),
      new Promise((r) => setTimeout(r, GAP_RESEND_BUDGET_MS)),
    ]);
    // Stops stragglers at their next step, before finalize declares a length.
    gapResendAbortRef.current = true;
    clearTimeout(budgetTimer);
  };

  // A camera held by another app records nothing while screen keeps going, and
  // 4 chunk periods is long enough that a healthy camera has always delivered.
  const CAMERA_SILENCE_CHECK_MS = 8000;
  const cameraSilenceTimer = useRef(null);

  const scheduleCameraSilenceCheck = () => {
    if (cameraSilenceTimer.current) clearTimeout(cameraSilenceTimer.current);
    cameraSilenceTimer.current = setTimeout(() => {
      cameraSilenceTimer.current = null;
      try {
        if (isFinishing.current || sentLast.current) return;
        const cameraBytes =
          sessionTrackState.current.camera?.bytesRecorded || 0;
        if (cameraBytes > 0) return;
        const otherTrackRecording =
          (sessionTrackState.current.screen?.bytesRecorded || 0) > 0 ||
          (sessionTrackState.current.audio?.bytesRecorded || 0) > 0;
        if (!otherTrackRecording) return;
        const track = cameraStream.current?.getVideoTracks?.()[0] || null;
        const diag = {
          reason: "camera-silent-after-start",
          readyState: track?.readyState || null,
          muted: track ? Boolean(track.muted) : null,
          enabled: track ? Boolean(track.enabled) : null,
          label: track?.label || null,
          recorderState: cameraRecorder.current?.state || null,
          encoderKind: encoderKinds.camera || null,
          cameraDiag: cameraRecorder.current?.getDiagSnapshot?.() || null,
        };
        console.warn("🔴 Camera recorded nothing after start", diag);
        void emitUploadTelemetry("recording_camera_silent", {
          trackType: "camera",
          ...diag,
        });
        chrome.runtime.sendMessage({
          type: "show-toast",
          message: chrome.i18n.getMessage("cameraUnavailableToast"),
        });
      } catch (err) {
        console.warn("[CloudRecorder] camera silence check failed:", err);
      }
    }, CAMERA_SILENCE_CHECK_MS);
  };

  // The session-wide stall check below ORs the tracks together, so a healthy
  // screen masks a camera frozen at its first byte.
  const trackStallState = useRef(createTrackStallState());

  const uploaderFailureCounters = {
    screen: consecutiveScreenFailures,
    camera: consecutiveCameraFailures,
    audio: consecutiveAudioFailures,
  };

  const sweepStalledTracks = (now) => {
    const uploaders = {
      screen: screenUploader.current,
      camera: cameraUploader.current,
      audio: audioUploader.current,
    };
    const stalls = sweepTrackStalls({
      state: trackStallState.current,
      uploaders,
      now,
    });
    // Proves the sweep ran at all. upload_track_stalled has never fired in
    // prod, and a silent detector and a healthy fleet look identical.
    trackSweepTicks.current += 1;

    for (const stall of stalls) {
      const { track, uploader } = stall;
      void emitUploadTelemetry("upload_track_stalled", {
        trackType: track,
        // The mapping reads `offset`, not `offsetBytes`.
        offset: stall.offset,
        reason: `${stall.stuckAtInit ? "stuck-at-init" : "stalled"}-${track}${
          stall.siblingProgressing ? "-sibling-progressing" : ""
        }`,
        totalBytes: Number(uploader.totalBytes) || 0,
        queuedBytes: Number(uploader.queuedBytes) || 0,
        stallMs: stall.stallMs,
        stuckAtInit: stall.stuckAtInit,
        siblingProgressing: stall.siblingProgressing,
        uploaderStatus: uploader.status || null,
        errorCode: uploader.lastErrorCode || null,
        isPaused: Boolean(uploader.isPaused),
        isFinalizing: Boolean(uploader.isFinalizing),
      });
      // Same action the online handler takes. resume() restarts processQueue
      // and, on a recoverable error, the heartbeat that HEAD-resyncs.
      if (RESUMABLE_UPLOADER_STATUSES.has(uploader.status)) {
        try {
          uploader.resume();
        } catch (err) {
          console.warn(
            `[CloudRecorder] resume ${track} after stall failed:`,
            err
          );
        }
        // Without this the write path re-pauses on the next single failure,
        // and every later chunk is dropped at the isPaused check.
        const counter = uploaderFailureCounters[track];
        if (counter) counter.current = 0;
      }
    }
  };

  const startUploadHeartbeat = () => {
    if (uploadHeartbeatTimer.current)
      clearInterval(uploadHeartbeatTimer.current);
    uploadHeartbeatTimer.current = setInterval(() => {
      const now = Date.now();
      const screenOffset = screenUploader.current?.offset || 0;
      const cameraOffset = cameraUploader.current?.offset || 0;
      sweepStalledTracks(now);
      const { screen, camera, ts } = lastUploadProgress.current;

      if (screenOffset !== screen || cameraOffset !== camera) {
        lastUploadProgress.current = {
          screen: screenOffset,
          camera: cameraOffset,
          ts: now,
          lastPersistAt: lastUploadProgress.current.lastPersistAt || 0,
        };
        stallNotified.current = false;
        recoveryExportedRef.current = false;
        persistSessionState();
        return;
      }

      if (
        hasChunks.current &&
        ts &&
        now - ts > 30000 &&
        !stallNotified.current
      ) {
        stallNotified.current = true;
        chrome.runtime.sendMessage({
          type: "upload-stalled",
          offset: { screen: screenOffset, camera: cameraOffset },
        });
      } else if (
        hasChunks.current &&
        stallNotified.current &&
        ts &&
        now - ts > 45000
      ) {
        if (!recoveryExportedRef.current) {
          recoveryExportedRef.current = true;
          exportLocalRecovery("upload-stalled");
        }
      }
    }, 5000);
  };

  const reportScreenSurface = () =>
    setCapturedSurface(
      resolveCaptureSurface(
        screenStream.current.getVideoTracks()[0].getSettings().displaySurface,
        { isTab: isTab.current }
      )
    );

  const playTabAudio = () => {
    if (isTab.current) {
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(screenStream.current);
      src.connect(ctx.destination);
    }
  };

  const stopAllIntervals = () => {
    if (sessionHeartbeat.current) clearInterval(sessionHeartbeat.current);
    if (chunkStallTimer.current) clearInterval(chunkStallTimer.current);
    if (uploadHeartbeatTimer.current)
      clearInterval(uploadHeartbeatTimer.current);
    if (screenTrackMonitor.current) clearInterval(screenTrackMonitor.current);
    if (cameraSilenceTimer.current) {
      clearTimeout(cameraSilenceTimer.current);
      cameraSilenceTimer.current = null;
    }
    sessionHeartbeat.current = null;
    chunkStallTimer.current = null;
    uploadHeartbeatTimer.current = null;
    screenTrackMonitor.current = null;
  };

  const shouldSimulateFinalizeFailure = () => {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get("simulateFinalizeFailure") === "1") return true;
      return window.SCREENITY_SIMULATE_FINALIZE_FAILURE === true;
    } catch {
      return false;
    }
  };

  const buildFinalizeDiagnostics = ({
    stage,
    settledResults = [],
    rejectedResults = [],
    incompleteUploaders = [],
    reason = "finalize-failed",
  }) => {
    const screenMeta = screenUploader.current?.getMeta?.() || null;
    const cameraMeta = cameraUploader.current?.getMeta?.() || null;

    return {
      reason,
      stage,
      ts: Date.now(),
      settledResults: settledResults.map((result, i) => ({
        index: i,
        status: result?.status || "unknown",
        reason:
          result?.status === "rejected"
            ? String(result.reason?.message || result.reason || "unknown")
            : null,
      })),
      rejectedResults: rejectedResults.map((result, i) => ({
        index: i,
        reason: String(result.reason?.message || result.reason || "unknown"),
      })),
      incompleteUploaders,
      uploaderMeta: {
        screen: screenMeta,
        camera: cameraMeta,
      },
      recorderSession: recorderSession.current,
      finalizeContext: finalizeContextRef.current,
    };
  };

  // The offscreen document has no chrome.downloads, so the background saves it.
  const saveFileViaHost = async (objectUrl, filename) => {
    if (!IS_OFFSCREEN_HOST) {
      await chrome.downloads.download({
        url: objectUrl,
        filename,
        saveAs: false,
      });
      return;
    }
    const res = await chrome.runtime.sendMessage({
      type: "download-recovery-file",
      url: objectUrl,
      filename,
    });
    if (!res?.ok) throw new Error(res?.error || "download-relay-failed");
  };
  // The background reads the blob after it replies, so the offscreen URL outlives the call.
  const releaseObjectUrl = (objectUrl) => {
    if (IS_OFFSCREEN_HOST) setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
    else URL.revokeObjectURL(objectUrl);
  };

  const exportFinalizeDiagnostics = async (diagnostics) => {
    try {
      const payload = diagnostics ||
        finalizeFailureRef.current || { reason: "no-diagnostics" };
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json",
      });
      const objectUrl = URL.createObjectURL(blob);
      try {
        await saveFileViaHost(
          objectUrl,
          recoveryFilename({
            prefix: "Screenity-Finalize-Diagnostics",
            ext: "json",
          })
        );
      } finally {
        releaseObjectUrl(objectUrl);
      }
    } catch (err) {
      console.warn("[CloudRecorder][Finalize] Failed to export diagnostics", {
        error: err?.message || err,
      });
    }
  };

  const markFinalizeFailure = async (diagnostics) => {
    finalizeFailureRef.current = diagnostics;
    setFinalizeFailure(diagnostics);
    isFinishing.current = false;

    console.error("[CloudRecorder][Finalize] Finalization failed", diagnostics);

    await chrome.storage.local.set({
      lastFinalizeFailure: diagnostics,
    });
    await persistSessionState({
      status: "finalize-failed",
      finalizeFailureAt: Date.now(),
      finalizeFailureReason: diagnostics?.reason || "finalize-failed",
    });
    await setPipelineState("finalize-failed", {
      status: diagnostics?.reason || "finalize-failed",
    });
    try {
      if (!supersededTake()) {
        await chrome.storage.local.set({ sceneIdStatus: "failed" });
      }
    } catch {}

    // offscreen has no visible recovery UI; surface a modal in content. keep
    // offscreen:true so the retry/export commands route back to this doc.
    if (IS_OFFSCREEN_HOST) {
      try {
        await chrome.storage.local.set({ offscreen: true });
      } catch {}
      chrome.runtime
        .sendMessage({
          type: "finalize-failure",
          reason: diagnostics?.reason || "finalize-failed",
        })
        .catch(() => {});
    }
  };
  const exportLocalRecovery = async (reason = "upload failed") => {
    // Which step failed. A false return used to say nothing about why.
    let stage = "read-chunks";
    const reportFailed = (err = null) =>
      void emitUploadTelemetry("upload_recovery_export_failed", {
        stage,
        reason: `recovery-export-failed-${stage}-${reason}`,
        errMsg: err?.message || null,
      });
    try {
      let blob = null;
      let fromMemoryWindow = false;
      let fromCamera = false;
      const screenMime = trackContainers.screen || "video/webm";
      const cameraMime = trackContainers.camera || "video/webm";
      let blobMime = screenMime;
      const recovered = [];
      await chunksStore.iterate((value) => {
        recovered.push(value);
      });
      recovered.sort((a, b) => a.index - b.index);
      if (recovered.length > 0) {
        blob = createBlobFromChunks(
          recovered.map((c) => c.chunk),
          screenMime
        );
      }
      if (!blob) {
        blob = createBlobFromChunks(screenChunks.current, screenMime);
        if (!blob) {
          // Camera is the only footage left; the file name says so.
          blob = createBlobFromChunks(cameraChunks.current, cameraMime);
          fromCamera = Boolean(blob);
          blobMime = cameraMime;
        }
        fromMemoryWindow = Boolean(blob);
      }
      if (!blob) {
        stage = "no-data";
        reportFailed();
        return false;
      }
      stage = "download";
      // Purge drops Bunny-confirmed chunks mid-recording and the memory window
      // holds only the last 8, so either source can be missing the middle.
      const partial =
        fromMemoryWindow || chunksPurgedDuringRecordingRef.current === true;
      const objectUrl = URL.createObjectURL(blob);
      try {
        await saveFileViaHost(
          objectUrl,
          recoveryFilename({
            prefix: fromCamera
              ? "Screenity-Camera-Partial"
              : partial
                ? "Screenity-Partial"
                : "Screenity-Recovery",
            reason,
            ext: blobMime.includes("mp4") ? "mp4" : "webm",
          })
        );
        chrome.runtime.sendMessage({
          type: "show-toast",
          message: "Upload stalled. A recovery file was saved locally.",
        });
        // reason carries the partial flag because the server sanitizer keeps
        // it. The booleans below need allowlisting before they show up.
        void emitUploadTelemetry("upload_local_backup_degraded", {
          backupType: "recovery-export",
          reason: partial
            ? `recovery-export-partial-${reason}`
            : `recovery-export-${reason}`,
          partial,
          fromMemoryWindow,
          chunkCount: recovered.length,
          purgedScreenChunks: screenChunksPurgedCountRef.current,
          purgedBytes: chunksPurgedBytesRef.current,
        });
        return true;
      } finally {
        releaseObjectUrl(objectUrl);
      }
    } catch (err) {
      console.warn("Failed to export local recovery:", err);
      reportFailed(err);
      return false;
    }
  };

  // Background resume owns a crashed take (resumeJournal.js), cleanup included.
  // This host only has to stop the crashed take's scene id being reused.
  const tryRecoverPreviousSession = useCallback(async () => {
    if (recoveryAttempted.current) return;
    recoveryAttempted.current = true;
    try {
      const { recorderSession: storedSession } = await chrome.storage.local.get(
        ["recorderSession"]
      );
      if (
        !storedSession ||
        !RECOVERABLE_SESSION_STATUSES.has(storedSession.status)
      ) {
        return;
      }
      // A reloaded host lost the start message, so take the id the session
      // stamped; a session without one leaves it null (untagged video-ready).
      if (!takeAttemptIdRef.current && storedSession.recordingAttemptId) {
        takeAttemptIdRef.current = storedSession.recordingAttemptId;
      }
      await chrome.storage.local.remove(["sceneId", "sceneIdStatus"]);
      void emitUploadTelemetry("upload_recovery_available", {
        reason: "handed-to-resume",
        recordingSessionId: storedSession.id,
        projectId: storedSession.projectId || null,
      });
    } catch (err) {
      console.warn("Recovery check failed:", err);
    }
  }, []);

  const recoverPendingScenes = useCallback(async () => {
    try {
      const raw = await chrome.storage.local.get(["pendingSceneIndex"]);
      const pendingSceneIndex = Array.isArray(raw?.pendingSceneIndex)
        ? raw.pendingSceneIndex
        : [];
      if (!pendingSceneIndex.length) return;

      // A take still finishing in another page holds its scene; only orphans
      // are recovered here.
      const recoverOne = async (sceneId) => {
        const sceneKey = `pendingScene:${sceneId}`;
        const result = await chrome.storage.local.get([sceneKey]);
        const pending = result?.[sceneKey];
        // A take that just created its scene releases the lock before its
        // record is removed; the create status is written first.
        if (
          !pending ||
          pending.status === "created" ||
          (await getSceneCreateStatus(sceneId))?.status === "created"
        ) {
          await removePendingScene(sceneId);
          return;
        }

        const { projectId, screenMediaId, cameraMediaId, audioMediaId } =
          pending;

        if (!projectId) return;

        if (await pendingSceneExpired(sceneId)) {
          diagForward("scene-recover-abandoned", {
            projectId,
            sceneId,
            reason: "expired",
          });
          await removePendingScene(sceneId);
          return;
        }

        // Offline or signed out is not the server refusing the scene.
        if (navigator.onLine === false) return;
        const { screenityToken: recoverToken } =
          await chrome.storage.local.get(["screenityToken"]);
        if (!recoverToken) return;

        // A take that is finishing owns the pipeline state; re-read per write.
        const setRecoveryState = async (step) => {
          const { recorderPipelineState: live } =
            await chrome.storage.local.get(["recorderPipelineState"]);
          const otherTakeActive =
            live &&
            live.sceneId !== sceneId &&
            ACTIVE_PIPELINE_STEPS.has(live.step) &&
            Date.now() - (live.ts || 0) < PIPELINE_ACTIVE_TTL_MS;
          if (!otherTakeActive) {
            await setPipelineState(step, { projectId, sceneId });
          }
        };

        await setRecoveryState("scene-recovering");
        logDebugEvent("scene-recover-attempt", {
          projectId,
          sceneId,
        });

        const recoverResult = await recoverScene({
          projectId,
          sceneId,
          screenMediaId,
          cameraMediaId,
          audioMediaId,
        }).catch((err) => ({ ok: false, error: err?.message || String(err) }));

        if (recoverResult.ok) {
          // The media route records the id it is given, with no alias lookup,
          // so the media go under the scene the server holds them in. The
          // pending record and create status stay keyed on the minted id.
          const filedSceneId = recoverResult.sceneId || sceneId;
          await ensureMediaLinked({
            projectId,
            sceneId: filedSceneId,
            mediaIds: [screenMediaId, cameraMediaId, audioMediaId],
          });
          await setSceneCreateStatus(sceneId, "created", {
            recovered: true,
          });
          await removePendingScene(sceneId);
          await markSceneComplete(filedSceneId);
          await setRecoveryState("scene-recovered");
          logDebugEvent("scene-recover-success", {
            projectId,
            sceneId,
          });
        } else {
          logDebugEvent("scene-recover-failed", {
            projectId,
            sceneId,
            error: recoverResult.error,
          });
          // Only a definite refusal counts; 401, 403, 408, 429 and 5xx retry.
          const st = recoverResult.status;
          const definite =
            st >= 400 && st < 500 && ![401, 403, 408, 429].includes(st);
          if (definite) {
            const attempts = await countRecoveryFailure(sceneId);
            if (attempts >= MAX_RECOVERY_ATTEMPTS) {
              diagForward("scene-recover-abandoned", {
                projectId,
                sceneId,
                reason: "attempts",
                attempts,
              });
              await removePendingScene(sceneId);
            }
          }
        }
      };

      for (const sceneId of pendingSceneIndex) {
        const recovered = await recoverUnlessOwned(sceneId, () =>
          recoverOne(sceneId)
        );
        if (!recovered) {
          logDebugEvent("scene-recover-skip-live", { sceneId });
        }
      }
    } catch (err) {
      console.warn("Failed to recover pending scenes", err);
    }
  }, []);

  const attachMicToStream = (videoStream, micStream) => {
    if (!videoStream || !micStream) return videoStream;
    return new MediaStream([
      ...videoStream.getVideoTracks(),
      ...micStream.getAudioTracks(),
    ]);
  };

  // trackCodecs at start is the requested codec. HW encoders re-derive
  // profile/level from the SPS (e.g. requested High L4.2 yields High L4.0
  // at 1080p), so sync to the actual codec from the first encoded chunk's
  // decoderConfig.
  const syncActualVideoCodec = (track, recorder) => {
    const actual = recorder?.actualVideoCodec;
    if (!actual || trackCodecs[track] === actual) return;
    trackCodecs[track] = actual;
    const uploader =
      track === "screen"
        ? screenUploader.current
        : track === "camera"
        ? cameraUploader.current
        : null;
    uploader?.updateEncoderInfo?.({ codec: actual });
    persistSessionState({});
  };

  // The TUS filetype is fixed at uploader init, which runs before encoder
  // selection. A flip here leaves Bunny's label wrong, so record the truth.
  const syncSelectedContainer = (track, uploaderRef, container) => {
    const uploader = uploaderRef?.current;
    if (!uploader || !container) return;
    const declared = uploader.container || null;
    uploader.updateEncoderInfo?.({ container });
    if (declared && declared !== container) {
      void emitUploadTelemetry("upload_container_mismatch", {
        trackType: track,
        reason: `declared-${declared}-actual-${container}`,
      });
    }
  };

  const checkMaxMemory = () => {
    const now = Date.now();
    if (
      now - storagePressureRef.current.lastEstimateAt <
      STORAGE_CHECK_INTERVAL_MS
    ) {
      return;
    }
    storagePressureRef.current.lastEstimateAt = now;

    navigator.storage
      .estimate()
      .then((data) => {
        const minQuota = 25 * 1024 * 1024;
        const quota = data?.quota || 0;
        const usage = data?.usage || 0;
        const headroom = Math.max(0, quota - usage);
        const lowSpace = headroom > 0 && headroom < STORAGE_LOW_HEADROOM_BYTES;
        const critical =
          headroom > 0 && headroom < STORAGE_CRITICAL_HEADROOM_BYTES;

        storagePressureRef.current = {
          ...storagePressureRef.current,
          quota,
          usage,
          headroom,
          lowSpace,
          critical,
        };
        // The server sanitizer drops any other field name.
        const pressureFields = (severity) => ({
          reason: severity,
          storageQuotaBytes: quota,
          storageUsageBytes: usage,
          availableBytes: headroom,
        });

        if (quota < minQuota) {
          void emitUploadTelemetry(
            "upload_storage_pressure",
            pressureFields("quota-too-low")
          );
          chrome.storage.local.set({
            memoryError: true,
            cloudRecorderDegradedMode: {
              reason: "low-storage-quota",
              quota,
              usage,
              headroom,
              at: Date.now(),
            },
          });
          if (!storagePressureRef.current.stopSent) {
            storagePressureRef.current.stopSent = true;
            sendStopRecording("low-storage-quota");
          }
          return;
        }

        if (critical) {
          void emitUploadTelemetry(
            "upload_storage_pressure",
            pressureFields("critical")
          );
          chrome.storage.local.set({
            cloudRecorderDegradedMode: {
              reason: "critical-storage-headroom",
              quota,
              usage,
              headroom,
              at: Date.now(),
            },
          });
          if (!storagePressureRef.current.stopSent) {
            storagePressureRef.current.stopSent = true;
            chrome.runtime.sendMessage({
              type: "show-toast",
              message: chrome.i18n.getMessage("toastStorageCritical"),
            });
            sendStopRecording("critical-storage-headroom");
          }
        } else if (lowSpace && !storagePressureRef.current.warned) {
          storagePressureRef.current.warned = true;
          void emitUploadTelemetry(
            "upload_storage_pressure",
            pressureFields("warning")
          );
          chrome.runtime.sendMessage({
            type: "show-toast",
            message: chrome.i18n.getMessage("toastStorageLow"),
          });
        } else if (!lowSpace) {
          storagePressureRef.current.warned = false;
        }
      })
      .catch((err) => {
        console.warn("Failed to estimate storage usage:", err);
      });
  };

  const setMic = async (result) => {
    pendingMicIntent.current = Boolean(result.active);
    // A mic that came back is on the bus through its own stream and gain.
    if (reconnectedMicStream.current && audioInputGain.current) {
      applyReconnectedMicMute(Boolean(result.active));
      return;
    }
    // Separated takes have no audioInputGain (nothing is on the bus), so the
    // gain branch below never runs and the mic file records through a mute.
    // With its own bus the gain mutes too, so a mic that comes back during
    // the mute stays silent in the file until it is turned on.
    if (separatedAudio.current && micFileBus.current) {
      applyBusMicMute({
        gain: micFileBus.current.gain,
        stream: rawMicStream.current,
        active: Boolean(result.active),
      });
      return;
    }
    if (separatedAudio.current && rawMicStream.current) {
      rawMicStream.current.getAudioTracks().forEach((track) => {
        track.enabled = result.active;
      });
      return;
    }
    if (micStream.current && audioInputGain.current) {
      audioInputGain.current.gain.value = result.active ? 1 : 0;

      if (rawMicStream.current) {
        rawMicStream.current.getAudioTracks().forEach((track) => {
          track.enabled = result.active;
        });
      }
      return;
    }

    // Cold-start path: mic was off at recording start; acquire now and
    // wire into the existing graph.
    if (
      result.active &&
      !rawMicStream.current &&
      aCtx.current &&
      destination.current
    ) {
      if (isLazyAcquiringMic.current) return;
      isLazyAcquiringMic.current = true;
      try {
        const deviceId =
          result.defaultAudioInput ||
          (await chrome.storage.local.get(["defaultAudioInput"]))
            .defaultAudioInput;
        const acquired = await startAudioStream(deviceId);
        const acquireFailed = !acquired || !acquired.getAudioTracks().length;
        const tornDown =
          !aCtx.current || !destination.current || isFinishing.current;
        const userCanceled = pendingMicIntent.current === false;
        if (acquireFailed || tornDown || userCanceled) {
          try {
            acquired?.getTracks?.().forEach((t) => t.stop());
          } catch {}
          // See Recorder.jsx setMic for rationale.
          if (acquireFailed && !tornDown && !userCanceled) {
            try {
              chrome.storage.local.set({ micActive: false });
            } catch {}
          }
          return;
        }
        rawMicStream.current = acquired;
        // The separated recorder is built at start, only if a mic existed.
        // A mic turned on later has nothing to record into, so fall back to
        // muxing for the rest of this take. Before the build it still gets a
        // recorder, so flipping there sent the mic to Stream off a mic-less bus.
        if (
          separatedAudio.current &&
          recordersBuilt.current &&
          !micRecordedThisTake.current
        ) {
          separatedAudio.current = false;
          diagForward("separated-fallback-late-mic", {});
        } else if (separatedAudio.current && !recordersBuilt.current) {
          diagForward("separated-fallback-declined-early", {
            micRecordedThisTake: micRecordedThisTake.current,
          });
        }
        if (!separatedAudio.current) {
          audioInputGain.current = aCtx.current.createGain();
          const micSource = aCtx.current.createMediaStreamSource(acquired);
          micSource
            .connect(audioInputGain.current)
            .connect(destination.current);
          if (busTap.current) audioInputGain.current.connect(busTap.current);
          busSources.current.mic = true;
          busSourceNodes.current.mic = micSource;
        }
        // Set either way, matching the eager path: later consumers read
        // micStream as the audio bus.
        micStream.current = destination.current.stream;
      } finally {
        isLazyAcquiringMic.current = false;
      }
    }
  };

  const setAudioOutputVolume = (volume) => {
    if (audioOutputGain.current) {
      audioOutputGain.current.gain.value = volume;
    }
  };

  const setRecordingTimingState = async (nextState) => {
    try {
      await chrome.storage.local.set(nextState);
    } catch (err) {
      console.warn("Failed to persist recording timing state:", err);
    }
  };

  // The start time in storage says which take went live last. A take that starts
  // past a wedged one writes its own.
  const sharedRecordingFlagIsOurs = async () => {
    if (takeStartTimeRef.current == null) return false;
    try {
      const { recordingStartTime } = await chrome.storage.local.get([
        "recordingStartTime",
      ]);
      return recordingStartTime === takeStartTimeRef.current;
    } catch {
      return false;
    }
  };

  const flushPendingChunks = async () => {
    if (screenUploader.current) {
      try {
        await screenUploader.current.waitForPendingUploads?.();
      } catch (e) {
        console.warn("Error waiting for screen chunks to finish:", e);
      }
    }
    if (cameraUploader.current) {
      try {
        await cameraUploader.current.waitForPendingUploads?.();
      } catch (e) {
        console.warn("Error waiting for camera chunks to finish:", e);
      }
    }
  };

  // Deletes this take's uploads, and the project only when takeMayDeleteProject
  // allows it. `take` is the take's own copy of the shared storage keys.
  // keepProject: media only. keepKeys: leave the keys to the background's error reset.
  const deleteProject = async (
    take,
    uploadMeta,
    { restarting = false, keepProject = false, keepKeys = false } = {}
  ) => {
    const projectId = take?.projectId;
    if (!projectId) return;
    const live = await chrome.storage.local
      .get(LIVE_PROJECT_KEYS)
      .catch(() => null);
    const deleteVideo =
      !keepProject && takeMayDeleteProject({ ...take, restarting, live });
    if (deleteVideo && !keepKeys) {
      // Keys still naming the project would send the next Start, or a Finish,
      // to a deleted project. The rule just checked no later Start reused it.
      const stale = [];
      if (live.projectId === projectId) stale.push("projectId");
      if (live.multiProjectId === projectId) {
        stale.push("multiProjectId", "multiSceneCount", "multiLastSceneId");
      }
      if (stale.length) await chrome.storage.local.remove(stale).catch(() => {});
    }
    const screenMeta = uploadMeta?.screen;
    const cameraMeta = uploadMeta?.camera;

    const mediaToDelete = [];

    if (screenMeta?.videoId && screenMeta?.mediaId) {
      mediaToDelete.push({
        videoId: screenMeta.videoId,
        mediaId: screenMeta.mediaId,
        type: "video",
      });
    }

    if (cameraMeta?.videoId && cameraMeta?.mediaId) {
      mediaToDelete.push({
        videoId: cameraMeta.videoId,
        mediaId: cameraMeta.mediaId,
        type: "video",
      });
    }

    if (uploadMeta?.audio?.mediaId && uploadMeta?.audio?.videoId) {
      mediaToDelete.push({
        videoId: uploadMeta.audio.videoId,
        mediaId: uploadMeta.audio.mediaId,
        type: "audio",
      });
    }

    const { screenityToken } = await chrome.storage.local.get([
      "screenityToken",
    ]);
    // The empty cleanup and the dismiss both delete the take and no longer wait
    // for the answer, so skip a request an earlier one covers (a project delete
    // covers its media).
    const ids = mediaToDelete.map((m) => m.mediaId);
    const covered = sentDeletesRef.current.some(
      (d) =>
        d.projectId === projectId &&
        (d.deleteVideo || !deleteVideo) &&
        ids.every((id) => d.ids.includes(id))
    );
    if (covered) return;
    sentDeletesRef.current.push({ projectId, deleteVideo, ids });

    const url = `${API_BASE}/videos/${projectId}/delete/`;
    const init = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(screenityToken
          ? { Authorization: `Bearer ${screenityToken}` }
          : {}),
      },
      body: JSON.stringify({
        mediaToDelete,
        deleteProject: deleteVideo,
        sceneId: uploadMeta.sceneId,
        purgeAllPendingDeletes: false,
        deferDeleteUntilCommit: false,
        forceDelete: true,
        overrideUsedInCheck: true,
      }),
    };
    // Resolves once the request has left, not when the server answers (nobody
    // should wait on Bunny and the purge). keepalive survives the page closing
    // but throws TypeError over the shared 64 KB budget; resend that one plainly.
    fetch(url, { ...init, keepalive: true })
      .catch((err) => {
        if (err instanceof TypeError) return fetch(url, init);
        throw err;
      })
      .catch((err) => console.warn("❌ Delete request failed:", err));
  };

  const cancelLiveTap = () => {
    const tap = liveTapRef.current;
    liveTapRef.current = null;
    liveStopRef.current = null;
    tap?.cancel();
  };

  // A muxed take's audio store copies the mic inside the video file, so a closed
  // video upload confirms it too. Header-only video tracks hold no frames.
  const localCopyTracks = ({ headerOnly = [] } = {}) => {
    const st = sessionTrackState.current || {};
    // Closed and holding every byte the take placed in that file.
    const closed = (u, track) =>
      u?.getMeta?.()?.status === "completed" && uploadShortBy(track, u) === 0;
    const bytes = (t) =>
      headerOnly.includes(t)
        ? 0
        : (st[t]?.bytesRecorded || 0) +
          (pendingDurableRef.current[t] || []).length;
    const separated =
      retryingStopRef.current && stopAudioVerdict.current
        ? stopAudioVerdict.current.separated
        : separatedNow();
    return {
      screen: {
        localBytes: bytes("screen"),
        confirmed: closed(screenUploader.current, "screen"),
      },
      camera: {
        localBytes: bytes("camera"),
        confirmed: closed(cameraUploader.current, "camera"),
      },
      audio: separated
        ? null
        : {
            localBytes: bytes("audio"),
            confirmed:
              closed(audioUploader.current, "audio") ||
              closed(screenUploader.current, "screen") ||
              closed(cameraUploader.current, "camera"),
          },
      mic: separated
        ? { localBytes: bytes("audio"), confirmed: micAttachedRef.current }
        : null,
    };
  };

  // Every tail that deletes local chunks asks here first. A store whose bytes
  // the server has not confirmed keeps the whole take: its journal, its
  // session snapshot and its siblings are what resume and Retry finish it from.
  const releaseLocalCopy = async (proof, tail, opts = {}) => {
    const verdict = canReleaseLocalCopy({
      proof,
      tracks: localCopyTracks(opts),
    });
    if (!verdict.release) {
      await noteLocalCopyHeld(tail, verdict);
      return false;
    }
    // Closed uploads are not proof Bunny has the video. Bytes still on disk
    // are kept until a check confirms them, so the tail hands them off.
    if (proof === "user-discard") return true;
    const kept = Object.values(localCopyTracks(opts)).some(
      (t) => t && Number(t.localBytes) > 0
    );
    return kept ? "await" : true;
  };

  // Any chunk of this take left in a track store; a shared IDB store holds other takes' too.
  const localChunksPresent = async () => {
    const id = recorderSession.current?.id || recordingSessionId.current;
    const stores = [
      ["screen", chunksStore],
      ["audio", audioChunksStore],
      ["camera", cameraChunksStore],
    ];
    for (const [track, store] of stores) {
      try {
        if (storageBackends[track] !== "idb") {
          if ((await store.length()) > 0) return true;
          continue;
        }
        const entries = await summarizeStore(store, TRACK_KEY_PREFIX[track]);
        if (
          storeHasTakeChunks(entries, { sessionId: id, latestSessionId: id })
        ) {
          return true;
        }
      } catch {}
    }
    return false;
  };

  const handOffToConfirm = (awaitingOutcome) =>
    finalizeRecorderSession("awaiting-confirm", {
      keepOpfsSession: true,
      awaitingOutcome,
      micAttached: micAttachedRef.current,
    });

  const noteLocalCopyHeld = async (tail, verdict) => {
    console.warn(
      `[CloudRecorder] keeping the local copy (${tail}): ${verdict.held.join(",")}`
    );
    void emitUploadTelemetry("upload_local_copy_held", {
      reason: `local-copy-held-${tail}-${verdict.held.join("-")}`,
      uploaderType: "cloud_recorder",
    });
    await persistSessionState({
      localCopyHeld: { tail, tracks: verdict.held, at: Date.now() },
    }).catch(() => {});
  };

  // Each stored chunk names the take that wrote it, so a shared IDB store
  // says whose copy it holds.
  const chunkSessionTag = () => {
    const id = recorderSession.current?.id || recordingSessionId.current;
    return id ? { sessionId: id } : {};
  };

  // IDB is one store per track, shared by every take that falls back to it.
  // Another take's unreleased copy there must not be cleared or overwritten.
  const otherHeldIdbTracks = async () => {
    try {
      const all = (await chrome.storage.local.get(null)) || {};
      return heldIdbTracks(all, {
        excludeSessionId:
          recorderSession.current?.id || recordingSessionId.current || null,
        recoverableStatuses: RECOVERABLE_SESSION_STATUSES,
      });
    } catch {
      return [];
    }
  };

  // The held take with chunks in a shared IDB track store, or null. A store a later take
  // fully overwrote is no longer that take's; one surviving chunk keeps it. Untagged
  // chunks predate tagging and count as the latest take's, as on master.
  const idbStoreHeldBy = async (track, held) => {
    if (!held.some((h) => h.track === track)) return null;
    const store = { screen: chunksStore, camera: cameraChunksStore, audio: audioChunksStore }[track];
    if (!store) return null;
    const entries = await summarizeStore(store, TRACK_KEY_PREFIX[track]).catch(
      () => []
    );
    const latestSessionId = await chrome.storage.local
      .get(["recorderSession"])
      .then((r) => r?.recorderSession?.id || null)
      .catch(() => null);
    return idbStoreOwner(entries, track, held, { latestSessionId });
  };

  // A new take on IDB would clear the shared stores and write its chunks over
  // the held take's keys, so it may not start while they hold that take.
  // Returns the session id holding a store, or null.
  const idbHoldsAnotherTake = async () => {
    const tracks = ["screen", "camera", "audio"].filter(
      (t) => storageBackends[t] === "idb"
    );
    if (tracks.length === 0) return null;
    const held = await otherHeldIdbTracks();
    if (held.length === 0) return null;
    for (const track of tracks) {
      const owner = await idbStoreHeldBy(track, held);
      if (owner) {
        console.warn(
          `[CloudRecorder] IDB ${track} store holds unreleased take ${owner}`
        );
        return owner;
      }
    }
    return null;
  };

  const idbClearBlocked = async (backend, track) => {
    if (backend !== "idb") return false;
    const owner = await idbStoreHeldBy(track, await otherHeldIdbTracks());
    if (!owner) return false;
    console.warn(`[CloudRecorder] not clearing ${track}: IDB holds take ${owner}`);
    return true;
  };

  const classifyOwner = async (id) => {
    const held = await otherHeldIdbTracks();
    const ownedTracks = new Set();
    for (const track of ["screen", "camera", "audio"]) {
      if ((await idbStoreHeldBy(track, held)) === id) ownedTracks.add(track);
    }
    return classifyHeldTake((await chrome.storage.local.get(null)) || {}, id, {
      recoverableStatuses: RECOVERABLE_SESSION_STATUSES,
      ownedTracks,
    });
  };

  // "progressing": the earlier take is still uploading. "held": it needs
  // Recover or Discard. Each has its own modal.
  const refuseHeldIdbStart = (kind) => {
    const progressing = kind === "progressing";
    sendRecordingError(
      progressing
        ? "A recording is still uploading."
        : "A recording did not finish uploading.",
      false,
      progressing ? "REC_START_IDB_UPLOADING" : "REC_START_IDB_HELD"
    );
    logStartFlow("recording_error", {
      reason: progressing ? "idb-take-uploading" : "idb-held-take",
    });
    idbStartRefusedKind = progressing ? "uploading" : "held";
    startRefusedNoCapture = true;
    void emitUploadTelemetry("recording_start_refused", {
      backupType: "screen",
      storageBackend: storageBackends.screen,
      idbStartRefused: idbStartRefusedKind,
    });
  };

  // Runs before the new take has a project, journal or snapshot: a refused take
  // that wrote any would read as the latest and resume would clear the held
  // one's stores. Uploading takes get up to 30 s; one waiting on Bunny, 2 s.
  const releaseSupersededIdbTake = async () => {
    const tracks = ["screen", "camera", "audio"].filter(
      (t) => storageBackends[t] === "idb"
    );
    if (tracks.length === 0) return true;
    const latestSessionId = await chrome.storage.local
      .get(["recorderSession"])
      .then((r) => r?.recorderSession?.id || null)
      .catch(() => null);
    const readOwnEnd = async (sessionId, track, snap, mark) => {
      const opfs = snap?.storageBackends?.[track] === "opfs";
      let store;
      if (opfs) {
        // The old take's own folder, as settle reads it.
        try {
          store = openExistingChunksStore({
            sessionId: snap.opfsSessionId || sessionId,
            track,
            backend: "opfs",
          }).store;
        } catch {
          return Infinity;
        }
      } else {
        store = { screen: chunksStore, camera: cameraChunksStore, audio: audioChunksStore }[track];
      }
      if (!store) return null;
      const entries = await summarizeStore(store, TRACK_KEY_PREFIX[track]).catch(
        () => null
      );
      // An unreadable store is not read as empty: the take stays as it is.
      if (!entries) return Infinity;
      if (
        !opfs &&
        !storeHoldsTake(entries, {
          sessionId,
          latestSessionId,
          mark,
          tagged: snap?.chunksTagged === true,
        })
      ) {
        // Some of this take's chunks among another take's cannot be proven
        // against a receipt, so the take is held rather than read as empty.
        return storeHasTakeChunks(entries, {
          sessionId,
          latestSessionId,
          mark,
          tagged: snap?.chunksTagged === true,
        })
          ? Infinity
          : null;
      }
      const first = mark ? Number(mark.index) + 1 : 0;
      const tail = entries.filter((c) => c.index >= first);
      if (opfs && !tail.length) return null;
      return (
        (mark ? Number(mark.endByte) || 0 : 0) +
        tail.reduce((n, c) => n + c.size, 0)
      );
    };
    try {
      await releaseSupersededTakes({
        storage: chrome.storage.local,
        confirm: confirmTrack,
        localCheck: localVerdict,
        readOwnEnd,
        tracks,
        emit: (event, payload) => void emitUploadTelemetry(event, payload),
      });
      return true;
    } catch (err) {
      console.warn("[CloudRecorder] superseded-take release failed", err);
      // Nothing proved the take, and the start would clear its store. Hold it
      // so the gate counts it, and tell the caller to refuse.
      await holdAwaitingTakes({ storage: chrome.storage.local }).catch(() => {});
      return false;
    }
  };

  const awaitingTakeExists = async () => {
    try {
      const all = (await chrome.storage.local.get(null)) || {};
      return Object.entries(all).some(
        ([k, v]) =>
          k.startsWith("cloudRecorderSession:") && v?.status === "awaiting-confirm"
      );
    } catch {
      return false;
    }
  };

  const refuseOverHeldIdbTake = async () => {
    if (
      (await otherHeldIdbTracks()).length === 0 &&
      !(await awaitingTakeExists())
    )
      return false;
    if (!(await ensureChunkStoreReady())) return true;
    await ensureAudioChunkStoreReady();
    await ensureCameraChunkStoreReady();
    if (!(await releaseSupersededIdbTake())) {
      refuseHeldIdbStart("held");
      return true;
    }
    if ((await otherHeldIdbTracks()).length === 0) return false;
    const result = await waitForHeldTake({
      owner: idbHoldsAnotherTake,
      classify: classifyOwner,
    });
    if (result === "clear") return false;
    refuseHeldIdbStart(result);
    return true;
  };

  // The take's own uploads, the mic's Stream stub too: nothing else deletes them
  // once this take is gone. uploadMetaRef is only set at Stop.
  const takeUploadMeta = () =>
    uploadMetaRef.current || {
      screen: screenUploader.current?.getMeta?.() || null,
      camera: cameraUploader.current?.getMeta?.() || null,
      audio: audioUploader.current?.getMeta?.() || null,
      sceneId:
        screenUploader.current?.getMeta?.()?.sceneId ||
        cameraUploader.current?.getMeta?.()?.sceneId ||
        null,
    };

  // A cancel during the countdown can land while the take's creates are in
  // flight: a delete sent then lists no media and the server creates the stubs
  // after it. Waits (bounded) for the creates, then deletes with their ids.
  // Chained so deleteProject's dedupe sees the deletes in order. Only a thrown
  // away take waits; an error's cleanup goes at once.
  const deleteTakeUploads = (take, baseMeta, opts, { waitForCreates = true } = {}) => {
    const uploaders = {
      screen: screenUploader.current,
      camera: cameraUploader.current,
      audio: audioUploader.current,
    };
    const settleBy = waitForCreates
      ? (createSettleByRef.current ??= Date.now() + CREATE_SETTLE_MS)
      : 0;
    const send = async () => {
      const pending = Object.values(uploaders)
        .map((u) => u?.pendingCreate)
        .filter(Boolean);
      const waitMs = settleBy - Date.now();
      if (pending.length && waitMs > 0) {
        let timer = null;
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((r) => (timer = setTimeout(r, waitMs))),
        ]);
        clearTimeout(timer);
      }
      const meta = { ...baseMeta };
      for (const k of ["screen", "camera", "audio"]) {
        if (meta[k]?.mediaId) continue;
        const live = uploaders[k]?.getMeta?.();
        if (live?.mediaId && live?.videoId) meta[k] = live;
      }
      await deleteProject(take, meta, opts);
    };
    const queued = deleteChainRef.current.then(send, send);
    deleteChainRef.current = queued.catch(() => {});
    return queued;
  };

  const cleanupIfEmptyUploads = async (
    reason,
    { restarting = reason === "restart" } = {}
  ) => {
    if (emptyCleanupRef.current) return;
    const screenOffset = screenUploader.current?.offset ?? null;
    const cameraOffset = cameraUploader.current?.offset ?? null;
    const hasScreen = screenOffset !== null;
    const hasCamera = cameraOffset !== null;

    if (!hasScreen && !hasCamera) return;

    const isEmpty =
      (!hasScreen || screenOffset === 0) && (!hasCamera || cameraOffset === 0);

    if (!isEmpty) return;
    // Aborting clears the journals resume would need, so a take with bytes on
    // disk keeps them unless the user threw it away.
    const userDiscard = reason === "dismiss" || reason === "restart";
    const verdict = canReleaseLocalCopy({
      proof: userDiscard ? "user-discard" : "no-local-bytes",
      tracks: localCopyTracks(),
    });
    if (!verdict.release) {
      void noteLocalCopyHeld(`empty-${reason}`, verdict);
      return;
    }

    emptyCleanupRef.current = true;
    cancelLiveTap();

    console.warn(
      `[Screenity] empty upload cleanup reason=${reason} screenOffset=${screenOffset} cameraOffset=${cameraOffset}`
    );

    await Promise.allSettled([
      screenUploader.current?.abort?.(`empty-cleanup-${reason}`),
      cameraUploader.current?.abort?.(`empty-cleanup-${reason}`),
      audioUploader.current?.abort?.(`empty-cleanup-${reason}`),
    ]);

    try {
      // After Stop the live keys may already be the next take's project.
      const take =
        takeContextRef.current ||
        (await chrome.storage.local.get(TAKE_CONTEXT_KEYS));
      const uploadMeta = takeUploadMeta();

      // Not awaited: the capture stops and a restart goes on while a create
      // is still answering. The dismiss waits for the chain before "done".
      if (take?.projectId && uploadMeta) {
        // An error's reset is the background's (recording-error), and a
        // restart on this page still reads projectId.
        deleteTakeUploads(
          take,
          uploadMeta,
          { restarting, keepKeys: reason === "error" },
          { waitForCreates: userDiscard }
        ).catch((err) =>
          console.warn("❌ Failed to cleanup empty upload:", err)
        );
      }
    } catch (err) {
      console.warn("❌ Failed to cleanup empty upload:", err);
    }
  };

  // Permission, missing and busy cameras each get their own copy and a locale-independent code.
  const cameraOnlyFailure = (err) => {
    const name = err?.name;
    let kind = "BUSY";
    if (name === "NotAllowedError" || name === "SecurityError") kind = "PERM";
    else if (
      name === "NotFoundError" ||
      name === "DevicesNotFoundError" ||
      name === "OverconstrainedError"
    ) {
      kind = "NOTFOUND";
    }
    const key = {
      PERM: "cameraPermissionBlockedError",
      BUSY: "cameraBusyError",
      NOTFOUND: "cameraNotFoundError",
    }[kind];
    return {
      message: chrome.i18n.getMessage(key),
      code: `REC_START_CAMERA_${kind}`,
    };
  };

  const sendRecordingError = (why, cancel = false, errorCode = null) => {
    console.error(
      `[Screenity][CloudRecorder] sendRecordingError why=${
        typeof why === "string" ? why : JSON.stringify(why)
      } cancel=${cancel}`
    );
    // A failed take never hits markSceneComplete, so getOrCreateSceneId would
    // hand its "recording" id to the next take (the BG clear skips the editor).
    if (!supersededTake()) {
      chrome.storage.local.set({ sceneIdStatus: "failed" }).catch(() => {});
      // A late error from an earlier take must not hide this start's own cancel.
      startErrorSentRef.current = true;
    }
    void cleanupIfEmptyUploads("error");
    sendRecordingErrorBase(why, cancel, errorCode);
  };

  const captureStartupFailure = async (err, phase) => {
    const trackSnapshot = (stream) => {
      const tracks = stream?.getTracks?.() || [];
      return {
        exists: Boolean(stream),
        audioTracks: tracks.filter((track) => track.kind === "audio").map((track) => ({
          readyState: track.readyState || null,
          muted: Boolean(track.muted),
        })),
        videoTracks: tracks.filter((track) => track.kind === "video").map((track) => {
          let settings = {};
          try {
            settings = track.getSettings?.() || {};
          } catch {}
          return {
            readyState: track.readyState || null,
            muted: Boolean(track.muted),
            width: Number(settings.width) || null,
            height: Number(settings.height) || null,
            frameRate: Number(settings.frameRate) || null,
            displaySurface: settings.displaySurface || null,
          };
        }),
      };
    };

    // Read track state before storage and quota requests yield: the error
    // handler may stop the streams while those requests are in flight.
    const streams = {
      screen: trackSnapshot(screenStream.current),
      camera: trackSnapshot(cameraStream.current),
      mic: trackSnapshot(rawMicStream.current || micStream.current),
    };
    const clickLookup = startupClickLookupRef.current;
    const attemptId = clickLookup ? await clickLookup : null;
    // Hand the original exception to the background before quota and
    // snapshot-storage requests: cleanup can close this recorder meanwhile.
    if (attemptId) {
      const original = describeRecorderError(err);
      try {
        chrome.runtime.sendMessage({
          type: "startup-failure-telemetry",
          attemptId,
          snapshot: {
            phase, errorName: original.name, errorMessage: original.message,
            stage: startupStageRef.current?.stage || null,
            host: IS_OFFSCREEN_HOST ? "offscreen" : IS_IFRAME_CONTEXT ? "iframe" : "tab",
            recordingType: recordingType.current || null,
            capture: captureContextRef.current || null,
            separatedAudio: Boolean(separatedAudio.current),
            encoders: {
              kinds: { ...encoderKinds }, containers: { ...trackContainers },
              codecs: { ...trackCodecs }, reasons: { ...encoderReasons },
            },
            device: captureSessionDiag(),
            streams,
          },
        }).catch(() => {});
      } catch {}
    }
    let storage = {};
    let estimate = {};
    try {
      storage = await chrome.storage.local.get([
        "lastStreamAcquireError",
        "lastRecordingStartContext",
        "memoryError",
        "lowStorageAbortAt",
        "recorderPipelineState",
      ]);
    } catch {}
    try {
      estimate = (await navigator.storage?.estimate?.()) || {};
    } catch {}

    const memory = globalThis.performance?.memory;
    const d = describeRecorderError(err);
    const snapshot = {
      attemptId,
      ts: Date.now(),
      phase: String(phase || "unknown").slice(0, 48),
      errorName: d.name,
      errorMessage: d.message,
      stage: startupStageRef.current?.stage || null,
      stageAt: startupStageRef.current?.ts || null,
      host: IS_OFFSCREEN_HOST ? "offscreen" : IS_IFRAME_CONTEXT ? "iframe" : "tab",
      capture: captureContextRef.current || null,
      recordingType: recordingType.current || null,
      separatedAudio: Boolean(separatedAudio.current),
      streams,
      encoders: {
        kinds: { ...encoderKinds },
        containers: { ...trackContainers },
        codecs: { ...trackCodecs },
        reasons: { ...encoderReasons },
        hwSlots: encoderHwSlots,
        sticky: { disabled: encoderSticky.disabled, reason: encoderSticky.reason },
      },
      device: captureSessionDiag(),
      jsHeap: memory
        ? {
            usedBytes: Number(memory.usedJSHeapSize) || null,
            totalBytes: Number(memory.totalJSHeapSize) || null,
            limitBytes: Number(memory.jsHeapSizeLimit) || null,
          }
        : null,
      storageEstimate: {
        quota: Number(estimate.quota) || null,
        usage: Number(estimate.usage) || null,
        headroom:
          Number.isFinite(estimate.quota) && Number.isFinite(estimate.usage)
            ? Math.max(0, estimate.quota - estimate.usage)
            : null,
      },
      storageFlags: {
        memoryError: Boolean(storage.memoryError),
        lowStorageAbortAt: storage.lowStorageAbortAt || null,
        pipelineState: storage.recorderPipelineState || null,
        lastStreamAcquireError:
          storage.lastStreamAcquireError?.ts >= startupCaptureStartedAtRef.current
            ? storage.lastStreamAcquireError
            : null,
      },
      startContext:
        storage.lastRecordingStartContext?.ts >= startupCaptureStartedAtRef.current
          ? storage.lastRecordingStartContext
          : null,
      longTask: longTasks.snapshot(),
    };
    try {
      await chrome.storage.local.set({ lastRecorderStartFailure: snapshot });
    } catch {}
    diagForward("startup-failure", snapshot);
    if (snapshot.attemptId) {
      try {
        chrome.runtime.sendMessage({
          type: "startup-failure-telemetry",
          attemptId: snapshot.attemptId,
          snapshot,
        }).catch(() => {});
      } catch {}
    }
  };

  // A newer take has started, in the host or outside it, so this take's writes
  // to the shared current-take keys would land on that take.
  const supersededTake = () =>
    supersededInHost() ||
    isSupersededByAttempt({
      finishing: takeStoppedRef.current,
      ownAttemptId: takeAttemptIdRef.current,
      storedAttemptId: storedAttemptIdRef.current,
    });

  useEffect(() => {
    let changes = 0;
    const onChanged = (delta, area) => {
      if (area !== "local" || !delta?.recordingAttemptId) return;
      changes += 1;
      storedAttemptIdRef.current = delta.recordingAttemptId.newValue ?? null;
    };
    chrome.storage.onChanged.addListener(onChanged);
    const seen = changes;
    chrome.storage.local
      .get(["recordingAttemptId"])
      .then((res) => {
        // A change that arrived meanwhile is newer than this read.
        if (changes === seen) {
          storedAttemptIdRef.current = res?.recordingAttemptId ?? null;
        }
      })
      .catch(() => {});
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, []);

  // Each take owns its flag key, so clearing it never touches another take's.
  const clearMicUploadFlag = async () => {
    const key = micUploadFlagKeyRef.current;
    if (!key) return;
    micUploadFlagKeyRef.current = null;
    try {
      await chrome.storage.local.remove([key]);
    } catch {}
  };

  // Marker on the take's snapshot, kept on the live session so later snapshot
  // writes carry it. Settle reads it as the proof that lets local bytes go.
  const stampSessionProof = async (fields) => {
    try {
      const id = recorderSession.current?.id;
      const key = getSessionStateKey(id);
      if (!key) return;
      Object.assign(recorderSession.current, fields);
      const stored = (await chrome.storage.local.get([key]))[key];
      await chrome.storage.local.set({
        [key]: { ...(stored || recorderSession.current), ...fields },
      });
    } catch {}
  };

  // The next recording starts while this take drains: stop network work, keep
  // bytes, journals and the OPFS copy for the resume after the next Stop. Left
  // upload-stalled, which the held-takes page reads as still trying.
  const PARK_STAND_DOWN_MS = 5000;
  const parkDrainForNextTake = async () => {
    parkedRef.current = true;
    drainActiveRef.current = false;
    gapResendAbortRef.current = true;
    const bound = (p) =>
      Promise.race([
        Promise.resolve(p).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, PARK_STAND_DOWN_MS)),
      ]);
    await bound(
      Promise.all(
        [screenUploader, cameraUploader, audioUploader].map((ref) =>
          ref.current?.standDown?.("parked-next-take")
        )
      )
    );
    await persistSessionState({
      status: "upload-stalled",
      parkedAt: Date.now(),
      drainAfterStop: false,
    });
    const ctx = drainContextRef.current || {};
    await setPipelineState("parked", {
      projectId: ctx.projectId,
      sceneId: ctx.sceneId,
      details: "parked-next-take",
    });
    await chrome.storage.local.remove(["cloudRecorderHostBusy"]).catch(() => {});
    logDebugEvent("drain-parked", { sceneId: ctx.sceneId || null });
  };

  // Written before the uploaders abort, so a browser dying mid-discard or
  // mid-cancel can't have the take resumed back into the user's library.
  const markSessionDiscarded = async () => {
    try {
      const discardedId = recorderSession.current?.id;
      if (!discardedId) return;
      const { discardedRecordingSessionIds: prev } =
        await chrome.storage.local.get(["discardedRecordingSessionIds"]);
      const list = Array.isArray(prev) ? prev : [];
      await chrome.storage.local.set({
        discardedRecordingSessionIds: [
          ...list.filter((id) => id !== discardedId),
          discardedId,
        ].slice(-10),
      });
      // The list keeps ten, so a take that rolls off it still reads as discarded.
      await stampSessionProof({ discardedAt: Date.now() });
    } catch {}
  };

  // onDeletesSettled runs once this take's deletes have left the page (not
  // answered), before it closes or reloads: the background holds its teardown
  // until then.
  const dismissRecording = async (
    restarting = false,
    reason = "dismiss",
    { onDeletesSettled = null } = {}
  ) => {
    let settled = false;
    // After every delete this take asked for has left, the empty cleanup's too.
    const deletesSettled = async () => {
      await deleteChainRef.current;
      if (settled) return;
      settled = true;
      try {
        onDeletesSettled?.();
      } catch {}
    };
    // A discarded take says nothing about the machine: stop without a record.
    endPolicyForTake({ record: false });
    takeSeqRef.current += 1;
    if (pendingStartRef.current) markStartEnded();
    clearPendingStart();
    cancelLiveTap();
    await markSessionDiscarded();
    setInitProject(false);
    // A restart records into the project again. A cancel in its countdown is
    // an ordinary dismiss: the stamp keeps a project this Start did not make.
    const keepsProject = restarting;
    await cleanupIfEmptyUploads(restarting ? "restart" : "dismiss", {
      restarting: keepsProject,
    });

    stopTabKeepAlive();
    await setRecordingTimingState({
      recording: false,
      paused: false,
      recordingStartTime: null,
      pausedAt: null,
      totalPausedMs: 0,
    });
    pausedStateRef.current = false;
    const dismissWhy = restarting ? "dismiss-restart" : "dismiss-recording";
    await runDismissStoreClears({
      refusedStart: startRefusedNoCapture,
      audioBackend: storageBackends.audio,
      hasUnpaidIdbMic: hasPendingIdbMicDebt,
      clearAudio: () => clearAudioChunkStore(dismissWhy),
      clearCamera: () => clearCameraChunkStore(dismissWhy),
      clearOffer: () => clearLocalScreenPlaybackOffer(dismissWhy),
    });

    const take = await chrome.storage.local.get([
      "projectId",
      "multiMode",
      "multiSceneCount",
      "recordingToScene",
      "startCreatedProjectId",
    ]);
    const { projectId, multiMode, multiSceneCount, recordingToScene } = take;

    if (restarting) {
      // Read before the aborts and the nulling below. A take with bytes is
      // not cleaned up as empty, so this is the only delete for its stubs.
      const restartMeta = emptyCleanupRef.current ? null : takeUploadMeta();
      await Promise.allSettled([
        screenUploader.current?.abort?.(`restart-${reason}`),
        cameraUploader.current?.abort?.(`restart-${reason}`),
        audioUploader.current?.abort?.(`restart-${reason}`),
      ]);
      // Media only: a restart never deletes the project. Not awaited: the
      // page stays open and the ids were read above.
      const hasMedia = ["screen", "camera", "audio"].some(
        (k) => restartMeta?.[k]?.mediaId
      );
      if (projectId && hasMedia) {
        deleteTakeUploads(take, restartMeta, { restarting: true }).catch((err) =>
          console.warn("❌ Failed to delete media:", err)
        );
      }
      try {
        await finalizeRecorderSession("restarting");
      } catch {}
      uploadMetaRef.current = null;
      sentLast.current = false;
      screenUploader.current = null;
      cameraUploader.current = null;
      audioUploader.current = null;
      uploadersInitialized.current = false;
      uploadersPrepared.current = false;
      cleanupTimers();
      return;
    }

    cleanupTimers();
    stopAllIntervals();

    isRestarting.current = true;

    await Promise.allSettled([
      screenUploader.current?.abort?.(`dismiss-${reason}`),
      cameraUploader.current?.abort?.(`dismiss-${reason}`),
      audioUploader.current?.abort?.(`dismiss-${reason}`),
    ]);

    await stopRecording(false, `dismiss-${reason}`);

    const uploadMeta = uploadMetaRef.current;
    if (!uploadMeta) {
      console.warn("No upload metadata available for cleanup");
      await deletesSettled();
      return;
    }

    if (multiMode) {
      if (multiSceneCount === 0) {
        // A reused project still holds an earlier take (take 1 finishing
        // before its scene lands): later takes keep joining it. Decided
        // before the request, so a failed delete cannot split the takes.
        const live = await chrome.storage.local
          .get(LIVE_PROJECT_KEYS)
          .catch(() => null);
        const keptReused =
          Boolean(projectId) &&
          !recordingToScene &&
          !takeMayDeleteProject({ ...take, restarting: keepsProject, live });
        if (!recordingToScene && projectId) {
          try {
            await deleteTakeUploads(take, uploadMeta, {
              restarting: keepsProject,
            });
          } catch (err) {
            console.warn("❌ Failed to delete project:", err);
          }
        }
        if (!keptReused) {
          await chrome.storage.local.remove([
            "multiProjectId",
            "multiSceneCount",
          ]);
          await chrome.storage.local.remove("projectId");
        }
      } else if (projectId) {
        // A scene landed (or the count is unknown): the project is never this
        // take's to delete. Its own uploads are, or nothing else removes them.
        try {
          await deleteTakeUploads(take, uploadMeta, { keepProject: true });
        } catch (err) {
          console.warn("❌ Failed to delete media:", err);
        }
      }

      uploadMetaRef.current = null;
      await deletesSettled();

      return;
    }

    if (projectId) {
      try {
        await deleteTakeUploads(take, uploadMeta, { restarting: keepsProject });
      } catch (err) {
        console.warn("❌ Failed to delete project:", err);
      }
    }

    if (!multiMode) {
      await chrome.storage.local.remove("projectId");
    }
    uploadMetaRef.current = null;
    isInit.current = false;
    await deletesSettled();

    await flushInflightTelemetry();
    if (!IS_IFRAME_CONTEXT) {
      try {
        window.close();
      } catch {}
      return;
    }
    window.location.reload();
  };

  const restartRecording = async () => {
    micDropRef.current = null;
    micDropHistory.current = null;
    micBackProbes.current = [];
    micReconnectGen.current += 1;
    micReconnectBudget.current = { recent: [] };
    liveMicTrackRef.current = null;
    clearMicReconnectFlag();
    await setCloudRestartPhase("restart-requested", {
      hasTarget: Boolean(target.current),
      hadRegionMode: Boolean(regionRef.current),
    });
    isRestarting.current = true;
    await dismissRecording(true, "restart");
    await setCloudRestartPhase("restart-dismissed");
    // Keep capture streams; only stop recorder instances.
    await stopAllRecorders({ stopStreams: false, saveTake: false });
    await setCloudRestartPhase("restart-recorders-stopped");
    // The tracks are reused: restore the rates the policy lowered and the camera
    // it stopped. The plan stays for the new take.
    try {
      const { cameraWasStopped, original } = await policyTake.current.reset({
        restoreTracks: true,
        keepPlan: true,
      });
      if (cameraWasStopped) {
        const camConstraints = cameraReacquireConstraints(original);
        try {
          cameraStream.current = await getVideoStreamWithFallback(
            camConstraints,
            original?.cameraDeviceId || null
          );
          bindCameraTrack(cameraStream.current?.getVideoTracks?.()[0]);
        } catch (err) {
          console.warn("Camera not reacquired on restart:", err);
          cameraStream.current = null;
        }
      }
    } catch {}
    await ensureLiveMic();
    screenChunks.current = [];
    cameraChunks.current = [];
    audioChunks.current = [];
    await clearAudioChunkStore("restart");
    await clearCameraChunkStore("restart");
    resetSessionTrackState();
    recoveryExportedRef.current = false;
    audioCaptureDegradedRef.current = false;
    recordersBuilt.current = false;
    micRecordedThisTake.current = false;
    index.current = 0;
    lastTimecode.current = 0;

    try {
      await chrome.storage.local.set({
        firstChunkAt: null,
        lastChunkAt: null,
        recordingStallLevel: 0,
        tabStreamIdCache: null,
      });
    } catch {}

    if (IS_IFRAME_CONTEXT && !target.current) {
      sendRecordingError("No crop target for restart.");
      return false;
    }

    const initGen = uploadGenRef.current + 1;
    uploadersInitialized.current = await initializeUploaders({
      forceNewSceneId: true,
      onPrepared: () => {
        uploadersPrepared.current = true;
      },
    });
    if (!uploadersInitialized.current) {
      if (uploadGenRef.current !== initGen || createsAbandonedRef.current)
        return false;
      uploadersPrepared.current = false;
      clearPendingStart();
      initFailedRef.current = true;
      await setCloudRestartPhase("restart-failed", {
        reason: "uploaders-init-failed",
      });
      sendRecordingError("Failed to re-initialize uploaders on restart.");
      return false;
    }
    if (IS_IFRAME_CONTEXT && target.current) {
      regionRef.current = true;
    }
    await setCloudRestartPhase("restart-uploaders-initialized", {
      hasTarget: Boolean(target.current),
      regionMode: Boolean(regionRef.current),
    });
    await setCloudRestartPhase("restart-ready");
    return true;
  };

  // A failed create is retried while the take is live (backoff in createRetry.js);
  // the recorder is already buffering, so it costs upload latency only. Stop ends
  // the retries and finalize holds the take for Recover, local bytes untouched.
  const createUploadWithRetry = async (
    track,
    uploader,
    projectId,
    opts,
    gen,
    onRefusedEarly
  ) => {
    const takeOver = () =>
      gen !== uploadGenRef.current ||
      Boolean(createRefusedRef.current) ||
      isFinishing.current ||
      catchUpStoppedRef.current ||
      createsAbandonedRef.current ||
      uploader !== uploaderRefFor(track).current ||
      ["aborted", "stood-down", "completed"].includes(uploader.status);
    const created = await retryCreate({
      create: () => uploader.initialize(projectId, opts),
      shouldStop: takeOver,
      wait: (ms) => new Promise((r) => setTimeout(r, ms)),
      onFail: (err, attempt) => {
        void emitUploadTelemetry("upload_create_retry", {
          projectId,
          trackType: track,
          attempt: attempt + 1,
          message: err?.message || String(err),
          recording: Boolean(screenRecorder.current || cameraRecorder.current),
        });
        const live =
          startPastGateRef.current ||
          Boolean(screenRecorder.current || cameraRecorder.current);
        // A refusal (quota, ownership, bad request) cannot change on retry. A missing
        // sign-in is the same before the first frame; mid-take it is retried.
        if (
          track !== "audio" &&
          (isPermanentCreateFailure(err) || (!live && isAuthCreateFailure(err)))
        ) {
          if (gen === uploadGenRef.current && !createRefusedRef.current) {
            createRefusedRef.current = { track, status: err.status, live };
            if (!live) onRefusedEarly?.();
          }
          return "give-up";
        }
        if (track !== "audio") return undefined;
        // Audio is supplementary: record without it.
        console.warn("Audio uploader init failed; continuing without it:", err);
        logDebugEvent("audio-uploader-init-failed", {
          error: err?.message || String(err),
        });
        if (gen === uploadGenRef.current && audioUploader.current === uploader) {
          audioUploader.current = null;
        }
        return "give-up";
      },
    });
    if (!created) {
      if (
        track !== "audio" &&
        gen === uploadGenRef.current &&
        !createRefusedRef.current &&
        takeOver()
      ) {
        createsAbandonedRef.current = true;
      }
      return false;
    }
    // The take ended or was replaced while this create was in flight. Leave
    // the new media idle: no catch-up, no heartbeat.
    if (takeOver()) {
      uploader.pause?.();
      uploader.stopHeartbeat?.();
      return false;
    }
    // Brings the track level with what was recorded while it had no upload.
    uploader.setTakeBytes?.(takeBytesRef.current[track] || 0);
    if (catchUpRef.current[track]) catchUpRef.current[track].retryAt = 0;
    if (uploadBehindRef.current[track]) void catchUpUpload(track);
    return true;
  };

  const uploaderRefFor = (track) =>
    track === "screen"
      ? screenUploader
      : track === "camera"
        ? cameraUploader
        : audioUploader;

  const initializeUploaders = async ({
    forceNewSceneId = false,
    onPrepared = null,
  } = {}) => {
    // A new generation. A retry loop left over from an earlier take sees the
    // mismatch and stops without touching this take's flags.
    const gen = (uploadGenRef.current += 1);
    createsAbandonedRef.current = false;
    videoCreatedRef.current = false;
    createRefusedRef.current = null;
    startPastGateRef.current = false;
    initFailedRef.current = false;
    catchUpStoppedRef.current = false;
    takeBytesRef.current = { screen: 0, camera: 0, audio: 0 };
    uploadBehindRef.current = { screen: false, camera: false, audio: false };
    catchUpRef.current = {};
    screenChunkByteRangesRef.current = [];
    cameraChunkByteRangesRef.current = [];
    audioChunkByteRangesRef.current = [];
    try {
      emptyCleanupRef.current = false;
      sentDeletesRef.current = [];
      createSettleByRef.current = null;
      // Set when a supersampled screen track is lowered for MediaRecorder, so the
      // reported dims don't depend on applyConstraints having landed yet.
      let constrainedScreenDims = null;
      const { projectId } = await chrome.storage.local.get(["projectId"]);
      const sessionId = ensureRecordingSessionId();

      const sceneId = await getOrCreateSceneId({
        forceNew: forceNewSceneId,
      });
      await chrome.storage.local.set({
        sceneId,
        sceneIdStatus: "recording",
      });
      await setPipelineState("uploaders-initializing", {
        projectId,
        sceneId,
      });
      logDebugEvent("uploaders-init-start", { projectId, sceneId });
      liveIdsRef.current = projectId ? { videoId: projectId, sceneId } : null;

      if (!projectId) {
        throw new Error("Missing projectId");
      }

      const onUploaderTelemetry =
        (trackType) =>
        (eventName, payload = {}) => {
          void emitUploadTelemetry(eventName, {
            projectId,
            sceneId,
            trackType,
            ...payload,
          });
        };

      const onUploaderStateChange =
        (trackType) =>
        (state = {}) => {
          patchTrackState(trackType, {
            lastUploadOffset: state?.offset || 0,
            uploaderUpdatedAt: Date.now(),
          });
          // The journal itself is already durable; this only mirrors its offset.
          if (state?.reason === "journal-persisted") requestSessionPersist();
          else persistSessionState();
          if (state?.status === "error" && state?.error) {
            persistSessionState({
              uploadHealth: "error",
              uploadError: state.error,
              uploadErrorTrack: trackType,
            });
          }
        };

      // Stashed init options; all three /api/bunny/videos POSTs fire
      // in parallel below. Partners are discovered by shared sceneId
      // server-side, so camera/audio no longer need screen's mediaId.
      let screenInitOpts = null;
      let cameraInitOpts = null;
      let audioInitOpts = null;

      // Pick encoder/container per track before constructing uploaders.
      // TUS Upload-Metadata filetype is fixed at create time and can't
      // be re-declared on PATCH. Plan is cached.
      const screenSettings =
        screenStream.current?.getVideoTracks?.()?.[0]?.getSettings?.() || {};
      const cameraSettings =
        cameraStream.current?.getVideoTracks?.()?.[0]?.getSettings?.() || {};
      const probeOptions = {
        screenWidth: Number(screenSettings.width) || 1920,
        screenHeight: Number(screenSettings.height) || 1080,
        cameraWidth: Number(cameraSettings.width) || 1280,
        cameraHeight: Number(cameraSettings.height) || 720,
        framerate:
          Number(screenSettings.frameRate) ||
          Number(cameraSettings.frameRate) ||
          30,
      };
      const { inspectTrackPlan } = await import("./encoder/chooseEncoder");
      // Parallel: probeHwSlots inside chooseEncoder is memoized
      // (_hwSlotsPromise) so concurrent calls share the same probe;
      // the three inspectTrackPlan calls don't conflict.
      const [screenPlan, cameraPlan, audioPlan] = await Promise.all([
        inspectTrackPlan({ track: "screen", probeOptions }),
        inspectTrackPlan({ track: "camera", probeOptions }),
        // Same stream the audio recorder gets, so the container reported to TUS
        // survives an MP4 start() that throws.
        inspectTrackPlan({
          track: "audio",
          // Raw track even when a mic file bus exists: the build makes the bus
          // or raw choice, so a take that falls back keeps the old container decision.
          stream: rawMicStream.current,
          separated: separatedAudio.current,
        }),
      ]);
      encoderKinds.screen = screenPlan.kind;
      encoderKinds.camera = cameraPlan.kind;
      encoderKinds.audio = audioPlan.kind;
      // Constrain here, not at start(): the dims reported below are read off this
      // track, and MediaRecorder has no resize stage. Target the cloud tier, not
      // the WebCodecs 1080p cap, or the fallback silently loses its 1440p.
      if (captureCapRef.current?.oversampled || captureCapRef.current?.highRes) {
        const screenVideoTrack = screenStream.current?.getVideoTracks?.()[0];
        const before = screenVideoTrack?.getSettings?.() || {};
        let outcome;
        if (encoderKinds.screen === "mediarecorder") {
          // R3 caps capture at 720p too; the user's own smaller tier wins.
          const tier = getResolutionForQuality();
          const planCap = policyTake.current.plan()?.rungInfo?.size === "720p";
          const cloudTier =
            planCap && tier.width * tier.height > 1280 * 720
              ? { width: 1280, height: 720 }
              : tier;
          outcome = await constrainTrackDown(
            screenVideoTrack,
            cloudTier.width,
            cloudTier.height
          );
          // Aspect is preserved on the way down, so derive the dims rather than
          // assuming the tier: an ultrawide lands at 2560x1072, not 2560x1440.
          if (outcome === "lowered") {
            const fitted = computeEncodedDimensions({
              width: before.width,
              height: before.height,
              capWidth: cloudTier.width,
              capHeight: cloudTier.height,
            });
            if (fitted.width > 0) constrainedScreenDims = fitted;
          }
        } else {
          const cap = encodeCapRef.current || CAP_1080P;
          outcome = await enforceOversampleRatio(
            screenVideoTrack,
            cap.width,
            cap.height
          );
        }
        chrome.runtime
          .sendMessage({
            type: "diag-forward",
            event: "cloudrecorder-oversample",
            data: {
              outcome,
              kind: encoderKinds.screen,
              trackW: before.width ?? null,
              trackH: before.height ?? null,
            },
          })
          .catch(() => {});
      }
      encoderReasons.screen = screenPlan.reason || null;
      encoderReasons.camera = cameraPlan.reason || null;
      encoderReasons.audio = audioPlan.reason || null;
      // Best-effort: never let this read block recording start.
      try {
        const { getFastRecorderStickyState } = await import(
          "../../media/fastRecorderGate"
        );
        const sticky = await getFastRecorderStickyState();
        encoderSticky = {
          disabled: sticky?.disabled === true,
          reason: sticky?.reason || null,
          details: sticky?.disabled === true ? sticky?.details || null : null,
        };
      } catch {
        encoderSticky = { disabled: null, reason: null, details: null };
      }
      trackContainers.screen = screenPlan.container;
      trackContainers.camera = cameraPlan.container;
      trackContainers.audio = audioPlan.container;
      trackCodecs.screen = screenPlan.codec;
      trackCodecs.camera = cameraPlan.codec;
      trackCodecs.audio = audioPlan.codec;
      encoderHwSlots =
        screenPlan.hwSlots || cameraPlan.hwSlots || encoderHwSlots;
      logDebugEvent("encoder-plan", {
        screen: screenPlan,
        camera: cameraPlan,
        audio: audioPlan,
      });

      const onStall = (trackType) => (payload) => {
        stallNotified.current = true;
        persistSessionState({
          uploadHealth: "stalled",
          stalledAt: Date.now(),
          stalledMediaId: payload?.mediaId || null,
          stalledOffset: payload?.offset || 0,
          stalledTrack: trackType,
        });
        void emitUploadTelemetry("upload_stalled", {
          projectId,
          sceneId,
          trackType,
          mediaId: payload?.mediaId || null,
          bunnyVideoId: payload?.videoId || null,
          offset: payload?.offset || 0,
          stallMs: payload?.diff || null,
          reason: payload?.reason || "heartbeat",
          uploaderType: "bunny_tus",
        });
        chrome.runtime.sendMessage({
          type: "upload-stalled",
          offset: {
            screen: payload?.offset || screenUploader.current?.offset || 0,
            camera: cameraUploader.current?.offset || 0,
          },
        });
      };

      if (screenStream.current) {
        screenUploader.current = new BunnyTusUploader({
          clientSessionId: getClientSessionId(),
          sessionId,
          trackType: "screen",
          chunkSize: uploadChunkSizeForCap(
            encodeCapRef.current,
            screenFpsRef.current
          ),
          container: trackContainers.screen,
          codec: trackCodecs.screen,
          encoderKind: encoderKinds.screen,
          onProgress: ({ offset }) => {
            const now = Date.now();
            lastUploadProgress.current = {
              ...lastUploadProgress.current,
              screen: offset,
              ts: now,
            };
            patchTrackState("screen", {
              lastUploadOffset: offset,
              uploaderUpdatedAt: now,
            });
            if (now - (lastUploadProgress.current.lastPersistAt || 0) > 2000) {
              lastUploadProgress.current.lastPersistAt = now;
              requestSessionPersist();
            }
          },
          onStall: onStall("screen"),
          onTelemetry: onUploaderTelemetry("screen"),
          onStateChange: onUploaderStateChange("screen"),
        });
        const track = screenStream.current.getVideoTracks()[0];
        let width, height;
        if (regionRef.current && target.current) {
          // CSS pixels from the resize handle, so half the encoded frame on a 2x
          // display. Known issue: getSettings() after cropTo() reports the
          // uncropped tab size until frames flow, so it is no safer.
          width = regionWidth.current;
          height = regionHeight.current;
        } else if (constrainedScreenDims) {
          width = constrainedScreenDims.width;
          height = constrainedScreenDims.height;
        } else {
          const settings = track.getSettings();
          width = settings.width;
          height = settings.height;
        }
        // WebCodecs caps encoded resolution at 1080p via the resize canvas;
        // record the post-downscale dims on the Media doc + scene so any
        // pixel-math against the encoded video is consistent. MediaRecorder
        // path records at native, so dims pass through unchanged.
        if (encoderKinds.screen === "webcodecs") {
          const cap = encodeCapRef.current || CAP_1080P;
          const downscaled = computeEncodedDimensions({
            width,
            height,
            capWidth: cap.width,
            capHeight: cap.height,
          });
          if (downscaled.width > 0 && downscaled.height > 0) {
            width = downscaled.width;
            height = downscaled.height;
          }
        }
        // Stash options; fire all 3 inits in parallel below.
        screenInitOpts = {
          title: "Screen Recording",
          type: "screen",
          width,
          height,
          sceneId,
          sessionId,
        };
      }

      if (cameraStream.current) {
        cameraUploader.current = new BunnyTusUploader({
          clientSessionId: getClientSessionId(),
          sessionId,
          trackType: "camera",
          container: trackContainers.camera,
          codec: trackCodecs.camera,
          encoderKind: encoderKinds.camera,
          onProgress: ({ offset }) => {
            const now = Date.now();
            lastUploadProgress.current = {
              ...lastUploadProgress.current,
              camera: offset,
              ts: now,
            };
            patchTrackState("camera", {
              lastUploadOffset: offset,
              uploaderUpdatedAt: now,
            });
            if (now - (lastUploadProgress.current.lastPersistAt || 0) > 2000) {
              lastUploadProgress.current.lastPersistAt = now;
              requestSessionPersist();
            }
          },
          onStall: onStall("camera"),
          onTelemetry: onUploaderTelemetry("camera"),
          onStateChange: onUploaderStateChange("camera"),
        });
        const track = cameraStream.current.getVideoTracks()[0];
        if (track?.readyState === "ended") {
          throw new Error("Camera track has ended");
        }
        let { width, height } = track.getSettings();
        if (encoderKinds.camera === "webcodecs") {
          const downscaled = computeEncodedDimensions({ width, height });
          if (downscaled.width > 0 && downscaled.height > 0) {
            width = downscaled.width;
            height = downscaled.height;
          }
        }
        // Omit linkedMediaId; server groups partners by shared sceneId
        // in usedIn now. Lifts the serial wait on screen's mediaId
        // (~3s dev, 500ms-1s prod).
        cameraInitOpts = {
          title: "Camera Recording",
          type: "camera",
          linkedMediaId: null,
          width,
          height,
          sceneId,
          sessionId,
        };
      }

      const { micActive } = await chrome.storage.local.get(["micActive"]);
      // Only init the audio uploader when mic is actually on; a non-
      // empty getAudioTracks() isn't enough since we attach a muted
      // mic stream for system-audio mixing.
      // A separated mic goes to Storage instead: Stream stamps an audio-only
      // file with duration 1 and no plain URL. See uploadMicToStorage.js.
      if (
        micActive === true &&
        !separatedNow() &&
        rawMicStream.current?.getAudioTracks?.().length
      ) {
        // Audio uploader failures are non-fatal; recording proceeds
        // without an audio track if init fails (mic supplementary).
        try {
          audioUploader.current = new BunnyTusUploader({
            clientSessionId: getClientSessionId(),
            sessionId,
            trackType: "audio",
            container: trackContainers.audio,
            codec: trackCodecs.audio,
            encoderKind: encoderKinds.audio,
            onProgress: ({ offset }) => {
              const now = Date.now();
              patchTrackState("audio", {
                lastUploadOffset: offset,
                uploaderUpdatedAt: now,
              });
            },
            onStall: onStall("audio"),
            onTelemetry: onUploaderTelemetry("audio"),
            onStateChange: onUploaderStateChange("audio"),
          });
          audioInitOpts = {
            title: "Audio Recording",
            type: "audio",
            // See comment above for cameraInitOpts; sceneId-based
            // partner discovery makes linkedMediaId optional and lets
            // this fire in parallel with the screen + camera inits.
            linkedMediaId: null,
            sceneId,
            sessionId,
          };
        } catch (audioErr) {
          console.warn(
            "⚠️ Audio uploader init failed; recording will continue without an audio track:",
            audioErr
          );
          logDebugEvent("audio-uploader-init-failed", {
            error: audioErr?.message || String(audioErr),
          });
          audioUploader.current = null;
        }
      }

      // Everything the recorders read from the uploaders is settled, so the
      // countdown can start. The creates race it: chunks recorded before a create
      // lands wait on disk.
      uploadersPrepared.current = true;
      await onPrepared?.();

      // All 3 TUS inits in parallel. No serial dependency anymore -
      // sceneId-based partner discovery on the server side replaces
      // the old screen.mediaId → linkedMediaId chain.
      const creates = [
        ["screen", screenUploader, screenInitOpts],
        ["camera", cameraUploader, cameraInitOpts],
        ["audio", audioUploader, audioInitOpts],
      ];
      const parallelInits = [];
      let refuseEarly = () => {};
      const refusedEarly = new Promise((r) => {
        refuseEarly = r;
      });
      for (const [track, ref, opts] of creates) {
        const uploader = ref.current;
        if (!uploader || !opts) continue;
        parallelInits.push(
          createUploadWithRetry(
            track,
            uploader,
            projectId,
            opts,
            gen,
            () => refuseEarly()
          ).then(
            (created) => {
              if (!created) return;
              if (track !== "audio" && gen === uploadGenRef.current) {
                videoCreatedRef.current = true;
              }
              logDebugEvent("uploader-ready", {
                type: track,
                projectId,
                sceneId,
                mediaId: uploader.getMeta()?.mediaId || null,
                videoId: uploader.getMeta()?.videoId || null,
              });
            }
          )
        );
      }
      // A refusal before the first frame ends the wait at once; a create
      // still in flight is left to land idle (see createUploadWithRetry).
      if (parallelInits.length) {
        await Promise.race([Promise.all(parallelInits), refusedEarly]);
      }
      if (gen !== uploadGenRef.current) return false;
      if (createRefusedRef.current) {
        const refused = createRefusedRef.current;
        void emitUploadTelemetry("upload_create_refused", {
          projectId,
          trackType: refused.track,
          status: refused.status,
          recording: refused.live,
        });
        // Before the first frame the start fails with the usual error. Once
        // recording, nothing is shown: the take stays on disk and is held
        // for Recover at Stop.
        if (refused.live) createsAbandonedRef.current = true;
        return false;
      }
      if (isFinishing.current || catchUpStoppedRef.current) {
        createsAbandonedRef.current = true;
      }
      if (createsAbandonedRef.current) return false;

      await setPipelineState("uploaders-ready", {
        projectId,
        sceneId,
      });
      logDebugEvent("uploaders-init-complete", { projectId, sceneId });
      return true;
    } catch (err) {
      console.error("❌ Failed to initialize uploaders:", err);
      // Capture the original exception before the caller replaces it with the
      // generic "Failed to initialize uploaders" error.
      void captureStartupFailure(err, "uploader-init");
      void emitUploadTelemetry("upload_error", {
        reason: "uploaders-init-failed",
        message: err?.message || String(err),
        uploaderType: "cloud_recorder",
      });
      sendRecordingError("Failed to initialize uploaders: " + err.message);
      await setPipelineState("uploaders-error", {
        status: "error",
        details: err?.message || String(err),
      });
      logDebugEvent("uploaders-init-failed", { error: err?.message || err });
      return false;
    }
  };

  // The codec to drop to when an encoder passes isTypeSupported() but
  // fails at runtime (EncodingError). Returns null when there's nothing
  // safer left to try (already on VP8/webm), in which case we surface the
  // error instead of looping.
  const pickEncodingFallback = (currentMime, trackKind) => {
    const m = String(currentMime || "").toLowerCase();
    if (trackKind === "audio" || m.startsWith("audio/")) {
      // No safer audio container to fall to: webm and mp4 are both floors,
      // and swapping either mislabels the bytes already uploaded.
      return null;
    }
    // Don't fall from MP4 to WebM: the container was already sent as the TUS
    // filetype and drives the editor's <video> type, so WebM bytes here play as
    // a mislabelled MP4. Surface the error instead, like the VP8 floor below.
    if (m.includes("mp4") || m.includes("avc1")) return null;
    if (m.includes("vp8") || m === "video/webm") return null;
    return "video/webm;codecs=vp8,opus";
  };

  const createMediaRecorder = (stream, options, onDataAvailable, trackKind) => {
    try {
      // Pro hardcodes one mimeType per track. On Linux with some GPU
      // drivers + WebCodecs sticky-disabled, construct throws with no
      // user fallback, so probe Free's MIME_TYPES list first.
      let effectiveOptions = options;
      const requested = options?.mimeType;
      if (
        requested &&
        typeof MediaRecorder.isTypeSupported === "function" &&
        !MediaRecorder.isTypeSupported(requested)
      ) {
        // Audio-only streams get audio candidates only: video/webm can't mux a
        // stream with no video track.
        const candidates =
          trackKind === "audio" || requested.startsWith("audio/")
            ? ["audio/webm;codecs=opus", "audio/webm"]
            : [
                "video/webm;codecs=vp9,opus",
                "video/webm;codecs=vp8,opus",
                "video/webm;codecs=h264,opus",
                "video/webm;codecs=avc1,opus",
                "video/webm",
              ];
        const fallback = candidates.find((m) =>
          MediaRecorder.isTypeSupported(m)
        );
        if (fallback) {
          console.warn(
            "[CloudRecorder] requested mimeType unsupported, falling back",
            { requested, fallback }
          );
          effectiveOptions = { ...options, mimeType: fallback };
        }
        // No fallback either: fall through and let construct throw so
        // the outer catch surfaces the real error.
      }
      const recorder = new MediaRecorder(stream, effectiveOptions);
      // Track in-flight write() promises so stopAllRecorders can
      // drain them before finalize(); a late ondataavailable would
      // otherwise race finalize and silently truncate the upload.
      recorder._pendingWrites = new Set();

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          // Marks the recorder as having produced bytes. The EncodingError
          // auto-retry below only fires when NO data was captured yet, so a
          // mid-session encoder failure isn't silently restarted (which
          // would drop already-recorded media).
          recorder._gotData = true;
          try {
            const maybePromise = onDataAvailable(event.data);
            if (maybePromise && typeof maybePromise.then === "function") {
              recorder._pendingWrites.add(maybePromise);
              const settle = () => recorder._pendingWrites.delete(maybePromise);
              maybePromise.then(settle, (err) => {
                settle();
                console.warn("onDataAvailable failed:", err);
              });
            }
          } catch (err) {
            console.warn("onDataAvailable failed:", err);
          }
        }
      };

      recorder.onerror = (event) => {
        const errName = event?.error?.name || "";
        const errMsg = String(event?.error?.message || "").toLowerCase();
        // InvalidStateError / "not in recording state" / "already
        // inactive" are harmless stop()-after-teardown races. Mirrors
        // the Free/Region filter; real errors still hit sendRecordingError.
        const isTransient =
          errName === "InvalidStateError" ||
          errMsg.includes("not in recording state") ||
          errMsg.includes("already inactive");
        if (isTransient) {
          console.warn("[CloudRecorder] transient MR error ignored", {
            name: errName,
            message: event?.error?.message,
          });
          return;
        }

        // Encoder passed isTypeSupported() but failed on real frames (older
        // Android H.264, high-res getDisplayMedia init). With no bytes yet,
        // rebuild on VP8; once data has flowed, stop gracefully and keep it.
        const isEncodingError =
          errName === "EncodingError" ||
          errMsg.includes("video encoding failed") ||
          errMsg.includes("encoder initialization failed") ||
          errMsg.includes("not supported by the encoder");
        const refForTrack =
          trackKind === "audio"
            ? audioRecorder
            : trackKind === "camera"
            ? cameraRecorder
            : trackKind === "screen"
            ? screenRecorder
            : null;
        if (
          isEncodingError &&
          !recorder._fellBack &&
          !recorder._gotData &&
          refForTrack
        ) {
          const fallbackMime = pickEncodingFallback(
            effectiveOptions?.mimeType,
            trackKind
          );
          if (fallbackMime && MediaRecorder.isTypeSupported(fallbackMime)) {
            recorder._fellBack = true;
            logDebugEvent("encoding-error-fallback", {
              trackKind,
              from: effectiveOptions?.mimeType || null,
              to: fallbackMime,
              message: event?.error?.message || null,
            });
            // Tear down the dead recorder without letting its stop fire the
            // normal onstop/finalize path.
            try {
              recorder.ondataavailable = null;
              recorder.onstop = null;
              if (recorder.state !== "inactive") recorder.stop();
            } catch {}
            try {
              const replacement = createMediaRecorder(
                stream,
                { ...effectiveOptions, mimeType: fallbackMime },
                onDataAvailable,
                trackKind
              );
              // One downgrade only; if VP8 also fails it surfaces normally.
              replacement._fellBack = true;
              // Only adopt if the ref still points at the dead recorder; a
              // concurrent teardown may have already moved on.
              if (refForTrack.current === recorder) {
                refForTrack.current = replacement;
                replacement.start(2000); // matches the 2000ms timeslice at the start sites
                return;
              }
            } catch (retryErr) {
              console.error(
                "[CloudRecorder] EncodingError VP8 retry failed:",
                retryErr
              );
              // fall through to surface the original error
            }
          }
        }

        console.error("MediaRecorder error:", event.error);
        sendRecordingError("Recording error: " + event.error?.message);
      };

      return recorder;
    } catch (err) {
      console.error("Failed to create MediaRecorder:", err);
      throw err;
    }
  };

  const startRecording = async () => {
    takeStartTimeRef.current = null;
    startRefusedNoCapture = false;
    micDropRef.current = null;
    micDropHistory.current = null;
    micBackProbes.current = [];
    micReconnectGen.current += 1;
    micReconnectBudget.current = { recent: [] };
    liveMicTrackRef.current = null;
    clearMicReconnectFlag();
    takeSeqRef.current += 1;
    // The BG start-fail re-check tears the recorder down after 2.5s unless a
    // stage lands. The free recorders mark, this one never did.
    markCloudStartProgress("preflight-enter");
    setInitProject(false);
    await clearLocalScreenPlaybackOffer("start-recording");
    startTabKeepAlive();

    // Release the prewarm reader so the recorder can claim the track.
    await stopPrewarm(prewarmRef.current);
    prewarmRef.current = null;

    const storageReady = await ensureChunkStoreReady();
    if (!storageReady) return;
    await ensureAudioChunkStoreReady();
    await ensureCameraChunkStoreReady();
    markCloudStartProgress("stores-ready");
    // This take writes slot A ("chunks"). A start that steered the local
    // pointer off a held A (and whose earlier take has since finished, in the
    // wait or before it) points it back, for playback and background clears.
    if (storageBackends.screen === "idb") {
      const { activeChunkSlot } = await chrome.storage.local
        .get(["activeChunkSlot"])
        .catch(() => ({}));
      if (activeChunkSlot === "chunks_b") await setActiveSlot("chunks");
    }
    // Normally refused before the stream was even picked; this catches a take
    // that became held since, before this one registers its session.
    const lateOwner = await idbHoldsAnotherTake();
    if (lateOwner) {
      refuseHeldIdbStart(await classifyOwner(lateOwner));
      return;
    }

    if (!uploadersPrepared.current) {
      sendRecordingError(
        "Uploaders not initialized. Please restart recording."
      );
      return;
    }

    startPastGateRef.current = true;

    if (!screenStream.current && !cameraStream.current) {
      sendRecordingError("No streams to record");
      logStartFlow("recording_error", { reason: "no-streams" });
      return;
    }

    // The mic can end between the stream and Start (countdown). Retry it after the
    // held-take, uploader and stream checks, else stop as an ended mic always did.
    if ((await ensureLiveMic({ atStart: true })).action === "lost") {
      micDropRef.current = { elapsedMs: 0, reason: "audio-track-ended" };
      stopRecording(true, "audio-track-ended");
      return;
    }

    // Pre-flight OPFS quota; otherwise we start and checkMaxMemory
    // stops us within ~1s of the first chunk.
    try {
      // Bounded so a hung estimate can't wedge the start.
      let estimateTimer = null;
      const { quota = 0, usage = 0 } = await Promise.race([
        navigator.storage.estimate(),
        new Promise((_, reject) => {
          estimateTimer = setTimeout(
            () => reject(new Error("storage-estimate-timeout")),
            5000,
          );
        }),
      ]).finally(() => clearTimeout(estimateTimer));
      const headroom = Math.max(0, quota - usage);
      const minQuota = 25 * 1024 * 1024;
      if (quota > 0 && quota < minQuota) {
        void emitUploadTelemetry("upload_storage_pressure", {
          severity: "preflight-quota-too-low",
          quota,
          usage,
          headroom,
        });
        sendRecordingError(chrome.i18n.getMessage("storageFullRecordingError"));
        logStartFlow("recording_error", {
          reason: "preflight-low-quota",
          quota,
          headroom,
        });
        return;
      }
      if (headroom > 0 && headroom < STORAGE_CRITICAL_HEADROOM_BYTES) {
        void emitUploadTelemetry("upload_storage_pressure", {
          severity: "preflight-critical-headroom",
          quota,
          usage,
          headroom,
        });
        sendRecordingError(
          chrome.i18n.getMessage("storageLowRecordingWarning")
        );
        logStartFlow("recording_error", {
          reason: "preflight-critical-headroom",
          headroom,
        });
        return;
      }
    } catch (err) {
      // Best-effort: if the API throws, fall through and let the
      // during-recording checkMaxMemory pick it up. Don't block recording
      // on a failed estimate.
      console.warn("[CloudRecorder] preflight storage estimate failed:", err);
    }

    const { projectId } = await chrome.storage.local.get(["projectId"]);

    if (!projectId) {
      // Diagnostic for how we reached startRecording without a project.
      // Most common path: BG recording-error clears projectId, then a
      // retry hits start-recording-tab without re-creating it.
      let danglingState = null;
      try {
        danglingState = await chrome.storage.local.get([
          "sceneId",
          "sceneIdStatus",
          "multiProjectId",
          "multiMode",
          "multiSceneCount",
          "recordingAttemptId",
        ]);
      } catch {}
      void emitUploadTelemetry("project_state_change", {
        source: "startRecording-missing",
        from: null,
        to: null,
        sceneId: danglingState?.sceneId || null,
        sceneIdStatus: danglingState?.sceneIdStatus || null,
        multiProjectId: danglingState?.multiProjectId || null,
        multiMode: Boolean(danglingState?.multiMode),
        multiSceneCount: danglingState?.multiSceneCount || 0,
        recordingAttemptId: danglingState?.recordingAttemptId || null,
        uploadersInitialized: Boolean(uploadersInitialized.current),
        uploadersPrepared: Boolean(uploadersPrepared.current),
        hasScreenUploader: Boolean(screenUploader.current),
        hasCameraUploader: Boolean(cameraUploader.current),
      });
      // Clear dangling scene state so a retry doesn't inherit broken sceneId/status
      // tied to a project that no longer exists. (BG recordingHelpers does the same
      // on its side; this is the cloudrecorder-side backup clear.)
      try {
        await chrome.storage.local.remove([
          "sceneId",
          "sceneIdStatus",
          "pendingSceneIndex",
        ]);
      } catch {}
      sendRecordingError(
        "No project ID found. Please close this tab and start a new recording."
      );
      return;
    }

    await setPipelineState("recording-starting", { projectId });
    logDebugEvent("recording-starting", { projectId });

    if (isTab.current && recordingTabId.current) {
      const tabAlive = await chrome.tabs
        .get(recordingTabId.current)
        .then(() => true)
        .catch(() => false);
      if (!tabAlive) {
        sendRecordingError(
          "The tab you selected for recording was closed. Please start again."
        );
        return;
      }
    }

    if (!recorderSession.current) {
      markCloudStartProgress("session-register");
      const registered = await startRecorderSession({
        projectId,
        sessionId: ensureRecordingSessionId(),
      });
      if (!registered) return;
    }
    markCloudStartProgress("session-ready");

    await Promise.allSettled([
      screenUploader.current?.uploadUrl &&
        screenUploader.current.setSessionId?.(
          recorderSession.current?.id || null
        ),
      cameraUploader.current?.uploadUrl &&
        cameraUploader.current.setSessionId?.(
          recorderSession.current?.id || null
        ),
      audioUploader.current?.uploadUrl &&
        audioUploader.current.setSessionId?.(
          recorderSession.current?.id || null
        ),
    ]);

    if (!screenUploader.current && !cameraUploader.current) {
      sendRecordingError("Uploaders not ready. Please restart recording.");
      logStartFlow("recording_error", { reason: "uploaders-not-ready" });
      return;
    }

    try {
      markCloudStartProgress("stores-clear");
      // Last chance for an unpaid mic from a previous take: on IDB its chunks
      // live in the one shared store the next line wipes. Budgeted, this holds
      // recording start open.
      await Promise.race([
        runMicRecoveryScan({
          ignoreLiveRecording: true,
          backend: "idb",
        }).catch(() => {}),
        new Promise((r) => setTimeout(r, START_MIC_RECOVERY_BUDGET_MS)),
      ]);
      // The scan skips a marker whose inline upload is still running, and a failed
      // upload then needs these chunks, so an unpaid IDB mic keeps its store and this
      // start waits. Past the age bound it is held for Recover; never wiped.
      if (storageBackends.audio === "idb") {
        const micDebt = await classifyIdbMicDebt();
        if (micDebt !== "none") {
          refuseHeldIdbStart(micDebt === "progressing" ? "progressing" : "held");
          return;
        }
      }
      await chunksStore.clear();
      await clearAudioChunkStore("start-recording");
      await clearCameraChunkStore("start-recording");
      markCloudStartProgress("stores-cleared");
    } catch (err) {
      fatalErrorRef.current = true;
      sendRecordingError(
        "Unable to initialize local buffer (IndexedDB issue)."
      );
      return;
    }
    lastTimecode.current = 0;
    hasChunks.current = false;
    index.current = 0;
    pendingDurableRef.current = { screen: [], camera: [], audio: [] };
    durableBackoffUntilRef.current = {};
    pendingDurableGapRef.current = {};
    micAttachedRef.current = false;
    screenChunkByteRangesRef.current = [];
    cameraChunkByteRangesRef.current = [];
    audioChunkByteRangesRef.current = [];
    takeBytesRef.current = { screen: 0, camera: 0, audio: 0 };
    uploadBehindRef.current = { screen: false, camera: false, audio: false };
    catchUpRef.current = {};
    catchUpStoppedRef.current = false;
    chunksPurgedDuringRecordingRef.current = false;
    screenChunksPurgedCountRef.current = 0;
    cameraChunksPurgedCountRef.current = 0;
    chunksPurgedBytesRef.current = 0;
    localWriteStatsRef.current = {
      count: 0,
      totalMs: 0,
      maxMs: 0,
      slowCount: 0,
    };
    screenRetainedPrefixRef.current = emptyRetainedPrefix();
    purgeModeRef.current = "none";
    lowDiskReleaseLoggedRef.current = false;
    purgeInFlightRef.current = { screen: false, camera: false };
    firstChunkLoggedRef.current = false;
    resetUnloadGuard();
    recoveryExportedRef.current = false;
    storagePressureRef.current.stopSent = false;
    storagePressureRef.current.warned = false;
    networkStateRef.current = {
      online: navigator.onLine,
      offlineSince: navigator.onLine ? null : Date.now(),
    };
    audioCaptureDegradedRef.current = false;
    resetSessionTrackState();

    screenChunks.current = [];
    cameraChunks.current = [];
    audioChunks.current = [];

    navigator.storage.persist();

    const screenTrack = screenStream.current?.getVideoTracks?.()[0] ?? null;
    const cameraTrack = cameraStream.current?.getVideoTracks?.()[0] ?? null;

    if (screenStream.current && !screenTrack) {
      sendRecordingError("No screen video track available.");
      logStartFlow("recording_error", { reason: "no-screen-track" });
      return;
    }

    if (recordingType.current === "camera" && !cameraTrack) {
      sendRecordingError("No camera video track available.");
      logStartFlow("recording_error", { reason: "no-camera-track" });
      return;
    }

    // Runs once a track captures, not per track: declaring the session live is
    // what gives the content UI its toolbar and Stop button.
    let setupTrack = null;
    // Shared take start on performance.now() (see startLeadIn.js); a video track
    // starting later pads its file to it. The separate mic file is a MediaRecorder
    // and cannot be padded, so when present the epoch is taken right before it
    // starts, otherwise before the screen.
    let startEpochMs = null;
    let liveDeclared = false;
    let liveDeclaring = false;
    const declareRecordingLive = async () => {
      // The first-chunk backstop can land mid-declare. Re-entering would
      // install a second timer interval over the first.
      if (liveDeclared || liveDeclaring) return;
      liveDeclaring = true;
      try {
        let warned = false;
        const MAX_DURATION =
          recordingLimitSeconds();
        const WARNING_THRESHOLD =
          parseFloat(process.env.RECORDING_WARNING_THRESHOLD) || 60;

        if (screenTimer.current.notificationInterval)
          clearInterval(screenTimer.current.notificationInterval);

        // Seed before the interval runs. Remaining track setup can outlast a
        // tick, and a back-to-back session would otherwise read the old timer.
        const declaredAt = Date.now();
        liveDeclaredAtRef.current = declaredAt;
        if (screenStream.current) {
          screenTimer.current.start = declaredAt;
          screenTimer.current.paused = false;
          screenTimer.current.total = 0;
        }
        if (cameraStream.current) {
          cameraTimer.current.start = declaredAt;
          cameraTimer.current.paused = false;
          cameraTimer.current.total = 0;
        }

        const timerInterval = setInterval(() => {
          if (!screenStream.current && !cameraStream.current) {
            clearInterval(timerInterval);
            cleanupTimers();
            console.warn("Recording stopped, clearing timer");
            return;
          }

          const elapsed = getActiveVideoTime() / 1000;
          const remaining = MAX_DURATION - elapsed;

          if (!warned && remaining <= WARNING_THRESHOLD) {
            warned = true;
            chrome.runtime.sendMessage({
              type: "time-warning",
            });
          }

          if (remaining <= 0) {
            clearInterval(timerInterval);
            chrome.runtime.sendMessage({
              type: "time-stopped",
            });
            sendStopRecording("max-duration");
          }
        }, 1000);

        screenTimer.current.notificationInterval = timerInterval;
        screenTimer.current.warned = warned;

        const recordingStartTime = Date.now();
        takeStartTimeRef.current = recordingStartTime;
        await setRecordingTimingState({
          recording: true,
          paused: false,
          recordingStartTime,
          pausedAt: null,
          totalPausedMs: 0,
        });
        liveDeclared = true;
        noticeAttempt.release();
        // Uploaded with the diagnostic report: where the start spent its time.
        // Built here so the encoder probe marks are already in the log.
        try {
          const liveAt = Date.now();
          chrome.storage.local
            .get(["countdownFinishedAt", "startFlowTrace"])
            .then((st) => {
              const startStages = startStageLog.current.build({
                countdownEndAt: st?.countdownFinishedAt,
                startedAt: liveAt,
              });
              writeStartStages(st?.startFlowTrace?.attemptId, startStages);
            })
            .catch(() => {});
        } catch {}
        pausedStateRef.current = false;
        persistSessionState({ status: "recording" });
        startSessionHeartbeat();
        setStarted(true);
        await startPolicyForTake();
        await setPipelineState("recording", {
          projectId,
          sceneId:
            screenUploader.current?.getMeta()?.sceneId ||
            cameraUploader.current?.getMeta()?.sceneId ||
            null,
        });
        logDebugEvent("recording-started", {
          projectId,
          sceneId:
            screenUploader.current?.getMeta()?.sceneId ||
            cameraUploader.current?.getMeta()?.sceneId ||
            null,
        });
      } finally {
        // Left false on a throw so the first-chunk backstop can retry.
        liveDeclaring = false;
      }
    };

    try {
      logStartFlow("recording_start", {
        recordingType: recordingType.current,
        hasScreen: Boolean(screenStream.current),
        hasCamera: Boolean(cameraStream.current),
        hasMic: Boolean(micStream.current),
      });
      // Pause suspends the graph and restart clears pausedStateRef without
      // resuming, so the next take muxed silence for its whole length.
      const ctxStateAtStart = aCtx.current?.state ?? null;
      busWarmupRef.current.ctxStateAtStart = ctxStateAtStart;
      busWarmupRef.current.ctxResumedAtStart = false;
      busWarmupRef.current.ran = false;
      busWarmupRef.current.rms = null;
      busWarmupRef.current.silentFault = false;
      if (
        aCtx.current &&
        needsContextResume({
          state: ctxStateAtStart,
          paused: pausedStateRef.current,
        })
      ) {
        try {
          await aCtx.current.resume();
          busWarmupRef.current.ctxResumedAtStart = true;
        } catch {}
        // Resuming is not enough after pause and restart: the old source
        // nodes can stay at zero on live tracks for the whole take.
        const { micFile, ...rebuilt } = rebuildBusSources({
          ctx: aCtx.current,
          sources: {
            ...busSourceNodes.current,
            micFile: micFileBus.current?.source,
          },
          gains: {
            mic: audioInputGain.current,
            system: audioOutputGain.current,
            micFile: micFileBus.current?.gain,
          },
        });
        busSourceNodes.current = rebuilt;
        if (micFileBus.current && micFile) micFileBus.current.source = micFile;
        diagForward("audio-bus-context-resumed", {
          stateBefore: ctxStateAtStart,
          stateAfter: aCtx.current?.state ?? null,
        });
      }
      if (screenStream.current) {
        setupTrack = "screen";
        // What is wired into the bus, not what was asked for. Intent said
        // "system audio on" with nothing connected, muxing full length silence.
        const screenHasAudio = shouldMuxBusAudio(busSources.current);
        const stream = screenHasAudio
          ? attachMicToStream(screenStream.current, micStream.current)
          : // Strip incidental audio tracks (e.g. residual tab-capture
            // audio). Any audio track in the input causes the muxer to
            // emit a silent AAC stream into /original.
            new MediaStream(screenStream.current.getVideoTracks());

        const screenEncodeCap = encodeCapRef.current || CAP_1080P;
        const screenOptions = {
          mimeType: "video/webm;codecs=vp9,opus",
          videoBitsPerSecond: capBitrateForPlan(
            cloudBitrateForCap(screenEncodeCap, screenFpsRef.current),
            policyTake.current.plan()
          ),
          audioBitsPerSecond: 128000,
        };

        const screenSettings = screenTrack?.getSettings?.() || {};
        markCloudStartProgress("encoder-probe");
        const screenSelection = await chooseTrackEncoder({
          track: "screen",
          stream,
          mimeType: screenOptions.mimeType,
          videoBitsPerSecond: screenOptions.videoBitsPerSecond,
          audioBitsPerSecond: screenOptions.audioBitsPerSecond,
          audioChannels: audioBusChannels.current,
          enableAudio: screenHasAudio,
          maxWidth: screenEncodeCap.width,
          maxHeight: screenEncodeCap.height,
          fps: screenFpsRef.current,
          createMediaRecorder,
          onRecorderError: reportRecorderFailure,
          onRecorderRecovered: reportRecorderRecovered,
          onDataAvailable: async (blob) => {
            checkMaxMemory();

            if (!blob || blob.size === 0) {
              console.error("❌ MediaRecorder produced empty chunk!");
              consecutiveScreenFailures.current++;
              if (consecutiveScreenFailures.current > 3) {
                sendRecordingError(
                  "Recording failed - no video data being captured. Please try again."
                );
                sendStopRecording("empty-screen-chunk");
              }
              return;
            }

            screenChunks.current.push(blob);
            const screenDropped = trimChunkBuffer(
              screenChunks,
              SCREEN_CHUNK_MEMORY_WINDOW
            );
            noteTrackChunk("screen", blob, {
              inMemoryChunkCount: screenChunks.current.length,
              droppedInMemoryChunks:
                (sessionTrackState.current.screen?.droppedInMemoryChunks || 0) +
                screenDropped,
            });

            const timestamp = Date.now();

            // No-ops after the codec matches; called outside the hasChunks
            // gate so it still runs if hasChunks was set elsewhere.
            syncActualVideoCodec("screen", screenRecorder.current);
            if (!hasChunks.current) {
              hasChunks.current = true;
              // Bytes on disk are proof the session is live. Recovers the UI
              // if the declare above was skipped or its storage write failed.
              declareRecordingLive().catch(() => {});
              lastTimecode.current = timestamp;
              firstChunkTime.current = timestamp;
              chrome.runtime
                .sendMessage({ type: "cancel-first-chunk-watchdog" })
                .catch(() => {});
              if (!firstChunkLoggedRef.current) {
                firstChunkLoggedRef.current = true;
                logStartFlow("first_chunk", { type: "screen" });
                assertCountdownBeforeFirstChunk(timestamp);
                chrome.storage.local
                  .set({ firstChunkAt: Date.now() })
                  .catch(() => {});
              }
            } else {
              lastTimecode.current = advanceTimecode(
                lastTimecode.current,
                timestamp
              );
            }

            chrome.storage.local
              .set({ lastChunkAt: Date.now() })
              .catch(() => {});

            // Claim the slot up front, like camera and audio do. Incrementing
            // at the end let the paused-drop return overwrite the last chunk.
            const chunkIndex = index.current;
            index.current++;

            if (pendingDurableRef.current.screen.length)
              await retryPendingDurable("screen");
            const writeStartedAt = performance.now();
            let localWriteOk = true;
            let pendingEntry = null;
            const screenValue = {
              index: chunkIndex,
              chunk: blob,
              timestamp,
              ...chunkSessionTag(),
            };
            try {
              if (durableBackingOff("screen")) {
                throw new Error("local-chunk-write-backoff");
              }
              beginDurableWrite("screen");
              await writeChunkDurably(
                chunksStore,
                `chunk_${chunkIndex}`,
                screenValue
              );
              noteDurableWriteOk("screen");
            } catch (err) {
              localWriteOk = false;
              noteDurableWriteFailed("screen", err);
              pendingEntry = notePendingDurable("screen", chunkIndex, screenValue);
              // A skipped write during the backoff is not another failure.
              if (err?.message !== "local-chunk-write-backoff") {
                console.warn("Failed to persist screen chunk locally:", err);
                void emitUploadTelemetry("upload_local_backup_degraded", {
                  backupType: "screen",
                  reason: "screen-idb-write-failed",
                  error: err?.message || String(err),
                });
              }
            }
            const writeMs = performance.now() - writeStartedAt;
            const writeStats = localWriteStatsRef.current;
            writeStats.count += 1;
            writeStats.totalMs += writeMs;
            if (writeMs > writeStats.maxMs) writeStats.maxMs = writeMs;
            if (writeMs >= 1000) writeStats.slowCount += 1;

            if (localWriteOk) {
              patchTrackState("screen", {
                durableChunkCount: chunkIndex + 1,
                lastPersistedChunkIndex: chunkIndex,
                lastPersistedAt: timestamp,
              });

              requestSessionPersist({ lastChunkIndex: chunkIndex });
            }

            if (screenUploader.current) {
              const uploader = screenUploader.current;
              // No pre-write backpressure gate here: parking before write()
              // lets the next chunk overtake this one into the byte stream.
              const { endByte, write } = placeChunk(
                "screen",
                uploader,
                blob,
                chunkIndex
              );
              if (pendingEntry) pendingEntry.endByte = endByte;
              // Before the write: with 10 MB queued, write() waits for a full drain,
              // which never comes while the encoder outruns the uplink, so a purge
              // behind it let uploaded bytes fill a small disk until the take stopped.
              screenRetainedPrefixRef.current = extendRetainedPrefix(
                screenRetainedPrefixRef.current,
                {
                  index: chunkIndex,
                  endByte,
                  budgetBytes: currentPrefixBudget(),
                }
              );
              void purgeConfirmedChunks(
                chunksStore,
                screenChunkByteRangesRef,
                uploader,
                "chunk_",
                "screen"
              );
              try {
                if (write) {
                  await write;
                  consecutiveScreenFailures.current = 0;
                }
              } catch (uploadErr) {
                console.error("Failed to upload chunk to Bunny:", uploadErr);
                noteChunkWriteFailed("screen", uploader, endByte);
                consecutiveScreenFailures.current++;
                if (consecutiveScreenFailures.current > 3) {
                  stallNotified.current = true;
                  // A warning, not an error: the background tears the
                  // recorder down on recording-error, and the chunks on disk
                  // are what the Stop-time gap resend uploads from.
                  chrome.runtime
                    .sendMessage({
                      type: "recording-error",
                      error: "stream-warning",
                      why: "Screen upload failed repeatedly. Continuing locally; upload will retry on finalize.",
                    })
                    .catch(() => {});
                  screenUploader.current?.pause?.();
                }
              }
            }
          },
          probeOptions: {
            screenWidth: Number(screenSettings.width) || 1920,
            screenHeight: Number(screenSettings.height) || 1080,
            framerate: Number(screenSettings.frameRate) || 30,
          },
        });
        markCloudStartProgress("encoder-probe-done");
        screenRecorder.current = screenSelection.recorder;
        // Only WebCodecsTrackRecorder disposes the prewarm. On the
        // MediaRecorder fallback nothing would, leaving a configured hardware
        // encoder held for the whole recording (the prewarm no longer
        // self-closes after 6 frames). WebM is the same story: the warm
        // encoder is H.264, so that path declines to adopt it.
        if (
          screenSelection.kind !== "webcodecs" ||
          screenSelection.containerKind === "webm"
        ) {
          closeActiveEncoderPrewarm().catch(() => {});
        }
        encoderKinds.screen = screenSelection.kind;
        encoderReasons.screen =
          screenSelection.reason || encoderReasons.screen || null;
        trackContainers.screen = screenSelection.container;
        trackCodecs.screen = screenSelection.codec;
        syncSelectedContainer(
          "screen",
          screenUploader,
          screenSelection.container
        );
        encoderHwSlots = screenSelection.hwSlots || encoderHwSlots;
        logDebugEvent("encoder-selected", {
          track: "screen",
          kind: screenSelection.kind,
          reason: screenSelection.reason,
          container: screenSelection.container,
          codec: screenSelection.codec,
          hwSlots: screenSelection.hwSlots,
          // Audio that arrived but never reached the bus encodes video-only,
          // and the file alone cannot say which step dropped it.
          enableAudio: screenHasAudio,
          inputAudioTracks: stream.getAudioTracks().length,
        });
        try {
          const m = micAcquireRef.current;
          if (m) {
            logForensicEvent("mic-state", {
              trackType: "audio",
              reason: [
                m.requested ? "requested" : "not-requested",
                m.acquired ? "acquired" : "no-track",
                m.readyState || "-",
                `muted=${m.muted}`,
                `enabled=${m.enabled}`,
                `bus=${Boolean(busSources.current.mic)}`,
              ].join("|"),
              errMsg: m.err,
            });
          }
        } catch {}
        diagForward("screen-encoder-audio", {
          enableAudio: screenHasAudio,
          busHasSystem: Boolean(busSources.current.system),
          busHasMic: Boolean(busSources.current.mic),
          streamAudioTracks: stream.getAudioTracks().length,
          screenStreamAudioTracks:
            screenStream.current?.getAudioTracks?.().length || 0,
        });

        const micFileFollows = Boolean(
          rawMicStream.current?.getAudioTracks?.().length
        );
        if (!micFileFollows && cameraStream.current) {
          startEpochMs = performance.now();
        }
        screenRecorder.current.start(2000, { startEpochMs });
        // Fire and forget: the samples take 1.5s and start latency is budgeted.
        void measureBusWarmup();

        // First-chunk watchdog (8s, chrome.alarms-backed).
        chrome.runtime
          .sendMessage({ type: "start-first-chunk-watchdog" })
          .catch(() => {});

        if (screenTrack) {
          bindScreenTrack(screenTrack);
        }

        // Declaring here means a mic or camera failure below can't strand a
        // live recording with no way to stop it.
        await declareRecordingLive();
      }

      // Audio recorder for transcription, and for the scene's voice when the
      // take is separated.
      // A separated mic records through its own bus only when the graph is
      // running and the bus carries the live mic right now; anything else
      // keeps the raw track recorder this take always had.
      micBusLive.current = false;
      let micBusDiag = null;
      if (separatedAudio.current && micFileBus.current) {
        const liveTrack = rawMicStream.current?.getAudioTracks?.()[0] || null;
        const rms = readTapRms(micFileBus.current.tap);
        const verdict = micBusVerdict({
          bus: micFileBus.current,
          liveTrack,
          ctxState: aCtx.current?.state ?? null,
          rms,
        });
        micBusLive.current = verdict.use;
        micBusDiag = {
          ...micBusNote.current,
          live: verdict.use,
          fallback: verdict.reason,
          rms: typeof rms === "number" ? Number(rms.toPrecision(3)) : null,
        };
      } else if (separatedAudio.current) {
        micBusDiag = micBusNote.current;
      }
      diagForward("separated-mic-track", {
        separated: separatedAudio.current,
        micTracks: rawMicStream.current?.getAudioTracks?.().length || 0,
        label:
          String(
            rawMicStream.current?.getAudioTracks?.()[0]?.label || ""
          ).slice(0, 60) || null,
        micBus: micBusDiag,
      });
      if (rawMicStream.current?.getAudioTracks?.().length) {
        setupTrack = "audio";
        const audioOptions = {
          mimeType: "audio/webm",
          // A separated mic is the recording, not just a transcription source.
          // 96k is transparent for voice and a quarter less to send after stop.
          audioBitsPerSecond: separatedAudio.current ? 96000 : 128000,
        };

        markCloudStartProgress("audio-encoder-probe");
        const audioSelection = await chooseTrackEncoder({
          track: "audio",
          stream: micBusLive.current
            ? micFileBus.current.stream
            : rawMicStream.current,
          separated: separatedAudio.current,
          mimeType: audioOptions.mimeType,
          audioBitsPerSecond: audioOptions.audioBitsPerSecond,
          enableAudio: true,
          createMediaRecorder,
          onDataAvailable: async (blob) => {
            const timestamp = Date.now();
            // Small in-memory window for UI/quick fallback only.
            audioChunks.current.push(blob);
            liveTapRef.current?.push(blob);
            const droppedAudio = trimChunkBuffer(
              audioChunks,
              AUDIO_CHUNK_MEMORY_WINDOW
            );
            noteTrackChunk("audio", blob, {
              inMemoryChunkCount: audioChunks.current.length,
              droppedInMemoryChunks:
                (sessionTrackState.current.audio?.droppedInMemoryChunks || 0) +
                droppedAudio,
            });
            let audioPersistedIndex = null;
            let audioPending = null;
            if (audioChunkStoreReadyRef.current) {
              const audioChunkIndex = audioChunkIndexRef.current;
              audioChunkIndexRef.current += 1;
              audioPersistedIndex = audioChunkIndex;
              if (pendingDurableRef.current.audio.length)
                await retryPendingDurable("audio");
              const audioValue = {
                index: audioChunkIndex,
                chunk: blob,
                timestamp,
                ...chunkSessionTag(),
              };
              try {
                await audioChunksStore.setItem(
                  `audio_chunk_${audioChunkIndex}`,
                  audioValue
                );
                patchTrackState("audio", {
                  durableChunkCount: audioChunkIndex + 1,
                  lastPersistedChunkIndex: audioChunkIndex,
                  lastPersistedAt: timestamp,
                });
              } catch (err) {
                // Kept for a retry rather than giving up on the store: on a
                // separated take it is the only copy of the voice.
                audioPending = notePendingDurable(
                  "audio",
                  audioChunkIndex,
                  audioValue
                );
                void emitUploadTelemetry("upload_local_backup_degraded", {
                  backupType: "audio",
                  reason: "audio-idb-write-failed",
                  error: err?.message || String(err),
                  // On a separated take this store is the only copy (the screen
                  // track has no mic).
                  separated: separatedAudio.current || undefined,
                });
                if (separatedAudio.current) {
                  void emitUploadTelemetry("upload_error", {
                    reason: "separated-mic-store-failed",
                    uploaderType: "cloud_recorder",
                  });
                  diagForward("separated-mic-store-failed", {
                    error: String(err?.message || err).slice(0, 120),
                  });
                }
              }
            }
            if (
              !audioCaptureDegradedRef.current &&
              (sessionTrackState.current.audio?.bytesRecorded || 0) >
                AUDIO_MAX_BUFFER_BYTES
            ) {
              audioCaptureDegradedRef.current = true;
              // The mic file ends here, so live must not seal a longer take.
              cancelLiveTap();
              void emitUploadTelemetry("upload_local_backup_degraded", {
                backupType: "audio",
                reason: "audio-buffer-limit",
                bytesRecorded:
                  sessionTrackState.current.audio?.bytesRecorded || 0,
              });
              persistSessionState({
                degradedReason: "audio-buffer-limit",
                audioCaptureDegradedAt: Date.now(),
              });
              chrome.runtime.sendMessage({
                type: "show-toast",
                message: chrome.i18n.getMessage("toastAudioCaptureDegraded"),
              });
              // The mic file stops here, so freeze its clock or it claims the
              // whole session's length.
              if (!audioTimer.current.paused && audioTimer.current.start) {
                audioTimer.current.total +=
                  Date.now() - audioTimer.current.start;
                audioTimer.current.paused = true;
              }
              // Nothing reads the mic bus any more; a drop takes the old path.
              micBusLive.current = false;
              try {
                if (audioRecorder.current?.state === "recording") {
                  audioRecorder.current.stop();
                }
              } catch (err) {
                console.warn(
                  "Failed to stop audio recorder after degradation:",
                  err
                );
              }
              return;
            }
            if (audioUploader.current) {
              const uploader = audioUploader.current;
              let placed = null;
              try {
                if (uploader.queuedBytes > 5 * 1024 * 1024) {
                  await uploader.waitForPendingUploads?.().catch(() => {});
                }
                // Byte ranges so a gap can be re-sent from the durable store.
                placed = placeChunk("audio", uploader, blob, audioPersistedIndex);
                if (audioPending) audioPending.endByte = placed.endByte;
                if (placed.write) {
                  await placed.write;
                  consecutiveAudioFailures.current = 0;
                }
              } catch (uploadErr) {
                console.warn(
                  "Failed to upload audio chunk to Bunny:",
                  uploadErr
                );
                if (placed) noteChunkWriteFailed("audio", uploader, placed.endByte);
                consecutiveAudioFailures.current++;
                if (consecutiveAudioFailures.current > 3) {
                  // Audio is supplementary; pause uploader, keep recording.
                  audioUploader.current?.pause?.();
                }
              }
            }
            if (!firstChunkLoggedRef.current) {
              firstChunkLoggedRef.current = true;
              logStartFlow("first_chunk", { type: "audio" });
              assertCountdownBeforeFirstChunk(Date.now());
            }
          },
        });
        markCloudStartProgress("audio-encoder-probe-done");
        audioRecorder.current = audioSelection.recorder;
        cancelLiveTap();
        if (
          (audioUploader.current || separatedAudio.current) &&
          liveIdsRef.current
        ) {
          liveTapRef.current = createLiveTap({
            ...liveIdsRef.current,
            mime: audioSelection.recorder?.mimeType || audioSelection.container,
            recorderSessionId: recorderSession.current?.id,
            baseUrl: process.env.SCREENITY_API_BASE_URL,
            getToken: async () =>
              (await chrome.storage.local.get(["screenityToken"]))
                .screenityToken,
          });
        }
        micRecordedThisTake.current = true;
        encoderKinds.audio = audioSelection.kind;
        trackContainers.audio = audioSelection.container;
        trackCodecs.audio = audioSelection.codec;
        syncSelectedContainer("audio", audioUploader, audioSelection.container);
        logDebugEvent("encoder-selected", {
          track: "audio",
          kind: audioSelection.kind,
          reason: audioSelection.reason,
          container: audioSelection.container,
          codec: audioSelection.codec,
        });

        startEpochMs = performance.now();
        audioRecorder.current.start(2000);
        // Screen started before this epoch existed: it pads to the epoch if its
        // first frame has not landed, and reports its signed lag either way.
        screenRecorder.current?.setStartEpoch?.(startEpochMs);
        // Same tick as start(), so the clock covers exactly what the file does.
        audioTimer.current.start = Date.now();
        audioTimer.current.total = 0;
        audioTimer.current.paused = false;
        audioTimer.current.everStarted = true;
      }
      // Past here a late mic really has missed the separated recorder, which
      // is the case the setMic fallback is for.
      recordersBuilt.current = true;
      reportTakeStart({
        attemptId: takeAttemptIdRef.current,
        captureStream: screenStream.current,
        systemAudio: audioIntent.current?.systemAudio,
        recordedAudioTracks: () =>
          (shouldMuxBusAudio(busSources.current) ? 1 : 0) +
          (micRecordedThisTake.current ? 1 : 0),
        requestedFps: screenFpsRef.current,
      });

      if (cameraStream.current) {
        setupTrack = "camera";
        let streamToRecord = cameraStream.current;

        // Camera-only carries the mic in-stream. Screen+camera routes audio through the
        // audio uploader so the camera track stays video-only, same bus rule as screen.
        if (
          recordingType.current === "camera" &&
          shouldMuxBusAudio(busSources.current) &&
          micStream.current
        ) {
          streamToRecord = attachMicToStream(
            cameraStream.current,
            micStream.current
          );
        } else {
          // Drop incidental audio tracks; otherwise the muxer emits a
          // silent AAC stream into the camera MP4.
          streamToRecord = new MediaStream(
            cameraStream.current.getVideoTracks()
          );
        }

        const cameraSettings = cameraTrack?.getSettings?.() || {};

        const cameraOptions = {
          mimeType:
            recordingType.current === "camera"
              ? "video/webm;codecs=vp9,opus"
              : "video/webm;codecs=vp9",
          // Priced on the encoded size: WebCodecs resizes a 4K webcam to the
          // 1080p cap first. The MediaRecorder fallback takes no bitrate at all.
          videoBitsPerSecond: computeCameraBitrate(
            computeEncodedDimensions({
              width: Number(cameraSettings.width),
              height: Number(cameraSettings.height),
            })
          ),
          audioBitsPerSecond: 128000,
        };
        const cameraHasAudio =
          recordingType.current === "camera" &&
          (streamToRecord?.getAudioTracks?.()?.length ?? 0) > 0;
        // probeConcurrentHw runs here, and its flush race alone is capped at
        // 2.5s, the same window the BG teardown uses.
        markCloudStartProgress("camera-encoder-probe");
        const cameraSelection = await chooseTrackEncoder({
          track: "camera",
          stream: streamToRecord,
          mimeType: cameraOptions.mimeType,
          videoBitsPerSecond: cameraOptions.videoBitsPerSecond,
          audioBitsPerSecond: cameraOptions.audioBitsPerSecond,
          audioChannels: audioBusChannels.current,
          enableAudio: cameraHasAudio,
          createMediaRecorder,
          onRecorderError: reportRecorderFailure,
          onRecorderRecovered: reportRecorderRecovered,
          probeOptions: {
            cameraWidth: Number(cameraSettings.width) || 1280,
            cameraHeight: Number(cameraSettings.height) || 720,
            framerate: Number(cameraSettings.frameRate) || 30,
          },
          onDataAvailable: async (blob) => {
            if (!blob || blob.size === 0) {
              console.warn("⚠️ Camera MediaRecorder produced empty chunk");
              consecutiveCameraFailures.current++;
              return;
            }

            cameraChunks.current.push(blob);
            const cameraDropped = trimChunkBuffer(
              cameraChunks,
              CAMERA_CHUNK_MEMORY_WINDOW
            );
            noteTrackChunk("camera", blob, {
              inMemoryChunkCount: cameraChunks.current.length,
              droppedInMemoryChunks:
                (sessionTrackState.current.camera?.droppedInMemoryChunks || 0) +
                cameraDropped,
            });
            // firstChunkLoggedRef fires once across screen+camera, so this
            // sits outside that gate. No-ops after the codec matches.
            syncActualVideoCodec("camera", cameraRecorder.current);
            if (!firstChunkLoggedRef.current) {
              firstChunkLoggedRef.current = true;
              logStartFlow("first_chunk", { type: "camera" });
              assertCountdownBeforeFirstChunk(Date.now());
            }

            let cameraPersistedIndex = null;
            let cameraPending = null;
            let cameraChunkIndex = null;
            if (cameraChunkStoreReadyRef.current) {
              cameraChunkIndex = cameraChunkIndexRef.current;
              cameraChunkIndexRef.current += 1;
              if (pendingDurableRef.current.camera.length)
                await retryPendingDurable("camera");
              const cameraValue = {
                index: cameraChunkIndex,
                chunk: blob,
                timestamp: Date.now(),
                ...chunkSessionTag(),
              };
              try {
                await cameraChunksStore.setItem(
                  `camera_chunk_${cameraChunkIndex}`,
                  cameraValue
                );
                cameraPersistedIndex = cameraChunkIndex;
                patchTrackState("camera", {
                  durableChunkCount: cameraChunkIndex + 1,
                  lastPersistedChunkIndex: cameraChunkIndex,
                  lastPersistedAt: Date.now(),
                });
              } catch (err) {
                cameraPending = notePendingDurable(
                  "camera",
                  cameraChunkIndex,
                  cameraValue
                );
                console.warn("Failed to persist camera chunk to IDB:", err);
                void emitUploadTelemetry("upload_local_backup_degraded", {
                  backupType: "camera",
                  reason: "camera-idb-write-failed",
                  error: err?.message || String(err),
                });
              }
            }

            if (cameraUploader.current) {
              const uploader = cameraUploader.current;
              const { endByte, write } = placeChunk(
                "camera",
                uploader,
                blob,
                cameraChunkIndex
              );
              if (cameraPending) cameraPending.endByte = endByte;
              // Ahead of the write for the same reason as the screen track.
              if (cameraPersistedIndex !== null) {
                void purgeConfirmedChunks(
                  cameraChunksStore,
                  cameraChunkByteRangesRef,
                  uploader,
                  "camera_chunk_",
                  "camera"
                );
              }
              try {
                if (write) {
                  await write;
                  consecutiveCameraFailures.current = 0;
                }
              } catch (uploadErr) {
                console.error(
                  "Failed to upload camera chunk to Bunny:",
                  uploadErr
                );
                noteChunkWriteFailed("camera", uploader, endByte);
                consecutiveCameraFailures.current++;
                if (consecutiveCameraFailures.current > 3) {
                  console.error(
                    "Camera upload failing repeatedly; pausing camera uploader"
                  );
                  cameraUploader.current?.pause?.();
                }
              }
            }
          },
        });
        markCloudStartProgress("camera-encoder-probe-done");
        cameraRecorder.current = cameraSelection.recorder;
        encoderKinds.camera = cameraSelection.kind;
        trackContainers.camera = cameraSelection.container;
        trackCodecs.camera = cameraSelection.codec;
        syncSelectedContainer(
          "camera",
          cameraUploader,
          cameraSelection.container
        );
        encoderHwSlots = cameraSelection.hwSlots || encoderHwSlots;
        logDebugEvent("encoder-selected", {
          track: "camera",
          kind: cameraSelection.kind,
          reason: cameraSelection.reason,
          container: cameraSelection.container,
          codec: cameraSelection.codec,
          hwSlots: cameraSelection.hwSlots,
        });

        cameraRecorder.current.start(2000, { startEpochMs });
        // Camera-only muxes the mic too, and the screen call site never runs.
        void measureBusWarmup();
        scheduleCameraSilenceCheck();
      }

      // Camera-only never enters the screen branch, so this is where it goes
      // live.
      await declareRecordingLive();
    } catch (err) {
      const errMsg = String(err?.message || err).slice(0, 200);
      if (liveDeclared) {
        // A secondary track failed with capture already live. Tearing the
        // session down here is what orphaned recordings with no Stop button.
        console.error(
          "[Screenity][CloudRecorder] track setup failed after recording went live",
          err
        );
        logStartFlow("track_setup_failed_after_live", {
          track: setupTrack,
          errMsg,
        });
        // Field names are the server's existing allowlist, so nothing new has
        // to be wired to keep the values.
        void emitUploadTelemetry("recording_track_setup_failed_after_live", {
          trackType: setupTrack,
          reason: "track-setup-failed-after-live",
          errMsg,
        });
      } else {
        sendRecordingError("Recording failed: " + err.message);
      }
    }

    const now = Date.now();
    if (screenStream.current) {
      screenTimer.current.start = now;
      screenTimer.current.paused = false;
      screenTimer.current.total = 0;
    }
    if (cameraStream.current) {
      cameraTimer.current.start = now;
      cameraTimer.current.paused = false;
      cameraTimer.current.total = 0;
    }
    // A restart that loses the mic would otherwise report the previous take's
    // measured length.
    if (!audioRecorder.current) {
      audioTimer.current = {
        start: null,
        total: 0,
        paused: false,
        everStarted: false,
      };
    }

    lastUploadProgress.current = {
      screen: screenUploader.current?.offset || 0,
      camera: cameraUploader.current?.offset || 0,
      ts: Date.now(),
      lastPersistAt: Date.now(),
    };
    startChunkWatchdog();
    startUploadHeartbeat();
  };

  function cleanupTimers() {
    const interval = screenTimer.current.notificationInterval;
    if (interval) clearInterval(interval);
    screenTimer.current.notificationInterval = null;
    screenTimer.current.warned = false;
    // Roll unaccumulated elapsed into `total` before nulling `start`.
    // Without this, paused recordings end up with a truncated
    // screenDuration that bypasses the lastChunk-firstChunk fallback.
    const now = Date.now();
    if (!screenTimer.current.paused && screenTimer.current.start) {
      screenTimer.current.total =
        (screenTimer.current.total || 0) + (now - screenTimer.current.start);
    }
    screenTimer.current.start = null;
    screenTimer.current.paused = false;
    if (!cameraTimer.current.paused && cameraTimer.current.start) {
      cameraTimer.current.total =
        (cameraTimer.current.total || 0) + (now - cameraTimer.current.start);
    }
    cameraTimer.current.start = null;
    cameraTimer.current.paused = false;
    if (!audioTimer.current.paused && audioTimer.current.start) {
      audioTimer.current.total =
        (audioTimer.current.total || 0) + (now - audioTimer.current.start);
    }
    audioTimer.current.start = null;
    audioTimer.current.paused = false;
  }

  const stopAllRecorders = async ({ stopStreams = true, saveTake = true } = {}) => {
    const stopRecorder = async (recorderRef, kind) => {
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        const stopStartedAt = Date.now();
        // Restart and Discard throw this take away. A chunk delivered after
        // we move on would land in the next take's upload, so drop it here.
        if (!saveTake) recorderRef.current.ondataavailable = null;
        const stopped = new Promise((resolve) => {
          recorderRef.current.onstop = resolve;
          recorderRef.current.stop();
        });
        const within = (ms) =>
          Promise.race([
            stopped.then(() => true),
            new Promise((resolve) => setTimeout(() => resolve(false), ms)),
          ]);
        try {
          if (!(await within(5000))) {
            if (!saveTake) throw new Error("Stop timeout");
            // A busy machine can deliver the last chunk late; moving on let finalize close
            // the upload without it, silently. Wait for onstop (follows the final
            // dataavailable), bounded below the 20 s previous-recorder hold and flush ack.
            void emitUploadTelemetry("recording_forensic_event", {
              name: "recorder-stop-slow",
              reason: `stop-over-5s:${kind}`,
              errMsg: "waiting for the final chunk",
            });
            if (!(await within(STOP_SAVE_EXTRA_WAIT_MS))) {
              void emitUploadTelemetry("recording_forensic_event", {
                name: "recorder-stop-gave-up",
                reason: `stop-over-15s:${kind}`,
                errMsg: `final chunk may be lost, waited ${Date.now() - stopStartedAt}ms`,
              });
              throw new Error("Stop timeout");
            }
            void emitUploadTelemetry("recording_forensic_event", {
              name: "recorder-stop-late-ok",
              reason: `late-ok:${kind}`,
              errMsg: `waited ${Date.now() - stopStartedAt}ms`,
            });
          }
        } catch (err) {
          console.error("Error stopping recorder:", err);
        }
        // Drain any write() promises started by ondataavailable. Without
        // this, finalize() can race the final chunk and reject it with
        // "Cannot write during finalization", silently truncating.
        const pending = recorderRef.current?._pendingWrites;
        if (pending && pending.size > 0) {
          try {
            await Promise.race([
              Promise.allSettled(Array.from(pending)),
              new Promise((_, reject) =>
                setTimeout(() => reject(new Error("Drain timeout")), 5000)
              ),
            ]);
          } catch (err) {
            console.warn("Pending writes drain timed out:", err);
          }
        }
      }
    };

    // Freeze the mic clock here, not at cleanupTimers: the drain below waits on
    // onstop and pending writes, and none of that time is in the file.
    if (!audioTimer.current.paused && audioTimer.current.start) {
      audioTimer.current.total += Date.now() - audioTimer.current.start;
      audioTimer.current.paused = true;
    }

    await Promise.all([
      stopRecorder(screenRecorder, "screen"),
      stopRecorder(cameraRecorder, "camera"),
      stopRecorder(audioRecorder, "audio"),
    ]);
    // The bus outlives a Restart; the next take decides again at its build.
    micBusLive.current = false;

    if (stopStreams) {
      // Null the refs or Chrome keeps the tab-capture binding.
      [screenStream, cameraStream, micStream, rawMicStream].forEach((ref) => {
        ref.current?.getTracks().forEach((track) => track.stop());
        ref.current = null;
      });
      releaseReconnectedMic();
      teardownMicFileBus(micFileBus.current);
      micFileBus.current = null;
      tabID.current = null;
      stopSourceProbes({ summarize: true });
      // Close the AudioContext: without this the audio thread keeps
      // ticking and back-to-back Pro multi recordings stack contexts.
      if (aCtx.current) {
        try {
          await aCtx.current.close();
        } catch {}
        aCtx.current = null;
      }
      destination.current = null;
      audioInputGain.current = null;
      audioOutputGain.current = null;
      // The tap belongs to the closed context, and nothing is on the bus
      // any more. Both are rebuilt with the next graph.
      busTap.current = null;
      busSources.current = { mic: false, system: false };
      busSourceNodes.current = { mic: null, system: null };
      recordersBuilt.current = false;
      micRecordedThisTake.current = false;
    }
  };

  const createBlobFromChunks = (chunks, mimeType) => {
    if (!chunks || chunks.length === 0) return null;
    return new Blob(chunks, { type: mimeType });
  };

  const MIN_DURATION_SECONDS = 1;

  const calculateDurations = () => {
    const now = Date.now();

    const getDuration = (timer) => {
      const elapsed = !timer.paused && timer.start ? now - timer.start : 0;
      const total = (timer.total || 0) + elapsed;
      const duration = total / 1000;

      if (timer.start && duration < MIN_DURATION_SECONDS) {
        return MIN_DURATION_SECONDS;
      }

      return duration;
    };

    const screen = getDuration(screenTimer.current);
    const camera = getDuration(cameraTimer.current);
    // Bunny can't measure an audio-only track (reports 1), so this number is
    // the only duration the mic media ever gets. Muxed shapes have no mic
    // recorder and keep the video timer.
    const audio = audioTimer.current.everStarted
      ? getDuration(audioTimer.current)
      : Math.max(screen, camera);

    return {
      screen,
      camera,
      audio,
      fallbackMs:
        firstChunkTime.current && lastTimecode.current
          ? Math.max(0, lastTimecode.current - firstChunkTime.current)
          : null,
    };
  };

  // A separated take's mic, once it has landed. The stop flow queues the rest.
  const handleTranscription = async (
    uploadMeta,
    projectId,
    sceneId = uploadMeta.sceneId
  ) =>
    queueTranscription({
      apiBase: API_BASE,
      projectId,
      sceneId,
      inputMediaId: uploadMeta.audio?.mediaId || null,
      targetMediaId: uploadMeta.screen?.mediaId || uploadMeta.camera?.mediaId,
      log: logDebugEvent,
    });

  useEffect(() => {
    const onHide = (event) => {
      // event.persisted means the page may come back via bfcache; don't finalize then.
      const isActualUnload = !event.persisted;

      const hasActiveRecorder =
        screenRecorder.current?.state === "recording" ||
        cameraRecorder.current?.state === "recording" ||
        audioRecorder.current?.state === "recording";

      if (!unloadGuardRef.current.pagehideSeen) {
        unloadGuardRef.current.pagehideSeen = true;
        void emitUploadTelemetry("upload_pagehide", {
          persisted: Boolean(event.persisted),
          hasActiveRecorder,
        });
      }

      if (
        hasActiveRecorder &&
        !sentLast.current &&
        !isFinishing.current &&
        isActualUnload &&
        !unloadGuardRef.current.stopTriggeredFromUnload
      ) {
        unloadGuardRef.current.stopTriggeredFromUnload = true;
        emitAbandonedOnUnloadOnce("pagehide");
        console.warn("⚠️ Recorder page unloading; finalizing");
        navigator.sendBeacon?.(
          `${API_BASE}/log/recorder-unload`,
          JSON.stringify({ reason: "pagehide", ts: Date.now() })
        );
        stopRecording(true, "pagehide-unload");
      }
    };

    if (IS_OFFSCREEN_HOST) return undefined;

    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, []);

  // Prewarm the WebCodecs hw-slot probe on mount so it's resolved by
  // the time inspectTrackPlan runs (saves 300-500ms cold-start).
  useEffect(() => {
    if (IS_OFFSCREEN_HOST) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const { inspectTrackPlan } = await import("./encoder/chooseEncoder");
        if (cancelled) return;
        // Default probe options; the real probe is shape-invariant
        // because chooseEncoder caches the first promise it created
        // regardless of probeOptions.
        await inspectTrackPlan({
          track: "screen",
          probeOptions: {
            screenWidth: 1920,
            screenHeight: 1080,
            cameraWidth: 1280,
            cameraHeight: 720,
            framerate: 30,
          },
        });
      } catch {
        // Best-effort prewarm; the real init still runs the probe.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        logForensicEvent("visibility-hidden");
        persistSessionState({
          visibilityState: "hidden",
          visibilityChangedAt: Date.now(),
        });
      } else if (document.visibilityState === "visible") {
        logForensicEvent("visibility-visible");
        // In-tab heartbeat may have been throttled while hidden; force stall-recovery.
        try {
          const now = Date.now();
          const staleThreshold = 10_000;
          [screenUploader.current, cameraUploader.current].forEach((up) => {
            if (!up) return;
            const idle = now - (up.lastProgressAt || 0);
            if (idle > staleThreshold && up.queuedBytes > 0) {
              up.attemptStallRecovery?.(idle).catch(() => {});
            }
          });
        } catch (err) {
          console.warn(
            "[CloudRecorder] visibility-triggered recovery failed:",
            err
          );
        }
        persistSessionState({
          visibilityState: "visible",
          visibilityChangedAt: Date.now(),
        });
      }
    };

    const onBeforeUnload = () => {
      if (hasChunks.current) {
        if (!unloadGuardRef.current.beforeUnloadSeen) {
          unloadGuardRef.current.beforeUnloadSeen = true;
          emitAbandonedOnUnloadOnce("beforeunload");
        }
        persistSessionState({
          unloadAt: Date.now(),
          unloadReason: "beforeunload",
        });
      }
    };

    if (IS_OFFSCREEN_HOST) return undefined;

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("beforeunload", onBeforeUnload);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, []);

  // Focus/lifecycle timeline (recorder is a pinned tab): window blur/focus and
  // page freeze/resume, to correlate a freeze with the user switching away.
  useEffect(() => {
    if (IS_OFFSCREEN_HOST) return undefined;
    const onWindowBlur = () => logForensicEvent("window-blur");
    const onWindowFocus = () => logForensicEvent("window-focus");
    const onPageFreeze = () => logForensicEvent("page-freeze");
    const onPageResume = () => logForensicEvent("page-resume");
    const onPageShow = () => logForensicEvent("pageshow");

    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("freeze", onPageFreeze);
    document.addEventListener("resume", onPageResume);
    window.addEventListener("pageshow", onPageShow);

    return () => {
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("freeze", onPageFreeze);
      document.removeEventListener("resume", onPageResume);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, []);

  useEffect(() => {
    const onOffline = () => {
      networkStateRef.current = {
        online: false,
        offlineSince: Date.now(),
      };
      // One whose create has not landed has nothing to pause, and pausing it
      // would block that create.
      if (screenUploader.current?.uploadUrl) screenUploader.current.pause?.();
      if (cameraUploader.current?.uploadUrl) cameraUploader.current.pause?.();
      if (audioUploader.current?.uploadUrl) audioUploader.current.pause?.();
      void emitUploadTelemetry("upload_stalled", {
        reason: "network-offline",
        uploaderType: "cloud_recorder",
      });
      persistSessionState({
        networkOfflineAt: networkStateRef.current.offlineSince,
        degradedReason: "network-offline",
      });
      chrome.runtime.sendMessage({
        type: "show-toast",
        message: chrome.i18n.getMessage("toastNetworkOffline"),
      });
    };

    const onOnline = () => {
      networkStateRef.current = {
        online: true,
        offlineSince: null,
      };
      if (
        screenUploader.current &&
        RESUMABLE_UPLOADER_STATUSES.has(screenUploader.current.status)
      ) {
        screenUploader.current.resume();
      }
      if (
        cameraUploader.current &&
        RESUMABLE_UPLOADER_STATUSES.has(cameraUploader.current.status)
      ) {
        cameraUploader.current.resume();
      }
      if (
        audioUploader.current &&
        RESUMABLE_UPLOADER_STATUSES.has(audioUploader.current.status)
      ) {
        audioUploader.current.resume();
      }
      void emitUploadTelemetry("upload_resumed", {
        reason: "network-online",
        uploaderType: "cloud_recorder",
      });
      persistSessionState({
        networkOnlineAt: Date.now(),
      });
    };

    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  // Tells background resume this host still holds a take, including a post-stop
  // drain or open retry modal no pipeline step covers.
  useEffect(() => {
    const beat = async () => {
      if (parkedRef.current) return;
      if (
        !recorderSession.current &&
        !finalizeFailureRef.current &&
        !isInit.current
      ) {
        return;
      }
      const mine = recorderSession.current?.id || null;
      if (!mine) {
        const cur = await chrome.storage.local
          .get(["cloudRecorderHostBusy"])
          .catch(() => ({}));
        if (!shouldWriteBeat(cur?.cloudRecorderHostBusy, mine)) return;
      }
      chrome.storage.local
        .set({
          cloudRecorderHostBusy: {
            at: Date.now(),
            sessionId: recorderSession.current?.id || null,
          },
        })
        .catch(() => {});
    };
    const id = setInterval(beat, HOST_BUSY_BEAT_MS);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    tryRecoverPreviousSession();
  }, [tryRecoverPreviousSession]);

  useEffect(() => {
    void ensureTelemetryRuntimeContext();
  }, []);

  useEffect(() => {
    recoverPendingScenes();
  }, [recoverPendingScenes]);

  useEffect(() => {
    return () => {
      stopAllIntervals();
      stopTabKeepAlive();
    };
  }, []);

  // From mount, before recording begins: a host that dies during start has no
  // recording heartbeat to say how loaded it was. The service worker reads this
  // key when it reports recorder-host-lost.
  // The iframe host sits hidden in every tab the toolbar was opened in, so it
  // arms when a start reaches it and disarms once idle again: every stamp
  // wakes every tab's storage listener.
  const hostHealth = useRef({ timer: null, lastBusyAt: 0 });
  const armHostHealth = () => {
    const h = hostHealth.current;
    h.lastBusyAt = Date.now();
    if (h.timer) return;
    lagTracker.reset();
    lagTracker.start();
    void pressureWatcher.start();
    stampHostHealth();
    h.timer = setInterval(stampHostHealth, HOST_HEALTH_STAMP_MS);
  };
  const disarmHostHealth = () => {
    const h = hostHealth.current;
    if (!h.timer) return;
    clearInterval(h.timer);
    h.timer = null;
    lagTracker.stop();
    pressureWatcher.stop();
  };
  useEffect(() => {
    if (!IS_IFRAME_CONTEXT) {
      armHostHealth();
      return disarmHostHealth;
    }
    const id = setInterval(() => {
      if (
        recorderSession.current ||
        finalizeFailureRef.current ||
        isInit.current
      ) {
        armHostHealth();
      } else if (
        Date.now() - hostHealth.current.lastBusyAt >
        HOST_HEALTH_IDLE_GRACE_MS
      ) {
        disarmHostHealth();
      }
    }, HOST_BUSY_BEAT_MS);
    return () => {
      clearInterval(id);
      disarmHostHealth();
    };
  }, []);

  // 30s heartbeat snapshots track counters mid-recording so a session
  // that dies before stop (tab kill, sleep, crash) still leaves
  // breadcrumbs at the server. Covers the WebCodecs screen/camera diags
  // and the MediaRecorder audio diag, so a mic that goes silent mid-
  // recording is visible before the final stop-diag.
  useEffect(() => {
    if (!started) return;
    longTasks.reset();
    longTasks.start();
    lagTracker.reset();
    pressureWatcher.reset();
    chunkDeltas.current.reset();
    const emitHeartbeat = (early = false) => {
      try {
        if (!recorderSession.current?.id) return;
        const rawScreen = screenRecorder.current?.getDiagSnapshot?.();
        const screen =
          rawScreen || screenStream.current
            ? withScreenDiagBasics(rawScreen, { deltas: true })
            : null;
        const camera = withCameraDiagBasics(
          cameraRecorder.current?.getDiagSnapshot?.()
        );
        const audio = getAudioDiagSnapshot();
        if (!screen && !camera && !audio) return;
        // offsetBytes used to stay 0 all session then jump at finalize, leaving
        // mid-recording upload behaviour unreconstructable.
        const uploadedBytes =
          (Number(screenUploader.current?.offset) || 0) +
          (Number(cameraUploader.current?.offset) || 0) +
          (Number(audioUploader.current?.offset) || 0);
        const trackState = sessionTrackState.current || {};
        const recordedBytes =
          (trackState.screen?.bytesRecorded || 0) +
          (trackState.camera?.bytesRecorded || 0) +
          (trackState.audio?.bytesRecorded || 0);
        const pressure = storagePressureRef.current || {};
        const writeStats = localWriteStatsRef.current || {};
        void emitUploadTelemetry("recording_heartbeat", {
          screenDiag: screen
            ? { ...screen, ...readDevice(), ...readHeap() }
            : null,
          cameraDiag: camera || null,
          audioDiag: audio || null,
          offset: uploadedBytes,
          totalBytes: recordedBytes,
          // Polled, not live: at most STORAGE_CHECK_INTERVAL_MS stale.
          availableBytes:
            typeof pressure.headroom === "number" ? pressure.headroom : null,
          localBytes: Math.max(
            0,
            recordedBytes - (chunksPurgedBytesRef.current || 0)
          ),
          // Quota shrinking across samples means the OS disk itself is filling.
          storageQuotaBytes:
            typeof pressure.quota === "number" ? pressure.quota : null,
          storageUsageBytes:
            typeof pressure.usage === "number" ? pressure.usage : null,
          encodeStats: buildEncodeStats(),
          ...policyTelemetry(),
          localWriteStats: writeStats.count
            ? {
                count: writeStats.count,
                avgMs: Math.round(writeStats.totalMs / writeStats.count),
                maxMs: Math.round(writeStats.maxMs),
                slowCount: writeStats.slowCount,
                // Server enum: opfs|idb|memory|unknown. Never null, or the
                // sanitizer can drop the whole localWriteStats object.
                backend: storageBackends.screen || "unknown",
              }
            : null,
        });
        if (!early) diagForward("recorder-perf", collectPerf());
      } catch {}
    };
    const intervalId = setInterval(() => emitHeartbeat(false), 30_000);
    const earlyIds = [1000, 3000, 6000, 10000].map((ms) =>
      setTimeout(() => emitHeartbeat(true), ms)
    );
    return () => {
      clearInterval(intervalId);
      earlyIds.forEach(clearTimeout);
      longTasks.stop();
    };
  }, [started]);

  // Adaptive policy for the take (design.md Q3). Every function is a no-op while
  // the plan is off, so a flag-off take runs exactly as before.
  const startPolicyForTake = async () => {
    try {
      const screenTrack = () =>
        screenStream.current?.getVideoTracks?.()[0] || null;
      const cameraTrack = () =>
        cameraStream.current?.getVideoTracks?.()[0] || null;
      await policyTake.current.begin({
        screenTrack,
        cameraTrack,
        stopCameraTracks: () =>
          cameraStream.current?.getTracks?.().forEach((t) => t.stop()),
        sources: {
          isPaused: () => pausedStateRef.current,
          cameraLive: () => cameraTrack()?.readyState === "live",
          lagP90Ms: () => lagTracker.snapshot().p90Ms,
          longTaskTotalMs: () => longTasks.snapshot().totalMs,
          chunks: () => {
            const st = sessionTrackState.current?.screen;
            return st
              ? { count: st.chunkCount || 0, lastAt: st.lastChunkAt || 0 }
              : null;
          },
          micGaps: () => {
            const det = micGapDetector.current;
            const snap = det?.snapshot?.();
            return snap
              ? {
                  id: det,
                  count: snap.gapCount || 0,
                  gaps: snap.gaps || [],
                  maxMs: snap.gapMaxMs || 0,
                }
              : null;
          },
          heap: () => {
            const m = performance.memory;
            return m
              ? { used: m.usedJSHeapSize, limit: m.jsHeapSizeLimit }
              : null;
          },
          pressure: () => pressureWatcher.snapshot().state,
        },
      });
    } catch {}
  };

  // End of take: stop ticking, freeze the record and, for a take that ran to its
  // end, write marks to the device history. Safe to call twice.
  const endPolicyForTake = ({ record = true } = {}) => {
    try {
      const drop = micDropRef.current;
      policyTake.current.end({
        record,
        micEnded: (drop?.stopReason ?? drop?.reason) === "audio-track-ended",
      });
    } catch {}
  };

  // T7 and T8 for the heartbeat and stop diag; nothing when the flag is off.
  const policyTelemetry = () => policyTake.current.telemetry();

  const sendEditorReady = ({
    projectId,
    sceneId,
    recordingToScene,
    multiMode,
  }) => {
    const localPlayback = localScreenPlaybackOfferRef.current;
    const localPlaybackAvailable =
      Boolean(localPlayback?.offerId) &&
      localPlayback?.trackType === "screen" &&
      Number(localPlayback?.expiresAt || 0) > Date.now();

    const shouldNotifyEditor = !multiMode || recordingToScene;
    if (!shouldNotifyEditor || !projectId || !sceneId) {
      console.warn("[Screenity][CloudRecorder] Skipping editor-ready", {
        shouldNotifyEditor,
        hasProjectId: Boolean(projectId),
        hasSceneId: Boolean(sceneId),
        recordingToScene: Boolean(recordingToScene),
        multiMode: Boolean(multiMode),
      });
      return;
    }

    console.info("[Screenity][CloudRecorder] Sending editor-ready", {
      projectId,
      sceneId,
      recordingToScene: Boolean(recordingToScene),
      multiMode: Boolean(multiMode),
      instantMode: Boolean(instantMode.current),
      localPlaybackAvailable,
      localPlaybackOfferId: localPlayback?.offerId || null,
    });
    chrome.runtime.sendMessage({
      type: "editor-ready",
      ...micDropFields(micDropRef.current),
      ...degradedTakeFields(policyTake.current.editorFacts()),
      publicUrl: !recordingToScene
        ? `${process.env.SCREENITY_APP_BASE}/view/${projectId}/`
        : undefined,
      newProject: !recordingToScene && !multiMode,
      multiMode: Boolean(multiMode),
      instantMode: instantMode.current,
      sceneId,
      projectId,
      editorUrl:
        !recordingToScene && !multiMode
          ? instantMode.current
            ? `${process.env.SCREENITY_APP_BASE}/view/${projectId}?load=true`
            : `${process.env.SCREENITY_APP_BASE}/editor/${projectId}/edit?load=true`
          : undefined,
      localPlayback: localPlaybackAvailable
        ? {
            available: true,
            offerId: localPlayback.offerId,
            trackType: "screen",
            chunkCount: localPlayback.chunkCount || 0,
            estimatedBytes: localPlayback.estimatedBytes || 0,
            expiresAt: localPlayback.expiresAt || null,
            mediaId: localPlayback.mediaId || null,
            bunnyVideoId: localPlayback.bunnyVideoId || null,
            source: localPlayback.source || "indexeddb-screen-chunks",
          }
        : {
            available: false,
            trackType: "screen",
          },
    });
  };

  const releaseMultiSceneTurn = () => {
    multiSceneTurnRef.current?.release();
    multiSceneTurnRef.current = null;
  };

  // The next take of the same multi project reads these; a newer take in
  // another project owns them, so a superseded take leaves them alone.
  const writeMultiSceneState = async (projectId, count, lastSceneId) => {
    if (supersededTake()) {
      const live = await chrome.storage.local
        .get(["projectId"])
        .catch(() => null);
      if (live?.projectId !== projectId) return;
    }
    await chrome.storage.local.set({
      multiSceneCount: count,
      multiLastSceneId: lastSceneId,
    });
  };

  const releasePendingSceneClaim = (sceneId) => {
    pendingSceneClaimsRef.current.get(sceneId)?.release();
    pendingSceneClaimsRef.current.delete(sceneId);
  };

  // The turn ends once this take's count is written, or it fails, whichever.
  // So does the claim: the scene is created, or recovery may have it.
  const createSceneOrHandleMultiMode = async (...args) => {
    try {
      return await createSceneInOrder(...args);
    } finally {
      releaseMultiSceneTurn();
      releasePendingSceneClaim(args[0]?.sceneId);
    }
  };

  const createSceneInOrder = async (
    uploadMeta,
    durations,
    isSilent,
    separatedMic = null
  ) => {
    // The Stop-time copy: a newer take may have rewritten the live keys.
    const takeContext =
      takeContextRef.current ||
      (await chrome.storage.local.get(TAKE_CONTEXT_KEYS));
    const {
      projectId,
      clickEvents = [],
      capturedSurface = null,
      capturedRegion = false,
      multiMode,
      activeSceneId = null,
      recordingToScene = false,
      recordedTabDomain = null,
      recordingType = null,
      cameraFlipped,
    } = takeContext || {};
    // A take stopped before this one may still be posting its scene; this one
    // goes after it, so it reads the count that take wrote.
    let multiState = pickMultiSceneState(takeContext, null, projectId);
    if (multiMode && multiSceneTurnRef.current) {
      await waitForMultiSceneTurn(multiSceneTurnRef.current);
      const live = await chrome.storage.local
        .get(["projectId", "multiSceneCount", "multiLastSceneId"])
        .catch(() => null);
      multiState = pickMultiSceneState(takeContext, live, projectId);
    }
    const { multiSceneCount, multiLastSceneId } = multiState;

    let insertAfterSceneId = null;
    if (multiMode) {
      insertAfterSceneId = multiLastSceneId || activeSceneId;
    } else {
      insertAfterSceneId = activeSceneId;
    }

    if (!uploadMeta.sceneId) {
      throw new Error("Missing sceneId in uploadMeta");
    }

    if (!uploadMeta.screen?.mediaId && !uploadMeta.camera?.mediaId) {
      throw new Error(
        "No valid media uploaded - both screen and camera mediaId are missing"
      );
    }

    const sceneId = uploadMeta.sceneId;
    const existingStatus = await getSceneCreateStatus(sceneId);
    let sceneOutcome = null;
    let shouldIncrementMultiSceneCount = false;
    // The server files a take into an empty target scene under that scene's
    // id and returns it. Everything after the POST must use this id.
    let effectiveSceneId = sceneId;

    if (existingStatus?.status === "created") {
      logDebugEvent("scene-create-skip", {
        projectId,
        sceneId,
      });
      // No ensureMediaLinked call here: /api/bunny/videos already
      // stamped each media's `usedIn` at TUS init time, and the prior
      // /scenes/ POST already cleared `recoveryState`. PATCH was a
      // no-op + a post-stop hang risk in the dying cloudrecorder tab.
      await removePendingScene(sceneId);
      await markSceneComplete(sceneId);
      await setPipelineState("scene-reused", {
        projectId,
        sceneId,
      });
      sceneOutcome = "reused";
    } else {
      await setSceneCreateStatus(sceneId, "creating", {
        projectId,
      });
      await setPipelineState("scene-creating", {
        projectId,
        sceneId,
      });
      logDebugEvent("scene-create-start", {
        projectId,
        sceneId,
      });

      // uploadMeta's dims are a pre-encode guess, wrong on 27% of scenes (see
      // encodedDims.js). Scene size, aspect ratio, baseResolution and auto-zoom
      // all key off what we send here, so ask the encoder what it actually wrote.
      const reportedScreenDims = {
        width: uploadMeta.screen?.width || 1920,
        height: uploadMeta.screen?.height || 1080,
      };
      let screenTrackSettings = null;
      try {
        screenTrackSettings =
          screenStream.current?.getVideoTracks?.()[0]?.getSettings?.() || null;
      } catch {}
      const screenEncoded = pickEncodedDims({
        diag: screenRecorder.current?.getDiagSnapshot?.() || null,
        trackSettings: screenTrackSettings,
        fallback: reportedScreenDims,
      });
      // Clicks have to move with the corrected dims, or auto-zoom pans to the
      // wrong place.
      const scaledClickEvents = scaleClickEvents(
        clickEvents,
        reportedScreenDims,
        screenEncoded
      );

      // Snapshot, not the live bus: by here it is zeroed.
      const stopAudio = stopAudioVerdict.current || currentStopAudioVerdict();
      const isSeparated = stopAudio.separated;
      const declareSeparated = shouldDeclareSeparated({
        separatedInFact: isSeparated,
        micRecorded: stopAudio.micRecorded,
        micLanded: Boolean(separatedMic?.mediaId),
        systemAudioOnScreen: stopAudio.systemAudioOnScreen,
      });
      const voice = pickVoiceSources({
        silent: isSilent,
        separated: isSeparated,
        voiceOnBus: Boolean(stopAudio.voiceOnBus),
        micId: uploadMeta.audio?.mediaId || null,
        separatedMicId: separatedMic?.mediaId || null,
        busId: uploadMeta.screen?.mediaId || uploadMeta.camera?.mediaId || null,
      });
      const transcriptionSourceId = voice.transcriptionSourceMediaId;
      const addsToNewProject =
        !recordingToScene && (!multiMode || multiSceneCount === 0);
      if (!addsToNewProject) {
        const { screenityToken } = await chrome.storage.local.get([
          "screenityToken",
        ]);
        insertAfterSceneId = await resolveInsertTarget({
          projectId,
          insertAfterSceneId,
          apiBase: API_BASE,
          token: screenityToken,
        });
      }
      const payload = {
        sceneId,
        screenMediaId: uploadMeta.screen?.mediaId || null,
        cameraMediaId: uploadMeta.camera?.mediaId || null,
        screenVideoId: uploadMeta.screen?.videoId || null,
        cameraVideoId: uploadMeta.camera?.videoId || null,
        // Separated: the mic is its own source, not the scene's audio media.
        audioMediaId: isSeparated ? null : uploadMeta.audio?.mediaId || null,
        // The mic id, when its upload beat this POST: the scene is born with
        // its voice instead of gaining one after the editor already read it.
        // Null means the upload lost the race; attach-scene-audio fills it in
        // after, as before. A mixed take whose mic came back names the bus
        // file instead: its own mic file stops at the drop.
        audioSourceMediaId: voice.audioSourceMediaId,
        // Stated, not read off the mic's media doc: no upload means no doc, and
        // a missing one used to read as muxed (a voice the video never had).
        ...(declareSeparated ? { audioLayout: "separated" } : {}),
        recordingSessionId: recorderSession.current?.id || null,
        durations,
        captionSource: uploadMeta.screen ? "screen" : "camera",
        transcriptionSourceMediaId: transcriptionSourceId,
        // No separate mic will be transcribed, so the app can stop promising a
        // title and summary instead of showing "Generating..." until its window closes.
        ...(!transcriptionSourceId && !declareSeparated
          ? { transcriptionExpected: false }
          : {}),
        thumbnail: uploadMeta.screen?.thumbnail || null,
        dimensions: {
          screen: { width: screenEncoded.width, height: screenEncoded.height },
          camera: uploadMeta.camera
            ? {
                width: uploadMeta.camera?.width || 1920,
                height: uploadMeta.camera?.height || 1080,
                flip: cameraFlipped,
              }
            : null,
        },
        clickEvents: scaledClickEvents,
        // Omitted when unknown: the app defaults to monitor, and a
        // guess would be worse than that default.
        ...(capturedSurface ? { surface: capturedSurface } : {}),
        // A crop still reports surface "browser"; this is how the app tells it apart.
        ...(capturedRegion === true ? { isRegion: true } : {}),
        instantMode: instantMode.current,
        newProject: addsToNewProject,
        insertAfterSceneId,
        isTab: isTab.current && !regionRef.current,
        domain: recordedTabDomain || null,
      };

      // Scene-create via BG (POSTs directly, editor-tab proxy fallback).
      // 30s cap because keepalive doesn't keep the JS context alive.
      stopFlowRef.current?.tick?.("scene-create-dispatched", { sceneId });
      const sendOnce = () =>
        new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolve({ ok: false, error: "bg-timeout" });
          }, 30_000);
          chrome.runtime
            .sendMessage({ type: "forward-create-scene", projectId, payload })
            .then((reply) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve(reply || { ok: false, error: "no-bg-response" });
            })
            .catch((err) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve({ ok: false, error: err?.message || String(err) });
            });
        });
      let swRes = await sendOnce();
      // One retry if BG didn't respond (SW was restarting). Any other
      // error is forwarded as-is; the outer block already has the
      // /recover-scene fallback path that catches it.
      if (
        !swRes?.ok &&
        (swRes?.error === "no-bg-response" || swRes?.error === "bg-timeout")
      ) {
        stopFlowRef.current?.tick?.("scene-create-retry", {
          reason: swRes?.error,
        });
        swRes = await sendOnce();
      }
      stopFlowRef.current?.tick?.("scene-create-replied", {
        ok: !!swRes?.ok,
        status: swRes?.status,
        error: swRes?.error,
      });
      const res = {
        ok: !!swRes?.ok,
        status: swRes?.status ?? 0,
        text: async () => swRes?.text || swRes?.error || "",
        json: async () => swRes?.body ?? null,
      };

      // The BG matches the offer on the scene the editor opens, so it has to
      // follow the remap, created or recovered.
      const rekeyPlaybackOffer = async () => {
        const offerToRekey = localScreenPlaybackOfferRef.current;
        if (!offerToRekey || offerToRekey.sceneId === effectiveSceneId) return;
        try {
          const rekeyed = await chrome.runtime.sendMessage({
            type: "cloud-local-playback-register",
            offer: { ...offerToRekey, sceneId: effectiveSceneId },
          });
          if (rekeyed?.ok && rekeyed.offer) {
            localScreenPlaybackOfferRef.current = rekeyed.offer;
          }
        } catch {}
      };

      if (!res.ok) {
        const errorText = swRes?.text || swRes?.error || "";
        const recoverResult = await recoverScene({
          projectId,
          sceneId,
          screenMediaId: uploadMeta.screen?.mediaId || null,
          cameraMediaId: uploadMeta.camera?.mediaId || null,
          // Not the mic: a recovered scene carries no micIncluded, so the
          // attach path gives it its voice instead of naming it twice.
          // Separated: that id is a caption copy, and naming it here tells the
          // server the voice is in the video.
          audioMediaId: isSeparated ? null : uploadMeta.audio?.mediaId || null,
          audioLayout: declareSeparated ? "separated" : null,
          // Pass the duration + capture dims so the server can stamp
          // them onto the media docs (and therefore the scene) right
          // away, instead of waiting for the Bunny encoded webhook.
          durations: payload?.durations || null,
          dimensions: payload?.dimensions || null,
        });

        if (recoverResult.ok) {
          // The editor opens the scene the server filed the take under.
          if (recoverResult.sceneId) effectiveSceneId = recoverResult.sceneId;
          await rekeyPlaybackOffer();
          await setSceneCreateStatus(sceneId, "created", {
            recovered: true,
          });
          // The media route records the id it is given, with no alias lookup.
          await ensureMediaLinked({
            projectId,
            sceneId: effectiveSceneId,
            mediaIds: [
              uploadMeta.screen?.mediaId,
              uploadMeta.camera?.mediaId,
              uploadMeta.audio?.mediaId,
            ],
          });
          await removePendingScene(sceneId);
          await markSceneComplete(effectiveSceneId);
          await setPipelineState("scene-recovered", {
            projectId,
            sceneId,
          });
          logDebugEvent("scene-recovered", {
            projectId,
            sceneId,
          });
          sceneOutcome = "recovered";
          shouldIncrementMultiSceneCount = true;
        } else {
          logDebugEvent("scene-create-failed", {
            projectId,
            sceneId,
            error: errorText,
          });
          await setSceneCreateStatus(sceneId, "failed", {
            error: errorText,
          });
          throw new Error(`Failed to create scene: ${errorText}`);
        }
      } else {
        // Dispatch editor-ready right after the 201; housekeeping
        // (setSceneCreateStatus / removePendingScene / etc.) runs in
        // parallel below since nothing in the handoff reads it.
        sceneOutcome = "created";
        shouldIncrementMultiSceneCount = true;
        const replySceneId = swRes?.body?.sceneId;
        if (typeof replySceneId === "string" && replySceneId) {
          effectiveSceneId = replySceneId;
        }
        await rekeyPlaybackOffer();

        if (multiMode && shouldIncrementMultiSceneCount) {
          // Multi needs count + lastSceneId persisted before
          // reopen-popup-multi fires; that handler reads them.
          // reads them. Keep this awaited path for multi.
          await writeMultiSceneState(projectId, multiSceneCount + 1, effectiveSceneId);
          chrome.runtime.sendMessage({
            type: "reopen-popup-multi",
          });
        }

        sendEditorReady({
          projectId,
          sceneId: effectiveSceneId,
          recordingToScene,
          multiMode,
        });

        // Housekeeping in parallel (editor's already moving).
        await setSceneCreateStatus(sceneId, "created");
        Promise.all([
          removePendingScene(sceneId).catch(() => {}),
          markSceneComplete(sceneId).catch(() => {}),
          setPipelineState("scene-created", { projectId, sceneId }).catch(
            () => {}
          ),
          supersededTake()
            ? Promise.resolve()
            : chrome.storage.local.remove("clickEvents").catch(() => {}),
        ]).then(() => {
          logDebugEvent("scene-create-complete", { projectId, sceneId });
        });
        // micIncluded is claimed only here, by the POST that carried the id.
        // A reused scene's earlier POST sent none; a recovered one never sent
        // this payload at all. Both still need the attach.
        return {
          created: true,
          micIncluded: Boolean(separatedMic?.mediaId),
          sceneId: effectiveSceneId,
        };
      }
    }

    if (multiMode && shouldIncrementMultiSceneCount) {
      await writeMultiSceneState(projectId, multiSceneCount + 1, effectiveSceneId);
      chrome.runtime.sendMessage({
        type: "reopen-popup-multi",
      });
    }

    sendEditorReady({
      projectId,
      sceneId: effectiveSceneId,
      recordingToScene,
      multiMode,
    });

    if (!supersededTake()) await chrome.storage.local.remove("clickEvents");
    return { [sceneOutcome || "created"]: true, sceneId: effectiveSceneId };
  };

  const stopRecording = (shouldFinalize = true, reason = "unknown") => {
    if (isFinishing.current || sentLast.current) return Promise.resolve();
    // A stop that never reaches the scene POST must not hold the next take's
    // turn, nor its scene's claim.
    const stopScope = { sceneId: null };
    const run = runStopRecording(shouldFinalize, reason, stopScope).finally(
      () => {
        releaseMultiSceneTurn();
        releasePendingSceneClaim(stopScope.sceneId);
      }
    );
    stopPromiseRef.current = run;
    return run;
  };

  const runStopRecording = async (shouldFinalize, reason, stopScope = {}) => {
    // Lock immediately: prevents duplicate stop/finalize races under unload pressure.
    isFinishing.current = true;
    takeStoppedRef.current = true;
    // The take is over: the policy must not read the stop tail as load.
    endPolicyForTake();
    noticeAttempt.freeze();
    if (shouldFinalize) takeSavingRef.current = true;
    // A mic retry still waiting must not stop the take again if finalize fails
    // and isFinishing is reset.
    micReconnectGen.current += 1;
    clearMicReconnectFlag();
    // In the host document the next take may start once this capture is
    // released; this take then acts only on messages addressed to it.
    markTakeFinishing();
    const takeAttemptId = takeAttemptIdRef.current;
    reportTakeStop({
      attemptId: takeAttemptId,
      micStream: rawMicStream.current,
      captureStream: screenStream.current,
    });
    if (pendingStartRef.current) markStartEnded();
    clearPendingStart();

    // Timing trace for stop → scene-create → close. T+0 stop pressed,
    // recorders drained, last TUS chunk, /scenes dispatched,
    // /scenes replied, tab close requested. Same shape as
    // startFlowTrace but for the post-stop pipeline.
    stopFlowRef.current = { startedAt: performance.now(), steps: [] };
    const stopTick = (label, extra = {}) => {
      const t = Math.round(performance.now() - stopFlowRef.current.startedAt);
      if (DEBUG_START_FLOW) {
        console.warn(`[stop-flow T+${t}ms] ${label}`, extra);
      }
      stopFlowRef.current.steps.push({ t, label, extra });
      // Mirror to BG service worker so the timeline survives this
      // tab's window.close(). BG console (chrome://extensions →
      // service worker) keeps the full sequence visible.
      try {
        chrome.runtime.sendMessage({
          type: "stop-flow-tick",
          t,
          label,
          extra,
        });
      } catch {}
    };
    stopFlowRef.current.tick = stopTick;
    stopTick("stop-pressed", { reason, shouldFinalize });
    if (!screenStream.current && !cameraStream.current) {
      void traceStep("stopRequested", {
        stopReason: String(reason).slice(0, 40),
      });
    }

    if (DEBUG_START_FLOW) {
      console.debug("[Screenity] stopRecording invoked", {
        reason,
        shouldFinalize,
        screenState: screenRecorder.current?.state,
        cameraState: cameraRecorder.current?.state,
        audioState: audioRecorder.current?.state,
        screenOffset: screenUploader.current?.offset || 0,
        cameraOffset: cameraUploader.current?.offset || 0,
        chunkCount:
          (sessionTrackState.current.screen?.chunkCount || 0) +
          (sessionTrackState.current.camera?.chunkCount || 0),
      });
    }
    logStartFlow("recording_stop", { reason, shouldFinalize });
    chrome.storage.local.set({
      lastStopRecordingEvent: {
        reason,
        screenOffset: screenUploader.current?.offset || 0,
        cameraOffset: cameraUploader.current?.offset || 0,
        chunkCount:
          (sessionTrackState.current.screen?.chunkCount || 0) +
          (sessionTrackState.current.camera?.chunkCount || 0),
        ts: Date.now(),
      },
    });
    const stage = reason || (shouldFinalize ? "finalize" : "stop");

    stopTabKeepAlive();

    // Read before the capture is released: after that the next take can start
    // and rewrite these shared keys while this one is still finishing.
    if (!takeContextRef.current) {
      takeContextRef.current = await chrome.storage.local
        .get(TAKE_CONTEXT_KEYS)
        .catch(() => null);
    }
    const { projectId, recordingToScene, multiMode } =
      takeContextRef.current || {};
    // Claimed at Stop so turns follow stop order, not POST readiness.
    if (multiMode && shouldFinalize && !multiSceneTurnRef.current) {
      multiSceneTurnRef.current = claimMultiSceneTurn(projectId);
    }

    await persistSessionState({ status: "stopping" });

    if (shouldFinalize && reason !== "retry-finalize") {
      // retry-finalize: editor tab is already open from the first attempt; resending
      // would open a duplicate or reload it mid-session.
      if (recordingToScene) {
        chrome.runtime.sendMessage({
          type: "prepare-editor-existing",
          multiMode: multiMode,
        });
      } else if (
        !multiMode &&
        !recordingToScene &&
        projectId &&
        videoCreatedRef.current !== false
      ) {
        // /editor/null on cancelled-before-create yields a broken page. With no
        // upload created the take is held for Recover, so the editor would be empty.
        chrome.runtime.sendMessage({
          type: "prepare-open-editor",
          projectId,
          url: instantMode.current
            ? `${process.env.SCREENITY_APP_BASE}/view/${projectId}?load=true`
            : `${process.env.SCREENITY_APP_BASE}/editor/${projectId}/edit?load=true`,
          publicUrl: `${process.env.SCREENITY_APP_BASE}/view/${projectId}/`,
          instantMode: instantMode.current,
        });
      }
    }
    pausedStateRef.current = false;
    stopAllIntervals();

    // Before teardown: willUploadMic and the scene payload both run after it.
    // A retry runs after the first stop tore the mic graph down, so separatedNow()
    // and micRecordedThisTake read false by then. Re-deriving would drop the kept
    // mic from the retry and the success tail would clear it unsent.
    if (!(reason === "retry-finalize" && stopAudioVerdict.current)) {
      stopAudioVerdict.current = currentStopAudioVerdict();
    }
    // Same verdict as the scene POST: a scene that names the bus file runs
    // whole-file, since the live session only heard the mic file.
    const liveTap = liveTapAtStop({
      shouldFinalize,
      voiceOnBus: Boolean(stopAudioVerdict.current?.voiceOnBus),
    });
    // Drain recorders before clearing `recording` so the next start
    // gets a free tab-capture binding.
    try {
      await stopAllRecorders({ saveTake: shouldFinalize });
    } finally {
      // Only now are the final chunks placed. Earlier, a stall recovery that
      // found a quiet track idle could close it before its last chunk.
      screenUploader.current?.markRecorderStopped?.();
      cameraUploader.current?.markRecorderStopped?.();
      audioUploader.current?.markRecorderStopped?.();
    }
    stopFlowRef.current?.tick?.("recorders-drained");
    if (liveTap === "stop") liveStopRef.current = liveTapRef.current?.stop() || null;
    else cancelLiveTap();
    // A retry runs after the next take may have started; its flags are not ours.
    if (!supersededTake()) {
      // recordingStoppedAt only lands with video-ready after finalize, which
      // can outlast the start watch on a short take.
      markStartEnded();
      await setRecordingTimingState({
        recording: false,
        paused: false,
        recordingStartTime: null,
        pausedAt: null,
        totalPausedMs: 0,
      });
    } else if (await sharedRecordingFlagIsOurs()) {
      // The next Start was claimed while this take drained. Left true, that take
      // going live is no change of `recording`, so the start guard in the
      // background never releases and drops the Start after it.
      await setRecordingTimingState({ recording: false });
    }
    // The capture is released: the next take may start beside this one while
    // it finishes. The gate and the SW's session guard read these.
    if (!recorderSession.current?.captureReleasedAt) {
      await persistSessionState({ captureReleasedAt: Date.now() });
    }
    chrome.runtime
      .sendMessage({
        type: "recording-session-capture-ended",
        sessionId: recorderSession.current?.id || null,
      })
      .catch(() => {});
    // `recording` is false from here but the uploaders still hold the video.
    // Also the resume guard's clock, last stamped when recording started.
    await setPipelineState("finalizing", { details: reason });

    const { sceneId } = takeContextRef.current?.sceneId
      ? takeContextRef.current
      : await chrome.storage.local.get(["sceneId"]);
    const uploadMeta = {
      screen: screenUploader.current?.getMeta() || null,
      camera: cameraUploader.current?.getMeta() || null,
      audio: audioUploader.current?.getMeta() || null,
      sceneId:
        screenUploader.current?.getMeta()?.sceneId ||
        cameraUploader.current?.getMeta()?.sceneId ||
        audioUploader.current?.getMeta()?.sceneId ||
        sceneId,
    };
    uploadMetaRef.current = uploadMeta;
    cleanupTimers();

    if (!shouldFinalize) {
      console.info(
        "[CloudRecorder] stopRecording: skipping uploader finalize",
        {
          reason,
          shouldFinalize,
          screenStatus: uploadMeta.screen?.status || "none",
          cameraStatus: uploadMeta.camera?.status || "none",
        }
      );
      void emitUploadTelemetry("upload_cancelled", {
        reason: reason || "stop-without-finalize",
        uploaderType: "cloud_recorder",
      });
      emitRecordingOutcome("abandoned", {
        reason: reason || "stop-without-finalize",
      });
      try {
        await chrome.storage.local.set({ sceneIdStatus: "cancelled" });
      } catch {}
      await finalizeRecorderSession("cancelled");
      await chunksStore
        .clear()
        .catch((e) =>
          console.warn(
            "[CloudRecorder] chunksStore.clear failed (cancelled-stop):",
            e
          )
        );
      await clearAudioChunkStore("cancelled-stop");
      await clearCameraChunkStore("cancelled-stop");
      await clearLocalScreenPlaybackOffer("cancelled-stop");
      // Releases the resume guard: nothing here is going to be finalized.
      await setPipelineState("cancelled", { details: reason });
      return;
    }

    const durations = calculateDurations();

    // Last chance for chunks whose local write failed to reach disk before
    // the tails below decide what the local copy is worth.
    for (const track of ["screen", "camera", "audio"]) {
      if (pendingDurableRef.current[track].length)
        await retryPendingDurable(track, { force: true });
    }
    await flushPendingChunks();

    let finalizeError = null;
    const finalizeSkipped = [];
    if (uploadMeta.screen && !screenUploader.current) {
      finalizeSkipped.push("screen");
    }
    if (uploadMeta.camera && !cameraUploader.current) {
      finalizeSkipped.push("camera");
    }
    if (finalizeSkipped.length > 0) {
      console.error(
        "[CloudRecorder] finalize skipped: uploader went null before finalize",
        { tracks: finalizeSkipped, reason }
      );
      void emitUploadTelemetry("upload_finalize_skipped", {
        tracks: finalizeSkipped,
        reason,
        uploaderType: "cloud_recorder",
      });
    }
    // Close any server/client byte gap before declaring a length. A track whose
    // PATCHes 2xx'd without landing still has its bytes on disk.
    await stopCatchUp();
    // A short take on a full OPFS copy drains after the scene goes out: the 45 s
    // budget would hold the editor back for a gap only link speed can close.
    // Audio keeps the budgeted resend, since its finalize still blocks the scene.
    const earlyTracks = [
      describeTrack("screen", screenUploader.current, {
        backend: storageBackends.screen,
        storeReady: idbReadyRef.current,
        writeFailed: fatalErrorRef.current,
        purgedChunks: screenChunksPurgedCountRef.current,
        durableChunkCount:
          sessionTrackState.current.screen?.durableChunkCount || 0,
      }),
      describeTrack("camera", cameraUploader.current, {
        backend: storageBackends.camera,
        storeReady: cameraChunkStoreReadyRef.current,
        purgedChunks: cameraChunksPurgedCountRef.current,
        durableChunkCount:
          sessionTrackState.current.camera?.durableChunkCount || 0,
      }),
    ];
    const earlyShort =
      uploadShortBy("screen", screenUploader.current) > 0 ||
      uploadShortBy("camera", cameraUploader.current) > 0;
    const audioDescriptor = audioUploader.current
      ? describeTrack("audio", audioUploader.current, {
          backend: storageBackends.audio,
          storeReady: audioChunkStoreReadyRef.current,
          purgedChunks: 0,
          durableChunkCount:
            sessionTrackState.current.audio?.durableChunkCount || 0,
        })
      : null;
    const drainEarly =
      earlyShort &&
      reason !== "retry-finalize" &&
      canDeferFinalize({
        hostAllowed: deferFinalizeHostAllowed(),
        tracks: earlyTracks,
        takeShort: true,
        audio: audioDescriptor,
      }).drain === true;
    if (GAP_RESEND_ENABLED) {
      // Retry is the user asking for this take, so the whole gap goes, however
      // big. The time budget still bounds it; what is left waits for the next.
      await resendGapsWithinBudget(
        drainEarly ? ["audio"] : undefined,
        reason === "retry-finalize" ? { maxGapBytes: Number.MAX_SAFE_INTEGER } : {}
      );
    }

    // The drain above has run, so these offsets are final. A video track that
    // holds only its init segment would finalize and fail at Bunny with no
    // message, so end the take here instead.
    const liveTrack = (uploader, track) => {
      if (!uploader) return null;
      const meta = uploader.getMeta?.() || {};
      return {
        offset: uploader.offset,
        queueLength: meta.queueLength,
        localBytes: sessionTrackState.current[track]?.bytesRecorded || 0,
      };
    };
    const headerCheck = findHeaderOnlyTracks({
      screen: liveTrack(screenUploader.current, "screen"),
      camera: liveTrack(cameraUploader.current, "camera"),
    });
    if (headerCheck.headerOnly.length > 0) {
      void emitUploadTelemetry("upload_error", {
        reason: `header-only-${headerCheck.headerOnly.join("-")}${
          headerCheck.mixed ? "-sibling-ok" : ""
        }`,
        uploaderType: "cloud_recorder",
        trackType: headerCheck.headerOnly[0],
        offset: screenUploader.current?.offset || 0,
      });
    }
    if (headerCheck.fire) {
      // No frames captured: screen and camera are released. A mic with unconfirmed
      // bytes is held for the held-takes page; local bytes go only on confirmation or discard.
      const micKept = !canReleaseLocalCopy({
        proof: "header-only",
        tracks: localCopyTracks({ headerOnly: headerCheck.headerOnly }),
      }).release;
      if (micKept) {
        void emitUploadTelemetry("upload_error", {
          reason: "header-only-mic-held",
          uploaderType: "cloud_recorder",
          trackType: "audio",
        });
      }
      emptyCleanupRef.current = true;
      takeSavingRef.current = false;
      cancelLiveTap();
      // Before the aborts clear the journals: a crash after that would
      // otherwise leave bytes with no journal, which now reads as a hold.
      await stampSessionProof(
        micKept
          ? { holdUntilRecovered: true, heldReason: "header-only-mic", heldAt: Date.now() }
          : { releaseProof: "header-only" }
      );
      await Promise.allSettled([
        screenUploader.current?.abort?.("header-only"),
        cameraUploader.current?.abort?.("header-only"),
        audioUploader.current?.abort?.("header-only"),
      ]);
      try {
        // The Stop-time copy: the live keys may name the next take's project.
        const take =
          takeContextRef.current ||
          (await chrome.storage.local.get(TAKE_CONTEXT_KEYS));
        // A held mic can still be recovered: keep the project and the mic's
        // media, drop only the empty video stubs.
        if (take?.projectId) {
          await deleteProject(
            take,
            micKept ? { ...uploadMeta, audio: null } : uploadMeta,
            { keepProject: micKept }
          );
        }
      } catch (err) {
        console.warn("❌ Failed to cleanup header-only upload:", err);
      }
      await chunksStore
        .clear()
        .catch((e) =>
          console.warn(
            "[CloudRecorder] chunksStore.clear failed (header-only):",
            e
          )
        );
      emitRecordingOutcome("unrecoverable", {
        reason: `header-only-${headerCheck.headerOnly.join("-")}`,
      });
      if (micKept) {
        await finalizeRecorderSession("finalize-failed", { keepOpfsSession: true });
      } else {
        await finalizeRecorderSession("failed");
        await clearAudioChunkStore("header-only");
      }
      await clearCameraChunkStore("header-only");
      await clearLocalScreenPlaybackOffer("header-only");
      await setPipelineState("failed", { details: "header-only" });
      sendRecordingError(
        chrome.i18n.getMessage("emptyTakeNotSaved") ||
          "No video was captured, so this recording couldn't be saved. Try again.",
        false,
        "REC_START_EMPTY_TAKE"
      );
      startRefusedNoCapture = true;
      return;
    }

    const deferredUploaders = {
      screen: screenUploader.current,
      camera: cameraUploader.current,
    };
    const deferTracks = () => [
      describeTrack("screen", deferredUploaders.screen, {
        backend: storageBackends.screen,
        storeReady: idbReadyRef.current,
        writeFailed: fatalErrorRef.current,
        purgedChunks: screenChunksPurgedCountRef.current,
        durableChunkCount:
          sessionTrackState.current.screen?.durableChunkCount || 0,
      }),
      describeTrack("camera", deferredUploaders.camera, {
        backend: storageBackends.camera,
        storeReady: cameraChunkStoreReadyRef.current,
        purgedChunks: cameraChunksPurgedCountRef.current,
        durableChunkCount:
          sessionTrackState.current.camera?.durableChunkCount || 0,
      }),
    ];
    const takeShort =
      uploadShortBy("screen", screenUploader.current) > 0 ||
      uploadShortBy("camera", cameraUploader.current) > 0;
    const deferDecision = canDeferFinalize({
      hostAllowed: reason !== "retry-finalize" && deferFinalizeHostAllowed(),
      tracks: deferTracks(),
      takeShort,
      audio: audioDescriptor,
    });

    // Resends the gap from the local copy with no byte cap until the take is
    // level, then closes. The offset watchdog and the park live in runDrain.
    const drainThenFinalize = (track, uploader) =>
      uploader
        ? runDrain({
            shortBy: () => uploadShortBy(track, uploader),
            getOffset: () => Number(uploader.offset) || 0,
            resend: () =>
              resendUploadGap(track, ...gapResendArgs()[track], {
                maxGapBytes: Number.MAX_SAFE_INTEGER,
                abort: () => parkedRef.current,
              }),
            finalize: async () => {
              await finalizeTrackUpload(track, uploader);
            },
            isParked: () => parkedRef.current,
          })
        : undefined;

    const finalizeCalls = deferDecision.drain
      ? [
          drainThenFinalize("screen", screenUploader.current),
          drainThenFinalize("camera", cameraUploader.current),
        ]
      : [
          finalizeTrackUpload("screen", screenUploader.current),
          finalizeTrackUpload("camera", cameraUploader.current),
        ];

    if (
      shouldSimulateFinalizeFailure() &&
      !simulateFinalizeFailureConsumedRef.current
    ) {
      simulateFinalizeFailureConsumedRef.current = true;
      finalizeCalls.push(
        Promise.reject(new Error("simulated-finalize-failure"))
      );
    }

    // Bunny already holds the bytes; the close can take seconds on a long take,
    // so the scene goes out first and the close is joined after it.
    const deferredSettle = deferDecision.defer
      ? createFinalizeSettle(finalizeCalls)
      : null;
    if (deferredSettle) {
      deferredSettleRef.current = deferredSettle;
      stopFlowRef.current?.tick?.("video-uploaders-finalize-deferred", {
        count: finalizeCalls.length,
      });
      logDebugEvent("finalize-deferred", { stage });
    } else {
      stopFlowRef.current?.tick?.("video-uploaders-finalize-blocking", {
        reason: deferDecision.reason,
      });
    }
    const settledResults = deferredSettle
      ? []
      : await Promise.allSettled(finalizeCalls);
    if (!deferredSettle) {
      stopFlowRef.current?.tick?.("video-uploaders-finalized", {
        count: finalizeCalls.length,
        rejected: settledResults.filter((r) => r.status === "rejected").length,
      });
    }
    const rejectedResults = settledResults.filter(
      (result) => result.status === "rejected"
    );

    // Audio is supplementary; a dead mic shouldn't block scene
    // creation. Finalize separately; on failure, clear uploadMeta.audio
    // so the scene isn't wired to a half-uploaded doc.
    if (audioUploader.current) {
      let audioFinalizeOk = true;
      try {
        await finalizeTrackUpload("audio", audioUploader.current);
      } catch (audioFinalizeErr) {
        audioFinalizeOk = false;
        console.warn(
          "⚠️ Audio uploader finalize failed; scene will be created without audio:",
          audioFinalizeErr
        );
        logDebugEvent("audio-finalize-failed", {
          error: audioFinalizeErr?.message || String(audioFinalizeErr),
        });
      }
      const audioMeta = audioUploader.current?.getMeta?.() || null;
      uploadMeta.audio =
        audioFinalizeOk && audioMeta?.status === "completed" ? audioMeta : null;
      if (!uploadMeta.audio) cancelLiveTap();
    }
    if (liveStopRef.current) {
      await waitBounded(liveStopRef.current);
      liveStopRef.current = null;
      liveTapRef.current = null;
    }

    const screenMeta = screenUploader.current?.getMeta?.() || null;
    const cameraMeta = cameraUploader.current?.getMeta?.() || null;
    const incompleteUploaders = [];

    if (
      !deferredSettle &&
      screenUploader.current &&
      screenMeta?.status !== "completed"
    ) {
      incompleteUploaders.push({
        uploader: "screen",
        status: screenMeta?.status || "unknown",
        offset: screenMeta?.offset || 0,
        error: screenMeta?.error || null,
      });
    }

    if (
      !deferredSettle &&
      cameraUploader.current &&
      cameraMeta?.status !== "completed"
    ) {
      incompleteUploaders.push({
        uploader: "camera",
        status: cameraMeta?.status || "unknown",
        offset: cameraMeta?.offset || 0,
        error: cameraMeta?.error || null,
      });
    }

    if (rejectedResults.length > 0 || incompleteUploaders.length > 0) {
      const diagnostics = buildFinalizeDiagnostics({
        stage,
        settledResults,
        rejectedResults,
        incompleteUploaders,
        reason: "uploader-finalize-incomplete",
      });
      await markFinalizeFailure(diagnostics);
      logDebugEvent("finalize-failed", {
        stage,
        diagnostics,
      });
      finalizeError = new Error("uploader-finalize-incomplete");
    } else if (!deferredSettle) {
      if (DEBUG_START_FLOW) {
        console.info("[CloudRecorder][Finalize] Finalization complete", {
          stage,
          settledResults: settledResults.map((result, i) => ({
            index: i,
            status: result.status,
          })),
          screen: screenMeta,
          camera: cameraMeta,
        });
      }
      logDebugEvent("finalize-complete", {
        stage,
        screen: screenMeta,
        camera: cameraMeta,
      });
    }

    if (finalizeError) {
      void emitUploadTelemetry("upload_error", {
        reason: "uploader-finalize-incomplete",
        uploaderType: "cloud_recorder",
      });
      // The server has not closed every upload, so the take stays as it is
      // for Retry and resume: stores, journals, session and project.
      const released = await releaseLocalCopy("finalize-error", "finalize-error");
      if (released === false) {
        await exportLocalRecovery("finalize-error");
        return;
      }
      const awaiting = released === "await";
      emitRecordingOutcome("unrecoverable", {
        reason: "uploader-finalize-incomplete",
      });
      // Nothing uploaded: drop the empty project and stub media, as for any
      // other take that never uploaded.
      if (
        !awaiting &&
        (screenMeta?.offset || 0) === 0 &&
        (cameraMeta?.offset || 0) === 0
      ) {
        await cleanupIfEmptyUploads("finalize-empty");
      }
      const recoverySaved = await exportLocalRecovery("finalize-error");
      // Unsaved and unconfirmed chunks stay, and the take stays recoverable.
      const keepLocal =
        !awaiting && !recoverySaved && (await localChunksPresent());
      if (
        !awaiting &&
        !keepLocal &&
        !(await idbClearBlocked(storageBackends.screen, "screen"))
      ) {
        await chunksStore
          .clear()
          .catch((e) =>
            console.warn(
              "[CloudRecorder] chunksStore.clear failed (finalize-error):",
              e
            )
          );
      }
      await (awaiting
        ? handOffToConfirm("failed")
        : keepLocal
          ? finalizeRecorderSession("finalize-failed", { keepOpfsSession: true })
          : finalizeRecorderSession("failed"));
      if (!awaiting && !keepLocal) {
        await clearAudioChunkStore("finalize-error");
        await clearCameraChunkStore("finalize-error");
      }
      await clearLocalScreenPlaybackOffer("finalize-error");
      sendRecordingError(
        recoverySaved
          ? "Upload failed to finalize. A recovery copy was downloaded."
          : "Upload failed to finalize."
      );
      return;
    }

    // uploadMeta was copied before the drain and finalize, so a short take can
    // read 0 there with its bytes already on Bunny. The live offset only grows.
    const hasAnyScreenData =
      Math.max(
        uploadMeta.screen?.offset || 0,
        screenUploader.current?.offset || 0
      ) > 0;
    const hasAnyCameraData =
      Math.max(
        uploadMeta.camera?.offset || 0,
        cameraUploader.current?.offset || 0
      ) > 0;
    const hasValidScreen =
      hasAnyScreenData &&
      uploadMeta.screen?.mediaId &&
      uploadMeta.screen?.videoId;
    const hasValidCamera =
      hasAnyCameraData &&
      uploadMeta.camera?.mediaId &&
      uploadMeta.camera?.videoId;

    const screenDuration = durations.screen || 0;
    const cameraDuration = durations.camera || 0;
    const fallbackSeconds = durations.fallbackMs
      ? durations.fallbackMs / 1000
      : 0;
    const effectiveScreenDuration =
      screenDuration < MIN_DURATION_SECONDS && fallbackSeconds > 0
        ? fallbackSeconds
        : screenDuration;
    const effectiveCameraDuration =
      cameraDuration < MIN_DURATION_SECONDS && fallbackSeconds > 0
        ? fallbackSeconds
        : cameraDuration;

    const audioDuration = durations.audio || 0;
    const effectiveAudioDuration =
      audioDuration < MIN_DURATION_SECONDS && fallbackSeconds > 0
        ? fallbackSeconds
        : audioDuration;

    const usedDurations = {
      screen: effectiveScreenDuration || screenDuration,
      camera: effectiveCameraDuration || cameraDuration,
      audio: effectiveAudioDuration || audioDuration,
    };
    if (hasValidScreen && effectiveScreenDuration > 5) {
      const screenOffset = uploadMeta.screen?.offset || 0;
      const minExpectedSize = effectiveScreenDuration * 50000;
      if (screenOffset < minExpectedSize) {
        console.warn(
          `⚠️ Screen upload size (${screenOffset} bytes) seems small for ${effectiveScreenDuration}s recording. Expected at least ${minExpectedSize} bytes.`
        );
      }
    }

    if (!hasValidScreen && !hasValidCamera) {
      const screenStatus = uploadMeta.screen?.status || "none";
      const cameraStatus = uploadMeta.camera?.status || "none";
      const screenOffset = uploadMeta.screen?.offset || 0;
      const cameraOffset = uploadMeta.camera?.offset || 0;
      const screenError = uploadMeta.screen?.error || "none";
      const cameraError = uploadMeta.camera?.error || "none";
      // Bytes on Bunny but not "completed" status: proceed with a warning.
      if (hasAnyScreenData || hasAnyCameraData) {
        console.warn(
          "Uploads have data but were not marked completed. Proceeding with scene creation.",
          { screenStatus, cameraStatus, screenOffset, cameraOffset }
        );
      } else {
        // No session and no stream: capture never began (picker dismissed or
        // unanswered), so this is a cancel, not a failed upload.
        const captureNeverStarted =
          !recorderSession.current &&
          !screenStream.current &&
          !cameraStream.current;
        if (
          !captureNeverStarted &&
          (await releaseLocalCopy("no-upload", "no-upload")) !== true
        ) {
          await markFinalizeFailure(
            buildFinalizeDiagnostics({
              stage,
              settledResults,
              rejectedResults,
              incompleteUploaders,
              reason: "no-upload",
            })
          );
          await exportLocalRecovery("no-upload");
          return;
        }
        await cleanupIfEmptyUploads("no-upload");
        await exportLocalRecovery("no-upload");
        await chunksStore
          .clear()
          .catch((e) =>
            console.warn(
              "[CloudRecorder] chunksStore.clear failed (no-upload):",
              e
            )
          );
        emitRecordingOutcome("abandoned", {
          reason: captureNeverStarted ? "no-stream" : "no-upload",
        });
        await finalizeRecorderSession("failed");
        await clearAudioChunkStore("no-upload");
        await clearCameraChunkStore("no-upload");
        await clearLocalScreenPlaybackOffer("no-upload");
        if (captureNeverStarted) {
          // A failed acquire already said why; this stop is the teardown after it.
          if (!startErrorSentRef.current) {
            sendRecordingError(
              "Recording cancelled: no capture stream was acquired.",
              true
            );
          }
          return;
        }
        sendRecordingError(
          `No media was successfully uploaded. Screen: ${screenStatus} (${screenOffset} bytes, error: ${screenError}), Camera: ${cameraStatus} (${cameraOffset} bytes, error: ${cameraError})`
        );
        return;
      }
    }

    const audioBlob = await buildAudioBlobFromDurableStore();

    // Starts ahead of the scene POST: the POST releases the editor and
    // nothing refetches the scene after, so a mic attached later only shows
    // up if the user reloads. Sending the media id in the payload avoids that.
    //
    // Not at the drain (chunks are complete by then): the no-upload check
    // above can still abandon the take, and nothing sweeps an unreferenced
    // Bunny Storage upload, so starting earlier would strand a file for a
    // recording that was never saved.
    //
    // Ahead of the silence check on purpose: isAudioSilent decodes a sample on
    // this thread, so it overlaps the in-flight POST; the other order adds the wait.
    const stopAudio = stopAudioVerdict.current || currentStopAudioVerdict();
    const willUploadMic = Boolean(stopAudio.separated && stopAudio.micRecorded);
    let micUploadPromise = null;
    let micUploadFlag = null;
    // What became of the mic, once per take, to prod. The take is still active
    // on the first stop; a Retry after a failed finalize is not.
    const micOutcome = (result, reason = null, mediaId = null) => {
      const fields = micOutcomeFields({
        result,
        reason,
        mediaId,
        willUploadMic,
        separated: stopAudio.separated,
        micRecorded: stopAudio.micRecorded,
        bytes: audioBlob?.size,
        ms: micUploadFlag ? Date.now() - micUploadFlag.at : null,
      });
      if (recorderSession.current?.startedAt) {
        logForensicEvent("mic-outcome", fields);
      } else {
        void emitUploadTelemetry("recording_forensic_event", {
          name: "mic-outcome",
          ...fields,
        });
      }
    };
    if (willUploadMic) {
      // Claimed before the scene POST: createSceneOrHandleMultiMode sends
      // editor-ready, and the BG starts discarding this document on arrival,
      // so a flag set afterwards is never seen.
      // The budget rides along so the BG discard and the recovery scan hold
      // off for as long as this upload may run.
      micUploadFlag = {
        at: Date.now(),
        sceneId: uploadMeta.sceneId,
        takeId: currentTakeFrameId(),
        budgetMs: micUploadBudgetMs(audioBlob?.size),
      };
      micUploadFlagKeyRef.current = micUploadFlagKey(micUploadFlag);
      await chrome.storage.local.set({
        [micUploadFlagKeyRef.current]: micUploadFlag,
      });
      // Marker first, cleared on success, so a tab dying mid-upload leaves the
      // launch scan something to find. Gated on the recorder, not the store:
      // the store exists on every take, so a mic-off one overwrote real markers.
      await setPendingMicRecovery({
        projectId,
        sceneId: uploadMeta.sceneId,
        duration: usedDurations.audio || null,
        mimeType: trackContainers.audio || "audio/webm",
        // Audio goes to OPFS where supported, so the scan needs both to
        // reopen the same store rather than an empty one.
        sessionId: storageOpfsSessionId,
        // Chunks are tagged with the recorder session, which differs from the
        // store's id when the stores were opened before this take's session.
        chunkTagId: recorderSession.current?.id || recordingSessionId.current || null,
        backend: storageBackends.audio || "idb",
        // So a recovered mic still queues captions against the right video
        // track, which the scene POST could not name.
        targetMediaId:
          uploadMeta.screen?.mediaId || uploadMeta.camera?.mediaId || null,
      });
      micRecoveryPending.current = true;
      micUploadPromise = (async () => {
        const { screenityToken } = await chrome.storage.local.get([
          "screenityToken",
        ]);
        // The blob above already holds every chunk and uploadMicToStorage
        // re-wraps whatever it's handed, so pass it instead of reading the
        // store again. Empty means the store gave nothing back; fall back to
        // its own read for a memory-only take.
        const chunks =
          audioBlob && audioBlob.size > 0
            ? [audioBlob]
            : await collectMicChunks(audioChunksStore);
        if (!chunks.length) return { ok: false, reason: "no-chunks" };
        return uploadMicToStorage({
          chunks,
          mimeType: trackContainers.audio || "audio/webm",
          sceneId: uploadMeta.sceneId,
          projectId,
          duration: usedDurations.audio || null,
          token: screenityToken,
        });
      })().catch((err) => ({
        ok: false,
        reason: err?.message || String(err),
      }));
    }

    const silent = audioBlob
      ? await safeIsAudioSilent(
          // The duration sizes the decode: the blob's size cannot (Opus is VBR).
          (blob) =>
            isAudioSilent(blob, SILENCE_THRESHOLD, {
              durationSeconds: usedDurations.audio || null,
            }),
          audioBlob,
          (err) =>
            diagForward("audio-silence-decode-failed", {
              reason: err?.message || String(err),
              bytes: audioBlob.size,
            })
        )
      : true;

    // Claimed before the record exists, so a page mounting now never sees
    // this take's scene as an orphan.
    if (!pendingSceneClaimsRef.current.has(uploadMeta.sceneId)) {
      const claim = claimPendingScene(uploadMeta.sceneId);
      pendingSceneClaimsRef.current.set(uploadMeta.sceneId, claim);
      stopScope.sceneId = uploadMeta.sceneId;
      await waitForPendingSceneClaim(claim);
    }
    await upsertPendingScene(uploadMeta.sceneId, {
      projectId,
      screenMediaId: uploadMeta.screen?.mediaId || null,
      cameraMediaId: uploadMeta.camera?.mediaId || null,
      audioMediaId: null,
      status: "ready",
    });
    await setPipelineState("scene-ready", {
      projectId,
      sceneId: uploadMeta.sceneId,
    });
    logDebugEvent("scene-ready", {
      projectId,
      sceneId: uploadMeta.sceneId,
    });

    if (chunksPurgedDuringRecordingRef.current) {
      void emitUploadTelemetry("upload_local_chunks_purged", {
        screenChunksPurged: screenChunksPurgedCountRef.current,
        cameraChunksPurged: cameraChunksPurgedCountRef.current,
        bytesFreed: chunksPurgedBytesRef.current,
        safetyWindowBytes: CHUNK_PURGE_SAFETY_WINDOW_BYTES,
        reason: purgeModeRef.current,
      });
    }

    localScreenPlaybackOfferRef.current =
      await registerLocalScreenPlaybackOffer({
        projectId,
        sceneId: uploadMeta.sceneId,
        uploadMeta,
      });

    chrome.storage.local.set({ uploadMeta });

    isInit.current = false;

    const finishTake = async ({ deferred = false, complete = true } = {}) => {
      // The local copy is all a failed close can be recovered from.
      if (
        !canReapLocalCopy({
          deferred,
          settled: deferredSettle?.isSettled?.() === true,
          complete,
        })
      ) {
        console.warn("[CloudRecorder] close not settled; keeping local copy");
        return;
      }
      // Nothing leaves disk here. The uploads closed, which is not the same as
      // Bunny having the video, so the stores wait for a confirming check (the
      // service worker's alarm) or the user discarding the take.
      if (localScreenPlaybackOfferRef.current?.offerId) {
        console.info(
          "[CloudRecorder] Retaining local screen chunks for editor local-first playback",
          {
            offerId: localScreenPlaybackOfferRef.current.offerId,
            projectId,
            sceneId: uploadMeta.sceneId,
            chunkCount: localScreenPlaybackOfferRef.current.chunkCount || 0,
          }
        );
      }
      if (micRecoveryPending.current) {
        console.info(
          "[CloudRecorder] retaining mic chunks for recovery; upload did not attach"
        );
      }
      await setPipelineState("completed", {
        projectId,
        sceneId: uploadMeta.sceneId,
      });
      emitRecordingOutcome("completed", {
        projectId,
        sceneId: uploadMeta.sceneId,
        mediaId:
          uploadMeta.screen?.mediaId || uploadMeta.camera?.mediaId || null,
      });
      // The scene exists; a failed hand-off is not a save failure. The session
      // keeps its earlier recoverable status, so the resume pass reconciles it.
      try {
        await handOffToConfirm("completed");
      } catch (err) {
        diagForward("handoff-failed", {
          reason: err?.message || String(err),
        });
      }
      void emitUploadTelemetry("upload_complete_client", {
        projectId,
        sceneId: uploadMeta.sceneId,
        uploaderType: "cloud_recorder",
        mediaId:
          uploadMeta.screen?.mediaId || uploadMeta.camera?.mediaId || null,
      });

      // Flush any pending telemetry IPCs to BG so events landed by
      // the previous emit calls don't get torn off by window.close()
      // below. 1.5s hard cap.
      await flushInflightTelemetry();
      if (deferred) {
        chrome.runtime.sendMessage({
          type: "video-ready",
          uploadMeta,
          recordingAttemptId: takeAttemptId,
        });
      }
      stopFlowRef.current?.tick?.("tab-closing");

      if (!IS_IFRAME_CONTEXT) {
        try {
          window.close();
        } catch {}
      } else {
        window.location.reload();
      }
    };

    const failDeferredFinalize = async ({
      settledResults: results,
      exportCopy,
    }) => {
      const tracks = deferTracks();
      const diagnostics = buildFinalizeDiagnostics({
        stage,
        settledResults: results,
        rejectedResults: results.filter((r) => r.status === "rejected"),
        incompleteUploaders: tracks
          .filter((t) => t.present && t.status !== "completed")
          .map((t) => ({
            uploader: t.track,
            status: t.status || "unknown",
            offset: t.offset,
            error: deferredUploaders[t.track]?.error || null,
            stillClosing: t.stillClosing,
          })),
        reason: "deferred-finalize-incomplete",
      });
      diagnostics.deferred = true;
      diagnostics.retryPlan = planFinalizeRetry(tracks);
      // Set before the modal goes up, so its Retry routes here and not into a
      // second stopRecording that would re-POST the scene.
      deferredFinalizeRef.current = { retry: retryDeferredFinalize };
      await markFinalizeFailure(diagnostics);
      logDebugEvent("finalize-failed", { stage, diagnostics });
      void emitUploadTelemetry("upload_error", {
        reason: "deferred-finalize-incomplete",
        uploaderType: "cloud_recorder",
        projectId,
        sceneId: uploadMeta.sceneId,
      });
      if (exportCopy) await exportLocalRecovery("finalize-error");
    };

    const settleDeferredFinalize = async () => {
      const results = await deferredSettle.promise;
      deferredSettleRef.current = null;
      if (parkedRef.current) {
        // The next recording's start parked this drain. Nothing failed: the
        // bytes and journals are kept and the resume after that Stop closes it.
        stopFlowRef.current?.tick?.("video-uploaders-parked", {
          deferred: true,
        });
        return false;
      }
      if (deferDecision.drain) {
        drainActiveRef.current = false;
        const drained = evaluateFinalizeSettle({
          settledResults: results,
          tracks: deferTracks(),
        });
        if (!drained.complete) {
          await stampSessionProof({ drainAfterStop: false });
        }
      }
      const verdict = evaluateFinalizeSettle({
        settledResults: results,
        tracks: deferTracks(),
      });
      stopFlowRef.current?.tick?.("video-uploaders-finalized", {
        count: results.length,
        rejected: verdict.rejected,
        deferred: true,
        complete: verdict.complete,
      });
      if (verdict.complete) {
        logDebugEvent("finalize-complete", {
          stage,
          deferred: true,
          screen: deferredUploaders.screen?.getMeta?.() || null,
          camera: deferredUploaders.camera?.getMeta?.() || null,
        });
        return true;
      }
      try {
        await failDeferredFinalize({ settledResults: results, exportCopy: true });
      } catch (err) {
        console.warn("[CloudRecorder] deferred finalize failure handling:", err);
      }
      return false;
    };

    const runDeferredRetry = async () => {
      const plan = planFinalizeRetry(deferTracks());
      stopFlowRef.current?.tick?.("deferred-finalize-retry", { plan });
      logDebugEvent("finalize-retry-deferred", { stage, plan });
      const resendTracks = plan
        .filter((p) => p.action === "resend-and-finalize")
        .map((p) => p.track);
      if (GAP_RESEND_ENABLED && resendTracks.length) {
        await resendGapsWithinBudget(resendTracks, {
          maxGapBytes: Number.MAX_SAFE_INTEGER,
        });
      }
      const results = await Promise.allSettled(
        plan
          .filter(
            (p) =>
              p.action === "resend-and-finalize" || p.action === "finalize-only"
          )
          .map((p) => finalizeTrackUpload(p.track, deferredUploaders[p.track]))
      );
      const verdict = evaluateFinalizeSettle({
        settledResults: results,
        tracks: deferTracks(),
      });
      stopFlowRef.current?.tick?.("deferred-finalize-retried", {
        complete: verdict.complete,
        rejected: verdict.rejected,
      });
      if (!verdict.complete) {
        await failDeferredFinalize({ settledResults: results, exportCopy: false });
        return;
      }
      deferredFinalizeRef.current = null;
      if (IS_OFFSCREEN_HOST) {
        chrome.runtime
          .sendMessage({ type: "finalize-recovered" })
          .catch(() => {});
      }
      await finishTake({ deferred: true, complete: true });
    };

    let deferredRetryInFlight = null;
    const retryDeferredFinalize = () => {
      if (!deferredRetryInFlight) {
        deferredRetryInFlight = runDeferredRetry().finally(() => {
          deferredRetryInFlight = null;
        });
      }
      return deferredRetryInFlight;
    };

    // Whether the deferred close of the video uploads completed. The bus file is
    // one of them, and its transcription waits on this.
    let busClosedSettle = null;
    const busClosed = deferredSettle
      ? new Promise((resolve) => {
          busClosedSettle = resolve;
        })
      : null;
    if (!sentLast.current) {
      sentLast.current = true;
      try {
        diagForward("mic-upload-decision", {
          willUploadMic,
          // Both, on purpose: a take where they disagree is the 4.6.9 bug,
          // readable without the file.
          separated: separatedAudio.current,
          separatedInFact: separatedNow(),
          busHasMic: Boolean(busSources.current.mic),
          // Snapshot: the live bus is zeroed by now.
          busHasSystem: Boolean(stopAudio.systemAudioOnScreen),
          micRecordedThisTake: micRecordedThisTake.current,
          hasAudioRecorder: Boolean(audioRecorder.current),
          audioRecorderState: audioRecorder.current?.state || null,
          rawMicTracks: rawMicStream.current?.getAudioTracks?.().length || 0,
          audioStoreReady: audioChunkStoreReadyRef.current,
        });
        if (!willUploadMic && audioBlob?.size > 0) {
          micOutcome(
            "skipped",
            stopAudio.separated ? "mic-not-recorded" : "not-separated"
          );
        }
        // Gives the upload started before the silence check a short window to
        // land, so the scene can be created holding its own voice. Short
        // because the editor waits on this POST; over budget, the scene goes
        // out without the mic and the attach below fills it in, same as
        // before this change.
        let separatedMic = null;
        if (micUploadPromise) {
          // A mic too big to land inside the budget is not waited for: the
          // scene goes out at once and the attach below fills the mic in.
          const raced = skipPreSceneMicRace(audioBlob?.size)
            ? { ok: false, reason: "pre-scene-skipped-large" }
            : await Promise.race([
                micUploadPromise,
                new Promise((r) =>
                  setTimeout(
                    () => r({ ok: false, reason: "pre-scene-budget" }),
                    PRE_SCENE_MIC_UPLOAD_BUDGET_MS
                  )
                ),
              ]);
          if (raced?.ok && raced.mediaId) {
            separatedMic = { mediaId: raced.mediaId, url: raced.url || null };
          }
          diagForward("separated-mic-pre-scene", {
            won: Boolean(separatedMic),
            reason: raced?.reason || null,
          });
        }

        const sceneResult = await createSceneOrHandleMultiMode(
          uploadMeta,
          usedDurations,
          silent,
          separatedMic
        );
        // The mic upload and marker use the minted id; the attach must name
        // the scene the server actually filed the take under.
        const micSceneId = sceneResult?.sceneId || uploadMeta.sceneId;
        // Not awaited so it doesn't extend the post-stop tail. The fetch
        // dispatches synchronously, so it leaves the page even if window.close
        // fires shortly after. Runs after the POST to use the effective scene id.
        // The voice the POST named: the bus file when a mixed take's mic came
        // back, the mic file otherwise. Queueing the mic there would rename the
        // scene's source to it and the result would be dropped as stale.
        void queueStopTranscription({
          silent,
          stopAudio,
          uploadMeta,
          afterClose: busClosed,
          apiBase: API_BASE,
          projectId,
          sceneId: micSceneId,
          log: logDebugEvent,
        });
        if (willUploadMic && micSceneId !== uploadMeta.sceneId) {
          await setPendingMicRecoveryScene(uploadMeta.sceneId, micSceneId);
          diagForward("separated-mic-scene-remapped", {
            from: String(uploadMeta.sceneId).slice(0, 40),
            to: String(micSceneId).slice(0, 40),
          });
        }

        if (!willUploadMic) {
          await clearMicUploadFlag();
        }

        // video-ready makes the BG close this document, so a deferred close
        // sends it from finishTake once the close has settled.
        if (deferredSettle) {
          if (deferDecision.drain && !parkedRef.current) {
            // Before the step flips, so the gate never sees a finalizing take
            // that is not marked as one that only drains.
            drainContextRef.current = {
              projectId,
              sceneId: uploadMeta.sceneId,
            };
            await stampSessionProof({ drainAfterStop: true });
            drainActiveRef.current = true;
          }
          await setPipelineState("finalizing", {
            projectId,
            sceneId: uploadMeta.sceneId,
            details: "after-scene",
          });
        } else {
          chrome.runtime.sendMessage({
          type: "video-ready",
          uploadMeta,
          recordingAttemptId: takeAttemptId,
        });
        }

        // The marker and the upload were both claimed before the POST, so there
        // are only two cases left: the scene already names the mic, or it does
        // not and still needs the attach.
        if (willUploadMic && sceneResult?.micIncluded && separatedMic) {
          micRecoveryPending.current = false;
          micAttachedRef.current = true;
          await clearPendingMicRecovery(uploadMeta.sceneId);
          await clearMicUploadFlag();
          diagForward("separated-mic-in-scene", {
            mediaId: String(separatedMic.mediaId).slice(0, 40),
          });
          micOutcome("attached", "in-scene", separatedMic.mediaId);
          // The POST named the mic as its transcription source, but
          // uploadMeta.audio is still empty on a separated take and
          // handleTranscription reads it.
          if (!silent) {
            uploadMeta.audio = {
              ...(uploadMeta.audio || {}),
              mediaId: separatedMic.mediaId,
              separated: true,
            };
            handleTranscription(uploadMeta, projectId, micSceneId).catch((err) =>
              console.warn(
                "[CloudRecorder] separated handleTranscription failed:",
                err
              )
            );
          }
        } else if (willUploadMic) {
          try {
            const { screenityToken } = await chrome.storage.local.get([
              "screenityToken",
            ]);
            // Budgeted: this sits ahead of pipeline-completed, finalize and
            // window.close, so a stalled several-hundred-MB POST would hold the
            // tab and its capture binding open. Timing out leaves the marker.
            // Waits on the upload already in flight rather than starting a
            // second one.
            const uploaded = await Promise.race([
              micUploadPromise ||
                Promise.resolve({ ok: false, reason: "no-upload-started" }),
              new Promise((r) =>
                setTimeout(
                  () => r({ ok: false, reason: "inline-upload-timeout" }),
                  micUploadBudgetMs(audioBlob?.size)
                )
              ),
            ]);
            // A reused or recovered scene reaches here too, and that is the
            // point: the POST behind it carried no mic id, so this attach is
            // what gives it a voice.
            const result = !uploaded?.ok
              ? { ok: false, reason: `upload-${uploaded?.reason || "unknown"}` }
              : await (async () => {
                  const attached = await attachSceneAudio({
                    projectId,
                    sceneId: micSceneId,
                    audioMediaId: uploaded.mediaId,
                    duration: usedDurations.audio || null,
                    token: screenityToken,
                  });
                  return attached.ok
                    ? {
                        ok: true,
                        mediaId: uploaded.mediaId,
                        attached: attached.attached,
                        reason: attached.reason,
                      }
                    : {
                        ok: false,
                        reason: `attach-${attached.reason}`,
                        mediaId: uploaded.mediaId,
                      };
                })();
            if (result.ok) {
              micRecoveryPending.current = false;
              micAttachedRef.current = true;
              await clearPendingMicRecovery(uploadMeta.sceneId);
              diagForward("separated-mic-attached", {
                mediaId: String(result.mediaId).slice(0, 40),
                attached: result.attached,
                reason: result.reason || null,
              });
              micOutcome("attached", result.reason || "attach", result.mediaId);
              // The scene POST had no transcription source: the mic media did
              // not exist yet, and this path builds no TUS uploader to fill
              // uploadMeta.audio.
              if (!silent && result.mediaId) {
                uploadMeta.audio = {
                  ...(uploadMeta.audio || {}),
                  mediaId: result.mediaId,
                  separated: true,
                };
                handleTranscription(uploadMeta, projectId, micSceneId).catch(
                  (err) =>
                    console.warn(
                      "[CloudRecorder] separated handleTranscription failed:",
                      err
                    )
                );
              }
            } else {
              // Left for the launch scan. The chunks stay on disk.
              console.warn(
                "[CloudRecorder] separated mic upload/attach failed; left for recovery",
                result
              );
              diagForward("separated-mic-deferred", { reason: result.reason });
              // Recover now rather than at the next launch or resume.
              chrome.runtime
                .sendMessage({ type: "mic-recovery-now" })
                .catch(() => {});
              // A separated take that never attaches has no voice anywhere until
              // recovery runs, so it has to reach telemetry.
              void emitUploadTelemetry("upload_error", {
                reason: `separated-mic-${result.reason}`,
                uploaderType: "cloud_recorder",
              });
              micOutcome("failed", result.reason, result.mediaId);
            }
          } catch (micErr) {
            console.warn("[CloudRecorder] separated mic upload threw:", micErr);
            micOutcome("threw", micErr?.name || "error");
          } finally {
            await clearMicUploadFlag();
          }
        }

        if (deferredSettle) {
          const closed = await settleDeferredFinalize();
          busClosedSettle?.(closed);
          if (!closed) return;
        }
        await finishTake({ deferred: Boolean(deferredSettle) });
      } catch (err) {
        busClosedSettle?.(false);
        // The mic upload keeps going after a failed POST, and the BG's
        // recording-error discard waits on this flag. Drop it once the upload
        // has settled, unless a retry of this take has claimed it again.
        micUploadPromise
          ?.finally(async () => {
            const key = micUploadFlagKey(micUploadFlag);
            const { [key]: current } = await chrome.storage.local.get([key]);
            if (current?.at === micUploadFlag?.at) {
              await chrome.storage.local.remove([key]);
            }
          })
          .catch(() => {});
        // Nothing below may clear the local copy while the close is in flight.
        if (deferredSettle) {
          // A close that never settles must not hang the error path.
          await Promise.race([
            deferredSettle.promise.catch(() => {}),
            new Promise((resolve) => setTimeout(resolve, 15000)),
          ]);
        }
        console.error("❌ Failed to create scene:", err);

        // A non-Error throw has no .message.
        const errMsg = String(err?.message ?? err);
        let userMessage = "Failed to save recording: ";
        if (
          errMsg.includes("No data uploaded") ||
          errMsg.includes("offset is 0")
        ) {
          userMessage +=
            "No video data was uploaded. This may be due to network issues. Please check your connection and try again.";
        } else if (errMsg.includes("No media was successfully uploaded")) {
          userMessage +=
            "Upload did not complete successfully. Please check your internet connection and try recording again.";
        } else {
          userMessage += errMsg;
        }

        void emitUploadTelemetry("upload_error", {
          reason: "scene-create-failed",
          message: err?.message || String(err),
          uploaderType: "cloud_recorder",
          projectId,
          sceneId: uploadMeta.sceneId,
        });
        emitRecordingOutcome("unrecoverable", {
          reason: "scene-create-failed",
          message: err?.message || String(err),
          projectId,
          sceneId: uploadMeta.sceneId,
          mediaId:
            uploadMeta.screen?.mediaId || uploadMeta.camera?.mediaId || null,
        });
        // The BG closes this tab on recording-error, so the export goes first (bounded).
        const exportSaved = await Promise.race([
          exportLocalRecovery("scene-error"),
          new Promise((resolve) => setTimeout(() => resolve(false), 8000)),
        ]);
        sendRecordingError(userMessage);

        chrome.storage.local.set({
          failedRecording: {
            uploadMeta,
            durations,
            timestamp: Date.now(),
            error: errMsg,
          },
        });
        await setPipelineState("failed", {
          projectId,
          sceneId: uploadMeta.sceneId,
          status: errMsg,
        });

        // Close anyway to prevent stuck tabs; delay so user sees the error.
        const closeAfterError = async () => {
          // Same flush as the success path; error telemetry is
          // exactly what we DON'T want to lose, so wait for BG writes.
          await flushInflightTelemetry();
          if (!IS_IFRAME_CONTEXT) {
            try {
              window.close();
            } catch {}
          } else if (!supersededTake()) {
            // A reload would kill a newer take in the same tab.
            window.location.reload();
          }
        };
        setTimeout(closeAfterError, 3000);
        const released = await releaseLocalCopy("scene-error", "scene-error");
        if (released === false) return;
        const awaiting = released === "await";
        // Unsaved and unconfirmed chunks stay, and the take stays recoverable.
        const keepLocal =
          !awaiting && !exportSaved && (await localChunksPresent());
        if (
          !awaiting &&
          !keepLocal &&
          !(await idbClearBlocked(storageBackends.screen, "screen"))
        ) {
          await chunksStore
            .clear()
            .catch((e) =>
              console.warn(
                "[CloudRecorder] chunksStore.clear failed (scene-error):",
                e
              )
            );
        }
        try {
          if (!supersededTake()) {
            await chrome.storage.local.set({ sceneIdStatus: "failed" });
          }
        } catch {}
        await (awaiting
          ? handOffToConfirm("failed")
          : keepLocal
            ? finalizeRecorderSession("finalize-failed", { keepOpfsSession: true })
            : finalizeRecorderSession("failed"));
        if (!awaiting && !keepLocal) {
          await clearAudioChunkStore("scene-error");
          await clearCameraChunkStore("scene-error");
        }
        await clearLocalScreenPlaybackOffer("scene-error");
      }
    }
  };

  const attachCloudMicEnded = (rawTrack) => {
    liveMicTrackRef.current = rawTrack;
    rawTrack.addEventListener("ended", () => {
      void handleCloudMicEnded(rawTrack);
    });
  };

  const handleCloudMicEnded = (rawTrack) => {
    if (!isFinishing.current && !sentLast.current) {
      emitMicEndTelemetry(rawTrack, Date.now());
    }
    // This take's mic recorder reads its own bus, so the returned mic goes there.
    const ownBus = () => micBusLive.current && Boolean(micFileBus.current);
    return createMicEndHandler({
      isFinishing: () => isFinishing.current,
      isSent: () => sentLast.current,
      getLiveTrack: () => liveMicTrackRef.current,
      getGeneration: () => micReconnectGen.current,
      now: () => Date.now(),
      micHasOwnBus: ownBus,
      freezeAudioClock: (endedAt) => {
        if (!audioTimer.current.paused && audioTimer.current.start) {
          audioTimer.current.total += endedAt - audioTimer.current.start;
          audioTimer.current.paused = true;
        }
      },
      stopMicRecorder: () => {
        try {
          const st = audioRecorder.current?.state;
          if (st === "recording" || st === "paused") audioRecorder.current.stop();
        } catch {}
      },
      describeTrack: (track, endedAt) => {
        const startMs = screenTimer.current?.start || null;
        const label = String(track?.label || "");
        return {
          fullLabel: label,
          trackLabel: label.slice(0, 80),
          readyState: track?.readyState || null,
          recordingDuration: startMs ? endedAt - startMs : null,
          isLikelyContinuityMic: /\biphone\b/i.test(label),
          audioContextState: aCtx.current?.state ?? null,
          docVisibility:
            typeof document !== "undefined" ? document.visibilityState : null,
        };
      },
      elapsedAt: async (at) => {
        try {
          const st = await chrome.storage.local.get([
            "recordingStartTime",
            "totalPausedMs",
            "pausedAt",
            "paused",
          ]);
          return computeMicDropElapsedMs({
            endedAt: at,
            startedAt: st.recordingStartTime,
            totalPausedMs: st.totalPausedMs,
            pausedAt: st.pausedAt,
            paused: st.paused,
          });
        } catch {
          return null;
        }
      },
      diag: (event, data) => {
        try {
          chrome.runtime.sendMessage({
            type: "diag-forward",
            event,
            data: { ...data, separated: separatedAudio.current },
          });
        } catch {}
      },
      storageSet: (obj) => chrome.storage.local.set(obj),
      getHistory: () => micDropHistory.current,
      setHistory: (h) => {
        micDropHistory.current = h;
      },
      setHandoff: (v) => {
        micDropRef.current = v;
      },
      budget: micReconnectBudget.current,
      getFlagSet: () => micReconnectFlagSet.current,
      setFlagSet: (v) => {
        micReconnectFlagSet.current = v;
      },
      reconnect: async ({ startedAt, previousLabel, isStale }) => {
        const { defaultAudioInput } = await chrome.storage.local.get([
          "defaultAudioInput",
        ]);
        return reconnectCloudMic({
          startedAt,
          deviceId: defaultAudioInput,
          previousLabel,
          sameDevice: (newLabel) =>
            isSameMicDevice({
              deviceId: defaultAudioInput,
              previousLabel,
              newLabel,
            }),
          separated: separatedAudio.current,
          systemOnBus: busSources.current?.system === true,
          ownBus: ownBus(),
          enumerate: () => navigator.mediaDevices.enumerateDevices(),
          queryPermission: () =>
            navigator.permissions.query({ name: "microphone" }),
          isStale,
          // The mic file's own bus gets the same raw capture the take began with.
          acquireExact: () =>
            acquireExactMic(
              defaultAudioInput,
              undefined,
              ownBus() ? RAW_MIC_PROCESSING : null
            ),
          wire: (stream, newTrack) => {
            if (ownBus()) {
              // Same gain, same destination, same recorder: the gap is silence
              // in the one mic file. The take adopts the stream so Restart,
              // the probes and the stop report see the live mic.
              if (
                !wireMicBusTrack({
                  ctx: aCtx.current,
                  bus: micFileBus.current,
                  track: newTrack,
                })
              ) {
                return false;
              }
              const dead = rawMicStream.current;
              rawMicStream.current = stream;
              if (dead && dead !== stream) stopReconnectedMic(dead);
              try {
                sourceProbes.current.mic?.retarget?.(newTrack);
              } catch {}
              try {
                micGapDetector.current?.retarget?.(newTrack);
              } catch {}
              attachCloudMicEnded(newTrack);
              return true;
            }
            if (!connectMicToBus(newTrack)) return false;
            try {
              const probe = addMicBackProbe(
                micBackProbes.current,
                audioInputGain.current,
                (node) => createNodeProbe(aCtx.current, node)
              );
              // The 500 ms probe timer samples everything in sourceProbes.
              if (probe) {
                sourceProbes.current[`micBack${micBackProbes.current.length}`] =
                  probe;
              }
            } catch {}
            // Own ref: the mic recorder keeps the original (dead) stream. Cleanup stops
            // this one; setMic mutes through the bus gain.
            releaseReconnectedMic();
            reconnectedMicStream.current = stream;
            // A mixed take adopts it so a later Restart sees a live mic. A separate-mic
            // take keeps its recorder's stream: the voice is on the bus, adopting would
            // double it.
            if (!separatedAudio.current) rawMicStream.current = stream;
            attachCloudMicEnded(newTrack);
            return true;
          },
        });
      },
      afterReturn: async () => {
        try {
          const { micActive } = await chrome.storage.local.get(["micActive"]);
          if (micActive !== false) return;
          if (ownBus()) {
            applyBusMicMute({
              gain: micFileBus.current.gain,
              stream: rawMicStream.current,
              active: false,
            });
          } else {
            applyReconnectedMicMute(false);
          }
        } catch {}
      },
      stop: (reason) => stopRecording(true, reason),
    })(rawTrack);
  };

  const connectMicToBus = (newTrack) => {
    if (!aCtx.current || !destination.current) return false;
    try {
      busSourceNodes.current.mic?.disconnect();
    } catch {}
    try {
      const micSource = aCtx.current.createMediaStreamSource(
        new MediaStream([newTrack])
      );
      if (!audioInputGain.current) {
        audioInputGain.current = aCtx.current.createGain();
        audioInputGain.current.connect(destination.current);
        if (busTap.current) audioInputGain.current.connect(busTap.current);
      }
      audioInputGain.current.gain.value =
        pendingMicIntent.current === false ? 0 : 1;
      micSource.connect(audioInputGain.current);
      busSourceNodes.current.mic = micSource;
      busSources.current.mic = true;
    } catch {
      return false;
    }
    return true;
  };

  const clearMicReconnectFlag = () =>
    clearReconnectFlag({
      getFlagSet: () => micReconnectFlagSet.current,
      setFlagSet: (v) => {
        micReconnectFlagSet.current = v;
      },
      storageSet: (o) => chrome.storage.local.set(o),
    });

  // The one place that rebuilds the mic after its track died (Restart, start of a take).
  const ensureLiveMic = ({ atStart = false } = {}) =>
    ensureLiveMicImpl({
      atStart,
      getRawTrack: () => rawMicStream.current?.getAudioTracks?.()[0] || null,
      isSeparated: () => separatedAudio.current,
      teardown: () => {
        releaseReconnectedMic();
        try {
          busSourceNodes.current.mic?.disconnect();
        } catch {}
        busSourceNodes.current.mic = null;
        busSources.current.mic = false;
        try {
          audioInputGain.current?.disconnect();
        } catch {}
        audioInputGain.current = null;
      },
      acquire: async (separated) => {
        const { defaultAudioInput } = await chrome.storage.local.get([
          "defaultAudioInput",
        ]);
        return acquireExactMic(
          defaultAudioInput,
          undefined,
          separated ? RAW_MIC_PROCESSING : null
        );
      },
      setRaw: (stream) => {
        rawMicStream.current = stream;
      },
      useOnBus: (stream, track) => {
        if (!connectMicToBus(track)) return false;
        reconnectedMicStream.current = stream;
        return true;
      },
      useOnMicBus: (track) => {
        if (!micFileBus.current) return;
        wireMicBusTrack({ ctx: aCtx.current, bus: micFileBus.current, track });
      },
      muteIfOff: async (stream) => {
        const { micActive } = await chrome.storage.local.get(["micActive"]);
        if (micFileBus.current) {
          applyBusMicMute({
            gain: micFileBus.current.gain,
            stream,
            active: micActive !== false,
          });
          return;
        }
        if (micActive === false) {
          stream.getAudioTracks().forEach((t) => {
            t.enabled = false;
          });
        }
      },
      watch: (track) => attachCloudMicEnded(track),
      onLost: () => {
        teardownMicFileBus(micFileBus.current);
        micFileBus.current = null;
        micBusLive.current = false;
        if (separatedAudio.current) {
          separatedAudio.current = false;
          diagForward("separated-fallback-restart-dead-mic", {});
        }
      },
      persistOff: () => {
        chrome.storage.local.set({ micActive: false }).catch(() => {});
      },
    });

  const releaseReconnectedMic = () => {
    stopReconnectedMic(reconnectedMicStream.current);
    reconnectedMicStream.current = null;
  };

  const applyReconnectedMicMute = (active) => {
    applyBusMicMute({
      gain: audioInputGain.current,
      stream: reconnectedMicStream.current,
      active,
    });
  };

  const startAudioStream = (id, { separatedMic = false } = {}) =>
    acquireMicStream(id, {
      toastOnBlocked: true,
      separatedMic,
      logger: { warn: console.warn },
    });

  const getVideoStreamWithFallback = (constraints, deviceId) =>
    timedAcquire("camera", () =>
      getVideoStreamWithFallbackUntimed(constraints, deviceId)
    );

  const getVideoStreamWithFallbackUntimed = async (constraints, deviceId) => {
    if (!deviceId || deviceId === "none") {
      return navigator.mediaDevices.getUserMedia(constraints);
    }
    const { defaultVideoInputLabel, videoinput } =
      await chrome.storage.local.get(["defaultVideoInputLabel", "videoinput"]);
    const desiredLabel =
      defaultVideoInputLabel ||
      videoinput?.find((device) => device.deviceId === deviceId)?.label ||
      "";

    return getUserMediaWithFallback({
      constraints,
      fallbacks:
        deviceId && desiredLabel
          ? [
              {
                kind: "videoinput",
                desiredDeviceId: deviceId,
                desiredLabel,
                onResolved: (resolvedId) => {
                  chrome.storage.local.set({
                    defaultVideoInput: resolvedId,
                    defaultVideoInputLabel: desiredLabel,
                  });
                },
              },
            ]
          : [],
    });
  };

  const isUserCaptureCancel = (err) => {
    const name = err?.name || "";
    const message = (err?.message || "").toLowerCase();
    // AbortError is NOT a cancel: the spec uses it for "failed to start capture
    // for a reason other than denial", which we were swallowing as cancel-modal.
    return (
      name === "NotAllowedError" ||
      message.includes("cancel") ||
      message.includes("permission denied")
    );
  };

  // Camera is acquired before screen on the dual-track path, so a
  // screen failure leaves the camera LED on until GC. Call before any
  // early-return-after-screen-fail. Free acquires screen first.
  const stopRegionStreams = () => {
    stopCameraStreamIfAlive();
    try {
      screenStream.current?.getTracks?.().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
    } catch {}
  };

  const stopCameraStreamIfAlive = () => {
    const cs = cameraStream.current;
    if (!cs) return;
    try {
      cs.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {}
      });
    } catch {}
    cameraStream.current = null;
  };

  const startStream = async (
    data,
    id,
    permissions,
    permissions2,
    streamOpts = {}
  ) => {
    startupStageRef.current = null;
    startStageLog.current.reset();
    startupCaptureStartedAtRef.current = Date.now();
    startErrorSentRef.current = false;
    startupClickLookupRef.current = chrome.storage.local.get(["startFlowTrace"])
      .then(({ startFlowTrace }) => startFlowTrace?.attemptId || null)
      .catch(() => null);
    const canCaptureSourceAudio = streamOpts.canRequestAudioTrack !== false;
    const useDisplayMedia = !!streamOpts.useDisplayMedia;
    // "announced" means the re-pick toast already said it, so the post-start
    // toast stays quiet.
    let captureAudioDropped = false;
    resetRecordingSignals();
    const reportCaptureAudioUnavailable = (err, path) => {
      noteRecordingSignals({ captureAudioDropped: true });
      console.warn("[CloudRecorder] capture audio source failed", path, err);
      try {
        chrome.runtime.sendMessage({
          type: "diag-forward",
          event: "cloudrecorder-capture-audio-unavailable",
          data: {
            path,
            isTab: Boolean(isTab.current),
            error: String(err?.name || err).slice(0, 80),
            message: String(err?.message || "").slice(0, 120),
          },
        });
      } catch {}
    };
    // How long the picker was up before a failure. Separates an instant reject
    // from one that lands after the user picked.
    const streamStartedAt = Date.now();
    // Only the screen branch supersamples; clear it so a later take can't
    // inherit a previous recording's value.
    captureCapRef.current = null;
    encodeCapRef.current = null;
    screenFpsRef.current = 30;
    void policyTake.current.reset();
    if (await refuseOverHeldIdbTake()) return;
    // Same for the reported surface: unknown until this attempt's
    // stream is up, and a camera take never sets one.
    await setCapturedSurface(null);
    await setCapturedRegion(false);
    // Set again once this Start has its project. A stamp left by an earlier
    // Start must not let a countdown cancel here discard that project.
    await chrome.storage.local.set({ startCreatedProjectId: null });
    const prewarmedStream = streamOpts.prewarmedStream || null;
    const { width = 1920, height = 1080 } = getResolutionForQuality() || {};

    const fps = 30;

    const { instantMode: instant } = await chrome.storage.local.get([
      "instantMode",
    ]);
    instantMode.current = instant || false;

    recordingType.current = data.recordingType || "screen";
    // Snapshot audio intent from BG's startStreaming payload. Reading
    // micActive from storage later races with ContentState's fresh-state
    // auto-default in the content script, which can flip an explicit
    // false back to true. BG reads these before that race window.
    audioIntent.current = {
      micActive: data.micActive === true,
      systemAudio: data.systemAudio === true,
    };

    try {
      const { cameraActive } = await chrome.storage.local.get(["cameraActive"]);
      const shouldUseCamera = cameraActive === true && !instantMode.current;

      if (data.recordingType === "camera") {
        // Honor the user's selected camera (defaultVideoInput); the bare
        // constraints above have no deviceId and would silently grab the
        // system-default camera. Mirrors the region/screen+camera paths.
        const { defaultVideoInput } = await chrome.storage.local.get([
          "defaultVideoInput",
        ]);
        const cameraConstraints = {
          audio: false,
          video: {
            ...(defaultVideoInput && defaultVideoInput !== "none"
              ? { deviceId: { exact: defaultVideoInput } }
              : {}),
            width: { ideal: width },
            height: { ideal: height },
            frameRate: { ideal: fps },
          },
        };
        try {
          cameraStream.current = await getVideoStreamWithFallback(
            cameraConstraints,
            defaultVideoInput
          );
          bindCameraTrack(cameraStream.current?.getVideoTracks?.()[0]);
        } catch (err) {
          console.warn("⚠️ Failed to access camera stream:", err);
          cameraStream.current = null;
          // Nothing else can record; fail now, not after the start poll times out.
          await chrome.storage.local.set({ cameraActive: false });
          {
          const cameraFailure = cameraOnlyFailure(err);
          sendRecordingError(cameraFailure.message, false, cameraFailure.code);
        }
          return;
        }
      } else if (
        (data.recordingType === "region" || regionRef.current) &&
        IS_IFRAME_CONTEXT
      ) {
        // Key off regionRef.current (set on the crop-target postMessage), not
        // the raceable recordingType, so region uses preferCurrentTab + cropTo.
        try {
          const constraints = {
            preferCurrentTab: true,
            // Crop target is tied to this tab's DOM; surface switching breaks it.
            surfaceSwitching: "exclude",
            video: {
              width: { max: 2560 },
              height: { max: 1440 },
              frameRate: { ideal: fps, max: fps },
            },
            audio: data.systemAudio,
          };
          void traceStep("pickerRequested");
          const stream = await timedAcquire("screen-region-gdm", () =>
            acquireDisplayMediaWithFocusRetry({
              getDisplayMedia: (c) => navigator.mediaDevices.getDisplayMedia(c),
              constraints,
              onReactivate: () =>
                chrome.runtime.sendMessage({ type: "activate-recorder-tab" }),
            })
          );
          screenStream.current = stream;
          regionRef.current = true;
          if (!screenStream.current?.getVideoTracks?.().length) {
            sendRecordingError(
              "Failed to access region stream: no video track."
            );
            return;
          }

          playTabAudio();

          // Report what was cropped, not the crop. preferCurrentTab
          // makes this browser unless the user switched panes.
          await reportScreenSurface();

          bindScreenTrack(screenStream.current.getVideoTracks()[0]);
        } catch (err) {
          if (isUserCaptureCancel(err)) {
            sendRecordingError(
              `User cancelled stream selection [region-iframe gDM ${
                err?.name || "?"
              }]`,
              true
            );
            return;
          }
          sendRecordingError("Failed to access region stream: " + err.message);
          return;
        }

        if (shouldUseCamera) {
          const { defaultVideoInput } = await chrome.storage.local.get([
            "defaultVideoInput",
          ]);

          const cameraConstraints = {
            video: {
              ...(defaultVideoInput && defaultVideoInput !== "none"
                ? { deviceId: { exact: defaultVideoInput } }
                : {}),
              width: { ideal: width },
              height: { ideal: height },
              frameRate: { ideal: fps },
            },
            audio: false,
          };

          try {
            cameraStream.current = await getVideoStreamWithFallback(
              cameraConstraints,
              defaultVideoInput
            );
            bindCameraTrack(cameraStream.current?.getVideoTracks?.()[0]);
          } catch (err) {
            console.warn(
              "⚠️ Camera permission denied; continuing without camera:",
              err
            );
            cameraStream.current = null;

            await chrome.storage.local.set({ cameraActive: false });

            if (data.recordingType === "camera") {
              {
          const cameraFailure = cameraOnlyFailure(err);
          sendRecordingError(cameraFailure.message, false, cameraFailure.code);
        }
              return;
            }
          }
        }

        try {
          if (target.current) {
            const track = screenStream.current.getVideoTracks()[0];
            await track.cropTo(target.current);
            await setCapturedRegion(true);
          } else {
            stopRegionStreams();
            sendRecordingError(
              "No crop target set for region capture. Please select a region."
            );
            return;
          }
        } catch (err) {
          stopRegionStreams();
          sendRecordingError("Failed to crop region stream: " + err.message);
          return;
        }
      } else {
        // tab capture defaults to 1920x1080 and pillarboxes narrower tabs,
        // so probe the tab's real viewport and lock min/max to its aspect
        // (offscreen host has to proxy via "get-tab-viewport" since it
        // can't call chrome.scripting directly)
        let videoMaxW = null;
        let videoMaxH = null;
        if (isTab.current && recordingTabId.current) {
          let viewport = null;
          try {
            if (IS_OFFSCREEN_HOST) {
              const response = await chrome.runtime
                .sendMessage({
                  type: "get-tab-viewport",
                  tabId: recordingTabId.current,
                })
                .catch(() => null);
              if (response?.ok && response.width > 0 && response.height > 0) {
                viewport = { width: response.width, height: response.height };
              }
            } else {
              const results = await chrome.scripting.executeScript({
                target: { tabId: recordingTabId.current },
                func: () => ({
                  w: Math.round(
                    window.innerWidth * (window.devicePixelRatio || 1)
                  ),
                  h: Math.round(
                    window.innerHeight * (window.devicePixelRatio || 1)
                  ),
                }),
              });
              const r = results?.[0]?.result;
              if (r && r.w > 0 && r.h > 0) {
                viewport = { width: r.w, height: r.h };
              }
            }
          } catch {}
          if (viewport) {
            const tabW = viewport.width;
            const tabH = viewport.height;
            // cap to the quality limit while keeping the tab's aspect ratio.
            // chrome won't upscale, so smaller tabs resolve to native size.
            const fitScale = Math.min(width / tabW, height / tabH, 1);
            videoMaxW = Math.max(2, Math.round(tabW * fitScale));
            videoMaxH = Math.max(2, Math.round(tabH * fitScale));
            if (videoMaxW % 2) videoMaxW -= 1;
            if (videoMaxH % 2) videoMaxH -= 1;
          }
        }

        const videoConstraints = {
          chromeMediaSource: isTab.current ? "tab" : "desktop",
          chromeMediaSourceId: id,
          maxFrameRate: fps,
        };
        if (videoMaxW && videoMaxH) {
          videoConstraints.maxWidth = videoMaxW;
          videoConstraints.maxHeight = videoMaxH;
          videoConstraints.minWidth = videoMaxW;
          videoConstraints.minHeight = videoMaxH;
        } else if (!isTab.current) {
          videoConstraints.maxWidth = width;
          videoConstraints.maxHeight = height;
        }

        const desktopConstraints = {
          audio: canCaptureSourceAudio
            ? {
                mandatory: {
                  chromeMediaSource: isTab.current ? "tab" : "desktop",
                  chromeMediaSourceId: id,
                },
              }
            : false,
          video: {
            mandatory: { ...videoConstraints },
          },
        };

        try {
          if (prewarmedStream) {
            console.log("[CloudRecorder] using prewarmed tab MediaStream", {
              videoTracks: prewarmedStream.getVideoTracks().length,
              audioTracks: prewarmedStream.getAudioTracks().length,
            });
            screenStream.current = prewarmedStream;
            if (typeof window !== "undefined") {
              window.__screenityPrewarmedTabStream = null;
            }
          } else if (useDisplayMedia) {
            // Alias to avoid TDZ with the later `const {width, height}` destructuring.
            const targetFps = fps;
            const targetWidth = width;
            const targetHeight = height;
            const isTabModeRequest =
              data.recordingType === "region" || isTab.current;
            const { disableSurfaceSwitching } = await chrome.storage.local.get([
              "disableSurfaceSwitching",
            ]);
            // Supersample against the fixed 1920x1080 encode size, not the tier.
            // Region is excluded because it crops instead of downscaling. The
            // kill-switch restores the tier, not the encode cap, to keep 1440p.
            const isRegionRequest = data.recordingType === "region";
            // Above 1080p only with cloud4kRecording on and the hardware probe
            // passed; region stays at 1080p.
            // Smoother motion tries the 60 fps tiers first; 60 is requested only if one passed.
            const smootherStored = await chrome.storage.local.get([
              "smootherMotion",
              "fpsValue",
              "adaptivePolicy",
              "adaptivePolicyThresholds",
              "adaptivePolicyAt",
              "adaptivePolicyHistory",
              "qualityValue",
            ]);
            const smootherMotion = smootherMotionActive(smootherStored);
            // Adaptive policy: start rung from the cached sustained result and device
            // history. Flag off (default): plan.enabled is false, nothing below changes.
            try {
              const policyStored = smootherStored;
              const plan = planStart({
                stored: policyStored,
                ls: localStorage,
                ceilingQuality: policyStored.qualityValue,
              });
              policyTake.current.setPlan(plan);
            } catch {}
            const baseEncodeCap = isRegionRequest
              ? CAP_1080P
              : await loadCloudEncodeCapForClick({
                  smootherMotion,
                  trackFps: smootherMotion ? 60 : targetFps,
                });
            const encodeCap = capEncodeForPlan(
              baseEncodeCap,
              policyTake.current.plan()
            );
            encodeCapRef.current = encodeCap;
            const captureFps = requestedScreenFps(encodeCap, {
              isRegion: isRegionRequest,
            });
            const highRes = encodeCap.width > CAP_1080P.width;
            // The 60 fps speed test only measured the encode box, so capture 1:1
            // against it rather than supersampling to a size never measured.
            const captureOneToOne = highRes || captureFps > 30;
            const screenCap =
              isRegionRequest || (await isOversampleDisabled())
                ? null
                : computeCaptureCap(encodeCap.width, encodeCap.height);
            const cloudCap =
              captureFps > 30
                ? {
                    width: encodeCap.width,
                    height: encodeCap.height,
                    oversampled: false,
                  }
                : screenCap || {
                    width: targetWidth,
                    height: targetHeight,
                    oversampled: false,
                  };
            // A 2x supersample of a larger box does not fit, so highRes captures
            // 1:1 against it (max-only constraint, as in the supersample path).
            cloudCap.highRes = captureOneToOne;
            captureCapRef.current = cloudCap;
            const displayConstraints = {
              audio: data.systemAudio ? true : false,
              video: {
                frameRate: { ideal: captureFps, max: captureFps },
                // Not oversampling (region, or the kill-switch): keep the tier as
                // `ideal` so those requests look exactly like they always did.
                width: cloudCap.oversampled || cloudCap.highRes
                  ? { max: cloudCap.width }
                  : { ideal: cloudCap.width, max: cloudCap.width },
                height: cloudCap.oversampled || cloudCap.highRes
                  ? { max: cloudCap.height }
                  : { ideal: cloudCap.height, max: cloudCap.height },
                // Open the picker on Entire Screen for screen, Chrome Tab for
                // tab/region. Hint only; the user can still switch panes.
                displaySurface: isTabModeRequest ? "browser" : "monitor",
              },
              // systemAudio:"include" (default may hide the toggle).
              // surfaceSwitching keeps Chrome's "Share this tab instead" button.
              // Screen-only; these throw TypeError w/ preferCurrentTab.
              ...(isTabModeRequest
                ? {}
                : {
                    systemAudio: "include",
                    surfaceSwitching: screenSurfaceSwitching({
                      disableSurfaceSwitching,
                    }),
                    selfBrowserSurface: "exclude",
                  }),
            };
            console.log(
              "[CloudRecorder] offscreen getDisplayMedia constraints",
              displayConstraints
            );
            chrome.runtime
              .sendMessage({
                type: "offscreen-diag",
                source: "getDisplayMedia-attempt",
                payload: displayConstraints,
              })
              .catch(() => {});
            const acquireDisplay = (constraints) =>
              acquireDisplayMediaWithFocusRetry({
                getDisplayMedia: (c) => navigator.mediaDevices.getDisplayMedia(c),
                constraints,
                onReactivate: () =>
                  chrome.runtime.sendMessage({ type: "activate-recorder-tab" }),
              });
            void traceStep("pickerRequested");
            try {
              screenStream.current = await timedAcquire("screen-gdm", () =>
                acquireDisplay(displayConstraints)
              );
            } catch (err) {
              // System audio that won't open rejects the video request with it.
              // Retrying without audio costs a second pick but saves the take.
              if (!displayConstraints.audio || !isCaptureAudioSourceError(err)) {
                throw err;
              }
              reportCaptureAudioUnavailable(err, "getDisplayMedia");
              // Warn before the picker reopens, so a second prompt isn't a mystery.
              chrome.runtime
                .sendMessage({
                  type: "show-toast",
                  message: chrome.i18n.getMessage("captureAudioRepickToast"),
                  timeout: 10000,
                })
                .catch(() => {});
              captureAudioDropped = "announced";
              screenStream.current = await acquireDisplay({
                ...displayConstraints,
                audio: false,
              });
            }
            console.log("[CloudRecorder] offscreen getDisplayMedia OK");
            // 60 was only a request: if the track delivers less, fall back to the 30 fps
            // ladder within the constrained capture box.
            const deliveredFps = Number(
              screenStream.current?.getVideoTracks?.()[0]?.getSettings?.()
                .frameRate
            );
            screenFpsRef.current = chosenScreenFps(captureFps, deliveredFps);
            if (captureFps === 60 && screenFpsRef.current !== 60) {
              const fallbackCap = await loadCloudEncodeCapForClick({
                smootherMotion: false,
                trackFps: deliveredFps || 30,
              });
              encodeCapRef.current = smallerCap(fallbackCap, encodeCap);
            }
            if (captureFps === 60) {
              chrome.runtime
                .sendMessage({
                  type: "diag-forward",
                  event: "cloudrecorder-screen-fps",
                  data: {
                    requested: captureFps,
                    delivered: Number.isFinite(deliveredFps) ? deliveredFps : null,
                    chosen: screenFpsRef.current,
                    tier: encodeCapRef.current?.tier ?? null,
                  },
                })
                .catch(() => {});
            }
          } else {
            if (!id) {
              console.error(
                "[CloudRecorder] gUM path reached with no streamId; dispatch bug",
                {
                  isTab: isTab.current,
                  tabID: tabID.current,
                  IS_OFFSCREEN_HOST,
                  IS_IFRAME_CONTEXT,
                  recordingType: recordingType.current,
                  useDisplayMedia,
                  prewarmedStream: !!prewarmedStream,
                }
              );
              chrome.runtime
                .sendMessage({
                  type: "offscreen-diag",
                  source: "gUM-no-streamId",
                  payload: {
                    isTab: !!isTab.current,
                    tabIDpresent: !!tabID.current,
                    IS_OFFSCREEN_HOST,
                    IS_IFRAME_CONTEXT,
                    recordingType: recordingType.current,
                  },
                })
                .catch(() => {});
              chrome.storage.local
                .set({
                  lastStreamAcquireError: {
                    ts: Date.now(),
                    name: "no-stream-id",
                    message: "gUM path reached with no streamId",
                    api: "getUserMedia",
                    isTab: !!isTab.current,
                    offscreen: IS_OFFSCREEN_HOST,
                    recordingType: recordingType.current || null,
                  },
                })
                .catch(() => {});
              sendRecordingError(
                chrome.i18n.getMessage("screenStreamUnavailableError")
              );
              return;
            }
            console.log("[CloudRecorder] desktop getUserMedia constraints", {
              audioEnabled: !!desktopConstraints.audio,
              videoMandatory: desktopConstraints.video?.mandatory,
              streamIdPrefix: String(id || "").slice(0, 16),
            });
            chrome.runtime
              .sendMessage({
                type: "offscreen-diag",
                source: "desktop-gUM-attempt",
                payload: {
                  audioEnabled: !!desktopConstraints.audio,
                  streamIdPrefix: String(id || "").slice(0, 16),
                  isTab: !!isTab.current,
                },
              })
              .catch(() => {});
            try {
              screenStream.current = await timedAcquire("screen-desktop", () =>
                navigator.mediaDevices.getUserMedia(desktopConstraints)
              );
            } catch (err) {
              // A dead loopback endpoint fails the video too. Video with no
              // audio beats no recording, so drop it and try once more.
              if (
                !desktopConstraints.audio ||
                !isCaptureAudioSourceError(err, { bareNameCounts: true })
              ) {
                throw err;
              }
              reportCaptureAudioUnavailable(err, "desktopCapture");
              captureAudioDropped = true;
              screenStream.current = await navigator.mediaDevices.getUserMedia({
                ...desktopConstraints,
                audio: false,
              });
            }
            console.log("[CloudRecorder] desktop getUserMedia OK");
            diagForward("capture-tracks-acquired", {
              path: "desktopCapture",
              isTab: Boolean(isTab.current),
              audioRequested: Boolean(desktopConstraints.audio),
              videoTracks: screenStream.current?.getVideoTracks?.().length || 0,
              audioTracks: screenStream.current?.getAudioTracks?.().length || 0,
            });
          }
          if (!screenStream.current?.getVideoTracks?.().length) {
            sendRecordingError(
              "Failed to access screen stream: no video track."
            );
            return;
          }
          const track = screenStream.current.getVideoTracks()[0];
          const settings = track.getSettings();
          const {
            width: _actualStreamWidth,
            height: _actualStreamHeight,
            displaySurface: surface,
          } = settings;

          // warm the OS encoder so the real one hits 30fps from frame 1
          // instead of crawling for the first ~30 frames. mirrors Recorder.jsx.
          try {
            const rawW = Number(settings.width) || 0;
            const rawH = Number(settings.height) || 0;
            // The screen encoder is capped (1080p unless cloudEncodeCap raised
            // it) and WCR downscales onto its resize canvas, so warm at the
            // encode size, not the capture size.
            const prewarmCap = encodeCapRef.current || CAP_1080P;
            const hasSize = rawW > 0 && rawH > 0;
            const capFit = hasSize
              ? Math.min(prewarmCap.width / rawW, prewarmCap.height / rawH, 1)
              : 1;
            const w = hasSize
              ? Math.max(2, Math.round((rawW * capFit) / 2) * 2)
              : 0;
            const h = hasSize
              ? Math.max(2, Math.round((rawH * capFit) / 2) * 2)
              : 0;
            if (w > 0 && h > 0) {
              const { fastRecorderProbe } = await chrome.storage.local.get([
                "fastRecorderProbe",
              ]);
              const probeConfig =
                fastRecorderProbe?.details?.selectedVideoConfig || null;
              // The probe's codec was chosen at 1080p; lift its level for a
              // warm frame bigger than L4.2 allows.
              const prewarmCodec = avcCodecForSize(
                probeConfig?.codec || "avc1.64002A",
                w,
                h,
                screenFpsRef.current
              );
              perfMark("CloudRecorder.encoderPrewarm.fired", {
                w,
                h,
                codec: prewarmCodec,
                framerate:
                  Number(settings.frameRate) ||
                  Number(probeConfig?.framerate) ||
                  30,
              });
              void startEncoderPrewarm({
                width: w,
                height: h,
                codec: prewarmCodec,
                bitrate: Number(probeConfig?.bitrate) || 4_000_000,
                framerate:
                  Number(settings.frameRate) ||
                  Number(probeConfig?.framerate) ||
                  30,
              });
            } else {
              perfMark("CloudRecorder.encoderPrewarm.skipped", {
                reason: "no-size",
              });
            }
          } catch (err) {
            perfMark("CloudRecorder.encoderPrewarm.failed", {
              err: String(err?.message || err).slice(0, 120),
            });
          }

          // tabCapture streams carry no displaySurface, so fall back to
          // isTab. Unknown stays unset and the scene payload omits it.
          const capturedSurface = resolveCaptureSurface(surface, {
            isTab: isTab.current,
          });
          await setCapturedSurface(capturedSurface);

          traceStep("streamAcquired", {
            surface: surface || null,
            capturedSurface,
          });

          setTimeout(() => {
            traceStep("preparingSent");
            chrome.runtime.sendMessage({ type: "preparing-recording" });
          }, 200);

          chrome.runtime.sendMessage(
            { type: "get-monitor-for-window" },
            (response) => {
              if (!response || chrome.runtime.lastError || response.error) {
                console.error(
                  "Failed to get monitor info:",
                  response?.error || chrome.runtime.lastError || "No response"
                );
                return;
              }

              const { monitorId, monitorBounds, displays } = response;

              chrome.storage.local.set({
                surface,
                displays,
                recordedMonitorId: monitorId,
                monitorBounds,
                recordedStreamDimensions: {
                  width: _actualStreamWidth,
                  height: _actualStreamHeight,
                },
              });
            }
          );

          chrome.runtime.sendMessage({
            type: "set-surface",
            surface: surface,
            subscribed: true,
            instantMode: instantMode.current || false,
          });

          // A surface switch swaps the source in place: the track stays live, so
          // nothing above re-runs and anything read from getSettings() goes
          // stale. The cursor overlay maps click coords against `surface`, so a
          // stale one misplaces click effects for the rest of the recording.
          let boundSurface = surface;
          track.addEventListener("configurationchange", () => {
            const next = track.getSettings();
            void setCapturedSurface(
              resolveCaptureSurface(next.displaySurface, {
                isTab: isTab.current,
              })
            );
            chrome.storage.local.set({
              surface: next.displaySurface,
              recordedStreamDimensions: {
                width: next.width,
                height: next.height,
              },
            });
            if (next.displaySurface === boundSurface) return;
            traceStep("surfaceSwitched", {
              from: boundSurface || null,
              to: next.displaySurface || null,
            });
            boundSurface = next.displaySurface;
            chrome.runtime.sendMessage({
              type: "set-surface",
              surface: next.displaySurface,
              subscribed: true,
              instantMode: instantMode.current || false,
            });
          });

          playTabAudio();

          bindScreenTrack(screenStream.current.getVideoTracks()[0]);
        } catch (err) {
          console.error("[CloudRecorder] desktop getUserMedia threw", {
            name: err?.name,
            message: err?.message,
            stack: err?.stack,
          });
          chrome.runtime
            .sendMessage({
              type: "offscreen-diag",
              source: "desktop-gUM-error",
              payload: {
                name: err?.name || null,
                message: err?.message || null,
                stack: err?.stack || null,
              },
            })
            .catch(() => {});
          // offscreen-diag is DEBUG_FLOW-gated and console-only, so the reason a
          // start died was unrecoverable from a user's zip.
          chrome.storage.local
            .set({
              lastStreamAcquireError: {
                ts: Date.now(),
                name: err?.name || null,
                message: String(err?.message || "").slice(0, 200),
                api: useDisplayMedia ? "getDisplayMedia" : "getUserMedia",
                isTab: !!isTab.current,
                offscreen: IS_OFFSCREEN_HOST,
                recordingType: recordingType.current || null,
                pickerOpenMs: Date.now() - streamStartedAt,
              },
            })
            .catch(() => {});
          // Offscreen tab-mode: pre-acquired streamId failed; retry with getDisplayMedia.
          // NotReadableError ("device busy", e.g. Zoom/OBS or HW slot
          // contention) is worth a retry, same as Abort/NotAllowed.
          if (
            IS_OFFSCREEN_HOST &&
            isTab.current &&
            id &&
            !useDisplayMedia &&
            (err?.name === "AbortError" ||
              err?.name === "NotAllowedError" ||
              err?.name === "NotReadableError")
          ) {
            console.warn(
              "[CloudRecorder] tab streamId consumption failed - falling back to getDisplayMedia"
            );
            try {
              const displayConstraints = {
                audio: data.systemAudio ? true : false,
                video: {
                  frameRate: { ideal: fps, max: fps },
                  width: { ideal: width, max: width },
                  height: { ideal: height, max: height },
                  displaySurface: "browser",
                },
              };
              // A picker: the start watchdog gives it the picker's budget.
              notePickerToStorage({ openAt: Date.now() });
              try {
                screenStream.current = await timedAcquire("screen-tab-gdm", () =>
                  navigator.mediaDevices.getDisplayMedia(displayConstraints)
                );
              } finally {
                notePickerToStorage({ doneAt: Date.now() });
              }
              console.log(
                "[CloudRecorder] getDisplayMedia fallback OK after streamId rejection"
              );
              await reportScreenSurface();
              bindScreenTrack(screenStream.current.getVideoTracks()[0]);
            } catch (fallbackErr) {
              // Stop the pre-acquired camera so the LED doesn't stay on.
              stopCameraStreamIfAlive();
              if (isUserCaptureCancel(fallbackErr)) {
                sendRecordingError(
                  `User cancelled stream selection [offscreen-tab gDM fallback ${
                    fallbackErr?.name || "?"
                  }]`,
                  true
                );
                return;
              }
              sendRecordingError(
                chrome.i18n.getMessage("screenStreamUnavailableError")
              );
              return;
            }
          } else if (isUserCaptureCancel(err)) {
            stopCameraStreamIfAlive();
            sendRecordingError(
              `User cancelled stream selection [${
                useDisplayMedia ? "gDM" : "tab-streamId-consume"
              } ${err?.name || "?"}]`,
              true
            );
            return;
          } else {
            stopCameraStreamIfAlive();
            sendRecordingError(
              chrome.i18n.getMessage("screenStreamUnavailableError")
            );
            return;
          }
        }

        if (shouldUseCamera) {
          const { defaultVideoInput } = await chrome.storage.local.get([
            "defaultVideoInput",
          ]);

          const cameraConstraints = {
            video: {
              ...(defaultVideoInput && defaultVideoInput !== "none"
                ? { deviceId: { exact: defaultVideoInput } }
                : {}),
              width: { ideal: width },
              height: { ideal: height },
              frameRate: { ideal: fps },
            },
            audio: false,
          };

          try {
            cameraStream.current = await getVideoStreamWithFallback(
              cameraConstraints,
              defaultVideoInput
            );
            bindCameraTrack(cameraStream.current?.getVideoTracks?.()[0]);
          } catch (err) {
            console.warn(
              "⚠️ Camera permission denied; continuing without camera:",
              err
            );
            cameraStream.current = null;

            await chrome.storage.local.set({ cameraActive: false });

            if (data.recordingType === "camera") {
              {
          const cameraFailure = cameraOnlyFailure(err);
          sendRecordingError(cameraFailure.message, false, cameraFailure.code);
        }
              return;
            }
          }
        }
      }

      setInitProject(true);

      // Kicked off here so the POST overlaps mic acquisition instead of sitting
      // in front of the countdown. Deliberately after the stream resolves, so a
      // cancelled picker can't mint a project for a recording that never runs.
      let projectCreateMs = null;
      const projectPrefetch = (async () => {
        const { projectId, multiProjectId, multiMode, screenityToken } =
          await chrome.storage.local.get([
            "projectId",
            "multiProjectId",
            "multiMode",
            "screenityToken",
          ]);
        const stored = projectId || multiProjectId;
        if (stored) {
          // The stored project may be in Trash or deleted by now; see
          // storedProject.js. Only a definite answer drops it.
          const state = await checkStoredProject(stored, {
            token: screenityToken,
          });
          if (!GONE_STATES.has(state)) return null;
          const live = await chrome.storage.local
            .get(["projectId", "multiProjectId"])
            .catch(() => null);
          const clear = releaseStoredProject(live, stored);
          // Storage names another project now; that one is reused below.
          if (!Object.keys(clear).length) return null;
          await chrome.storage.local.set(clear);
          void emitUploadTelemetry("project_state_change", {
            source: `cloudrecorder-stored-project-${state}`,
            from: stored,
            projectId: stored,
            multiMode: Boolean(multiMode),
          });
          const toast = goneProjectToast(state);
          chrome.runtime
            .sendMessage({
              type: "show-toast",
              message: chrome.i18n.getMessage(toast.key) || toast.fallback,
              timeout: 8000,
            })
            .catch(() => {});
        }
        const now = new Date();
        const options = { day: "2-digit", month: "short", year: "numeric" };
        const endCreate = perfSpan("CloudRecorder createVideoProject");
        const startedAt = Date.now();
        try {
          return await createVideoProject({
            title: `Untitled video - ${now.toLocaleString("en-GB", options)}`,
            instantMode: instantMode.current,
          });
        } finally {
          projectCreateMs = Date.now() - startedAt;
          endCreate();
        }
      })();
      // Mark handled; the rejection is re-thrown at the await site below.
      projectPrefetch.catch(() => {});

      // Camera-only and instant both stay muxed; shouldSeparateAudio.js
      // carries why. Only fixable here, before the encoder runs.
      separatedAudio.current = shouldSeparateAudio({
        recordingType: recordingType.current,
        instantMode: instantMode.current,
      });
      diagForward("separated-decision", {
        separated: separatedAudio.current,
        recordingType: recordingType.current || null,
        instantMode: Boolean(instantMode.current),
        micActive: Boolean(data?.micActive),
      });

      // If the user disabled the mic, skip getUserMedia: gain-muting still
      // wakes iPhone Continuity etc. Toggle-on mid-recording goes via setMic().
      micAcquireRef.current = {
        requested: shouldAcquireMicAtStart(data),
        err: null,
        acquired: false,
        readyState: null,
        muted: null,
        enabled: null,
      };
      if (shouldAcquireMicAtStart(data)) {
        // startAudioStream swallows errors and returns null, so a failed mic
        // looked like no mic requested. offscreen-diag is the only channel that
        // prints into the BG console from here.
        micStream.current = await timedAcquire("mic", () => startAudioStream(data.defaultAudioInput, {
          separatedMic: separatedAudio.current,
          bluetoothDiag: true,
          logger: {
            debug: () => {},
            warn: (msg, err) => {
              if (micAcquireRef.current) {
                micAcquireRef.current.err = String(
                  err?.name || err?.message || err || "unknown"
                ).slice(0, 60);
              }
              return chrome.runtime
                .sendMessage({
                  type: "offscreen-diag",
                  source: "mic-acquire",
                  payload: {
                    msg: String(msg).slice(0, 80),
                    err: String(err?.name || err?.message || err).slice(0, 80),
                  },
                })
                .catch(() => {});
            },
          },
        }));
        rawMicStream.current = micStream.current;
        const micTrack = rawMicStream.current?.getAudioTracks?.()[0] || null;
        micAcquireRef.current = {
          ...micAcquireRef.current,
          at: Date.now(),
          acquired: Boolean(micTrack),
          readyState: micTrack?.readyState || null,
          muted: micTrack?.muted ?? null,
          enabled: micTrack?.enabled ?? null,
        };
        micSettingsRef.current = separatedAudio.current
          ? describeMicSettings(rawMicStream.current, RAW_MIC_PROCESSING)
          : null;
        if (micSettingsRef.current) {
          diagForward("separated-mic-settings", micSettingsRef.current);
        }
        chrome.runtime
          .sendMessage({
            type: "offscreen-diag",
            source: "mic-acquire-result",
            payload: {
              acquired: Boolean(rawMicStream.current),
              tracks: rawMicStream.current?.getAudioTracks?.().length || 0,
              label: String(micTrack?.label || "").slice(0, 60) || null,
              readyState: micTrack?.readyState || null,
              muted: micTrack?.muted ?? null,
              requestedId: String(data.defaultAudioInput || "").slice(0, 12),
            },
          })
          .catch(() => {});
      } else {
        micStream.current = null;
        rawMicStream.current = null;
        micSettingsRef.current = null;
      }
      noteTakeMic({
        micChosen: data?.micActive === true,
        micDeviceId: data?.defaultAudioInput,
        micPermission: permissions2?.state,
        micStream: rawMicStream.current,
        micError: micAcquireRef.current?.err,
      });

      // Mic track death mid-recording (unplug, OS revoke, BT disconnect, or Chrome
      // ending a starved mic): try to get the same device back for 30 s before
      // stopping. A revoked mic, or a separated take with neither its own mic bus
      // nor system audio to carry the voice, still stops at once. No toast (it
      // would be burned into the video).
      try {
        const rawTrack = rawMicStream.current?.getAudioTracks?.()[0];
        if (rawTrack) attachCloudMicEnded(rawTrack);
      } catch {}

      // Force 48 kHz: Opus is fixed at 48k, AAC accepts it natively.
      // System default (often 44.1k) makes the encoder mismatch the
      // AudioData stream and throw on first encode.
      try {
        aCtx.current = new AudioContext({ sampleRate: 48000 });
      } catch {
        // Some platforms reject hint sampleRates; fall back to default.
        aCtx.current = new AudioContext();
      }
      aCtxCreatedAtRef.current = Date.now();
      audioHealthRef.current = attachAudioContextWatchdog(
        aCtx.current,
        "CloudRecorder"
      );
      destination.current = aCtx.current.createMediaStreamDestination();
      // Parallel tap so the warm-up check can read the mixed bus. A
      // MediaStreamDestination is a sink and cannot be analysed directly.
      busSources.current = { mic: false, system: false };
      busSourceNodes.current = { mic: null, system: null };
      recordersBuilt.current = false;
      micRecordedThisTake.current = false;
      try {
        busTap.current = aCtx.current.createAnalyser();
        busTap.current.fftSize = 2048;
      } catch {
        busTap.current = null;
      }
      // A stereo destination duplicates a mono mic, wasting half the AAC bitrate.
      // System audio only joins at start, so the lazy setMic path stays stereo.
      audioBusChannels.current = null;
      try {
        const micTrack = micStream.current?.getAudioTracks?.()[0] || null;
        const hasSystemAudio = Boolean(
          screenStream.current?.getAudioTracks?.().length
        );
        const micChannels = micTrack?.getSettings?.()?.channelCount || null;
        if (micTrack && !hasSystemAudio && micChannels === 1) {
          destination.current.channelCount = 1;
          audioBusChannels.current = 1;
        }
      } catch {}

      if (micStream.current?.getAudioTracks().length) {
        if (separatedAudio.current) {
          // The mic must not reach the bus, but micStream still points at the
          // destination: five later consumers read it as the (system-only) bus.
          micStream.current = destination.current.stream;
          // No gain node to mute through here. A mic toggled off mid-acquire took
          // setMic's cold-start path and did nothing, so the file recorded a
          // voice the UI showed as muted.
          const { micActive, [MIC_BUS_FLAG]: busFlag } =
            await chrome.storage.local.get(["micActive", MIC_BUS_FLAG]);
          if (micActive === false) {
            rawMicStream.current?.getAudioTracks?.().forEach((track) => {
              track.enabled = false;
            });
          }
          teardownMicFileBus(micFileBus.current);
          micFileBus.current = null;
          micBusLive.current = false;
          if (micBusDisabled({ [MIC_BUS_FLAG]: busFlag })) {
            micBusNote.current = { built: false, reason: "flag-off" };
          } else {
            const { bus, reason } = buildMicFileBus({
              ctx: aCtx.current,
              stream: rawMicStream.current,
            });
            micFileBus.current = bus;
            micBusNote.current = {
              built: Boolean(bus),
              reason,
              channels: bus?.channels ?? null,
            };
            if (bus && micActive === false) {
              applyBusMicMute({
                gain: bus.gain,
                stream: rawMicStream.current,
                active: false,
              });
            }
          }
        } else {
          audioInputGain.current = aCtx.current.createGain();
          const micSource = aCtx.current.createMediaStreamSource(
            micStream.current
          );
          micSource
            .connect(audioInputGain.current)
            .connect(destination.current);
          if (busTap.current) audioInputGain.current.connect(busTap.current);
          busSources.current.mic = true;
          busSourceNodes.current.mic = micSource;
          micStream.current = destination.current.stream;

          const { micActive } = await chrome.storage.local.get(["micActive"]);
          if (micActive === false) {
            audioInputGain.current.gain.value = 0;
          }
        }
      }

      if (screenStream.current?.getAudioTracks().length) {
        audioOutputGain.current = aCtx.current.createGain();
        const screenSource = aCtx.current.createMediaStreamSource(
          screenStream.current
        );
        screenSource
          .connect(audioOutputGain.current)
          .connect(destination.current);
        if (busTap.current) audioOutputGain.current.connect(busTap.current);
        busSources.current.system = true;
        busSourceNodes.current.system = screenSource;

        // System/tab audio can die mid-recording (tab closed, OS mute, BT disconnect). Stop
        // after a short settle so a closing tab (audio and video end together) is left to the
        // video path. No toast: it would be burned into the video.
        const screenAudioTrack = screenStream.current.getAudioTracks()[0];
        if (screenAudioTrack) {
          const gateScreenStream = screenStream.current;
          let armedSeq = 0;
          let endedAt = 0;
          let pauseStatePromise = null;
          const sysEndGate = createSystemAudioEndGate({
            isStale: () =>
              isFinishing.current ||
              sentLast.current ||
              takeSeqRef.current !== armedSeq ||
              screenStream.current !== gateScreenStream,
            isVideoEnded: () =>
              gateScreenStream
                .getVideoTracks()
                .some((t) => t.readyState === "ended"),
            onSkip: (why) => {
              try {
                chrome.runtime.sendMessage({
                  type: "diag-forward",
                  event: "cloudrecorder-system-audio-stop-skipped",
                  data: { why },
                });
              } catch {}
            },
            onStop: async () => {
              const seq = armedSeq;
              let st = {};
              try {
                st = (await pauseStatePromise) || {};
              } catch {}
              // The take may have ended while the storage read was pending.
              if (
                isFinishing.current ||
                sentLast.current ||
                takeSeqRef.current !== seq
              ) {
                return;
              }
              // Not recording yet (countdown): nothing to stop.
              if (!st.recordingStartTime) return;
              const elapsedMs = computeMicDropElapsedMs({
                endedAt,
                startedAt: st.recordingStartTime,
                totalPausedMs: st.totalPausedMs,
                pausedAt: st.pausedAt,
                paused: st.paused,
              });
              try {
                const { lastTrackEndEvent: existing } =
                  await chrome.storage.local.get(["lastTrackEndEvent"]);
                await chrome.storage.local.set({
                  lastTrackEndEvent: resolveSystemAudioDropEvent({
                    existing,
                    next: buildSystemAudioDropEvent({
                      info: {},
                      ts: endedAt,
                      elapsedMs,
                    }),
                  }),
                });
              } catch {}
              if (
                isFinishing.current ||
                sentLast.current ||
                takeSeqRef.current !== seq
              ) {
                return;
              }
              // Same freeze as the mic path, so the mic file's clock stops here.
              const now = Date.now();
              if (!audioTimer.current.paused && audioTimer.current.start) {
                audioTimer.current.total += now - audioTimer.current.start;
                audioTimer.current.paused = true;
              }
              micDropRef.current = {
                elapsedMs,
                reason: SYSTEM_AUDIO_STOP_REASON,
              };
              stopRecording(true, SYSTEM_AUDIO_STOP_REASON);
            },
          });
          screenAudioTrack.addEventListener("ended", () => {
            if (isFinishing.current) return;
            // No track label / identifiers: diagnostics stay free of titles,
            // names, and anything beyond the account ID.
            const info = { reason: "system-audio-track-ended" };
            console.warn("[CloudRecorder] system audio track ended");
            try {
              chrome.runtime.sendMessage({
                type: "diag-forward",
                event: "cloudrecorder-system-audio-track-ended",
                data: info,
              });
            } catch {}
            // Only a take that asked for system/tab audio stops on its end.
            // Cloud mixes in any screen audio track it gets (tab capture
            // always offers one), so the request flag is the only signal.
            if (!audioIntent.current?.systemAudio) {
              chrome.storage.local.set({ lastTrackEndEvent: info });
              return;
            }
            armedSeq = takeSeqRef.current;
            endedAt = Date.now();
            pauseStatePromise = chrome.storage.local
              .get([
                "recordingStartTime",
                "totalPausedMs",
                "pausedAt",
                "paused",
              ])
              .catch(() => ({}));
            sysEndGate.arm();
          });
        }

        const { systemAudioVolume } = await chrome.storage.local.get([
          "systemAudioVolume",
        ]);
        if (systemAudioVolume !== undefined) {
          audioOutputGain.current.gain.value = systemAudioVolume;
        }
      }

      startSourceProbes();

      // Say it, or they find out in the editor.
      if (captureAudioDropped === true && data.systemAudio) {
        chrome.runtime
          .sendMessage({
            type: "show-toast",
            message: chrome.i18n.getMessage("captureAudioUnavailableToast"),
            timeout: 8000,
          })
          .catch(() => {});
      }

      try {
        // Settled before the read below: the prefetch may have dropped a
        // stored project that is in Trash or deleted, and the read must see it.
        const prefetched = await projectPrefetch.then(
          (id) => ({ id }),
          (err) => ({ err })
        );
        const { projectId, multiMode, multiProjectId, multiSceneCount } =
          await chrome.storage.local.get([
            "projectId",
            "multiMode",
            "multiProjectId",
            "multiSceneCount",
          ]);

        let videoId = projectId || multiProjectId;
        const reusedProject = Boolean(videoId);

        if (videoId) {
          // A write landing between the prefetch's read and this one (restart
          // restoring a multi snapshot, back-to-back reuse) routes us here;
          // whatever the prefetch created is left adrift, so report it.
          const orphan = prefetched.id || null;
          if (orphan && orphan !== videoId) {
            void emitUploadTelemetry("project_state_change", {
              source: "cloudrecorder-prefetch-orphaned",
              from: orphan,
              to: videoId,
              multiMode: Boolean(multiMode),
            });
          }
          if (multiMode) {
            await chrome.storage.local.set({
              multiSceneCount: multiSceneCount || 0,
              multiProjectId: videoId,
            });
          }
        } else {
          // Usually already resolved by the prefetch kicked off before mic
          // acquisition; falls back to a fresh create if the prefetch saw a
          // project in storage that has since been cleared.
          if (prefetched.err) throw prefetched.err;
          videoId = prefetched.id;
          if (!videoId) {
            const now = new Date();
            const options = { day: "2-digit", month: "short", year: "numeric" };
            const startedAt = Date.now();
            videoId = await createVideoProject({
              title: `Untitled video - ${now.toLocaleString("en-GB", options)}`,
              instantMode: instantMode.current,
            });
            projectCreateMs = Date.now() - startedAt;
          }
          if (!videoId) throw new Error("Failed to create video project");

          if (multiMode) {
            await chrome.storage.local.set({
              multiProjectId: videoId,
              multiSceneCount: 0,
            });
          }
        }

        // The background discards a countdown's project only if this Start made it.
        await chrome.storage.local.set({
          projectId: videoId,
          startCreatedProjectId: reusedProject ? null : videoId,
        });
        // Fresh projects already carry hasRecordingSession, so only reused ones
        // need the hint. A 60 fps take also says so here, before any scene
        // exists: the capture's real fps is settled and the project is still
        // the 30 fps shell it was created as. Never awaited.
        const encodeFps = screenFpsRef.current === 60 ? 60 : undefined;
        if (reusedProject || encodeFps) {
          notifyRecordingStarted(videoId, { fps: encodeFps });
        }
        traceStep("apiProjectCreated", {
          projectCreateMs,
          projectReused: reusedProject,
        });
        void emitUploadTelemetry("project_state_change", {
          source: reusedProject
            ? "cloudrecorder-reused"
            : "cloudrecorder-created",
          from: projectId || null,
          to: videoId,
          multiMode: Boolean(multiMode),
        });
        await setPipelineState("project-ready", {
          projectId: videoId,
          status: multiMode ? "multi" : "single",
        });
        logDebugEvent("project-ready", {
          projectId: videoId,
          multiMode: Boolean(multiMode),
        });

        // Uploaders are prepared first (encoder plan, containers, dims), then the
        // countdown starts with the server creates running alongside. The start never
        // waits on them: chunks recorded before a create lands sit on disk and are fed
        // in after.
        const endUploaderInit = perfSpan("CloudRecorder initializeUploaders");
        const uploaderInitStartedAt = Date.now();
        // A take that died before a session registered leaves this set, and the
        // next take on this instance would reuse its id.
        if (!recorderSession.current) recordingSessionId.current = null;
        uploadersPrepared.current = false;
        // initializeUploaders bumps the generation before its first await.
        const initGen = uploadGenRef.current + 1;
        uploadersInitialized.current = await initializeUploaders({
          forceNewSceneId: true,
          onPrepared: async () => {
            setStarted(true);
            setInitProject(false);
            if (screenStream.current) {
              await stopPrewarm(prewarmRef.current);
              prewarmRef.current = startPrewarm(screenStream.current);
              preloadWebCodecsModules();
            }
            // Open the local stores before the countdown, not after it. Both
            // are idempotent; startRecording finds them ready.
            if (!(await ensureChunkStoreReady())) return;
            await ensureAudioChunkStoreReady();
            await ensureCameraChunkStoreReady();
            traceStep("resetActiveTabSent");
            chrome.runtime.sendMessage({ type: "reset-active-tab" });
            if (pendingStartRef.current) maybeStartRecording("uploaders-ready");
          },
        });
        const uploaderInitMs = Date.now() - uploaderInitStartedAt;
        endUploaderInit({ ok: Boolean(uploadersInitialized.current) });
        if (!uploadersInitialized.current) {
          // Abandoned by Stop or a dismiss, or replaced by a newer take's
          // init: the take is held or gone, not an error.
          if (uploadGenRef.current !== initGen || createsAbandonedRef.current)
            return;
          // A failed start must not be started by a message that arrives later
          // (countdown off sends it before the creates have answered).
          uploadersPrepared.current = false;
          clearPendingStart();
          initFailedRef.current = true;
          throw new Error("Failed to initialize uploaders");
        }
        traceStep("apiUploadersReady", {
          uploaderInitMs,
          uploaderCreateMs: {
            screen: screenUploader.current?.createPostMs ?? null,
            camera: cameraUploader.current?.createPostMs ?? null,
            audio: audioUploader.current?.createPostMs ?? null,
          },
        });

      } catch (err) {
        if (err?.message !== "Failed to initialize uploaders") {
          void captureStartupFailure(err, "project-or-recorder-start");
        }
        sendRecordingError("Failed to initialize uploaders: " + err.message);
      }
    } catch (err) {
      setInitProject(false);
      void captureStartupFailure(err, "stream-start");
      sendRecordingError("Failed to start stream: " + err.message, true);
    }
  };

  const startStreaming = async (data) => {
    if (startStreamingInFlight.current) {
      console.warn(
        "[CloudRecorder] startStreaming already in flight, ignoring duplicate"
      );
      return;
    }
    startStreamingInFlight.current = true;
    startTabKeepAlive();

    // Offscreen docs are always visibilityState "hidden" and have no
    // sender.tab, so the handler's tabs.update can't do anything. It only
    // cost a SW round-trip on every cloud start. Tab hosts still need it.
    if (!IS_OFFSCREEN_HOST && document.visibilityState === "hidden") {
      if (globalThis.SCREENITY_VERBOSE_LOGS) {
        console.warn(
          "[CloudRecorder] Tab is hidden at recording start, requesting activation"
        );
      }
      try {
        await chrome.runtime.sendMessage({ type: "activate-recorder-tab" });
      } catch {}
    }

    try {
      // Parallel; they're independent queries against different
      // PermissionDescriptors and each typically takes ~50-100ms.
      const [permissions, permissions2] = await Promise.all([
        navigator.permissions.query({ name: "camera" }),
        navigator.permissions.query({ name: "microphone" }),
      ]);

      // macOS + Chrome 141+ routes screen capture through getDisplayMedia for
      // system audio. See screenCaptureMode.js.
      const { forceDisplayMediaScreen, macSystemAudioCapture } =
        await chrome.storage.local.get([
          "forceDisplayMediaScreen",
          "macSystemAudioCapture",
        ]);
      const screenDisplayMediaMode = shouldUseDisplayMediaForScreen({
        forceDisplayMediaScreen,
        macSystemAudioCapture,
      });

      if (isTab.current) {
        // Wait for getStreamID across all recordingTypes: an earlier guard skipped
        // region tab-captures and started with tabID.current = null.
        let attempts = 0;
        while (!tabID.current && attempts < 20) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => setTimeout(resolve, 50));
          attempts += 1;
        }
        if (!tabID.current) {
          sendRecordingError("Failed to prepare tab capture.");
          return;
        }
      }

      const _dispatchPayload = {
        recordingType: data.recordingType,
        isTab: !!isTab.current,
        tabIDpresent: !!tabID.current,
        tabIDprefix: String(tabID.current || "").slice(0, 16),
        IS_OFFSCREEN_HOST,
        IS_IFRAME_CONTEXT,
        tabPreferred: !!tabPreferred.current,
        recordingTabId: recordingTabId.current || null,
      };
      if (DEBUG_START_FLOW) {
        console.warn("[CloudRecorder][start-dispatch]", _dispatchPayload);
        chrome.runtime
          .sendMessage({
            type: "offscreen-diag",
            source: "start-dispatch",
            payload: _dispatchPayload,
          })
          .catch(() => {});
      }
      const _diagBranch = (branch) => {
        chrome.runtime
          .sendMessage({
            type: "offscreen-diag",
            source: "start-dispatch-branch",
            payload: { branch },
          })
          .catch(() => {});
        // offscreen-diag is console-only, so which branch a failed start took
        // was unrecoverable from a zip.
        chrome.storage.local
          .set({
            lastStartDispatchBranch: {
              branch,
              ts: Date.now(),
              recordingType: data?.recordingType || null,
              isTab: !!isTab.current,
              offscreen: IS_OFFSCREEN_HOST,
            },
          })
          .catch(() => {});
      };
      if (data.recordingType === "camera") {
        _diagBranch("camera");
        startStream(data, null, permissions, permissions2);
      } else if (IS_OFFSCREEN_HOST && isTab.current && tabID.current) {
        // Pre-acquired tab streamId from action-icon click; picker fallback in catch.
        _diagBranch("offscreen-pre-acquired-tab");
        console.log(
          "[CloudRecorder][offscreen] using pre-acquired tab streamId"
        );
        startStream(data, tabID.current, permissions, permissions2);
      } else if (IS_OFFSCREEN_HOST) {
        _diagBranch("offscreen-useDisplayMedia");
        startStream(data, null, permissions, permissions2, {
          useDisplayMedia: true,
        });
      } else if (
        !isTab.current &&
        !(IS_IFRAME_CONTEXT && regionRef.current) &&
        (data.recordingType != "region" || tabPreferred.current)
      ) {
        if (screenDisplayMediaMode) {
          // getDisplayMedia path; startStream's useDisplayMedia branch handles it.
          _diagBranch("screen-getDisplayMedia");
          chrome.storage.local.set({ lastScreenCaptureApi: "getDisplayMedia" });
          startStream(data, null, permissions, permissions2, {
            useDisplayMedia: true,
          });
        } else {
          _diagBranch("desktop-picker");
          chrome.storage.local.set({ lastScreenCaptureApi: "desktopCapture" });
          // Desktop picker path: non-tab mode without region, or tabPreferred forced
          // isTab=false (playground) so there's no pre-obtained streamId.
          void traceStep("pickerRequested");
          notePickerToStorage({ openAt: Date.now() });
          chrome.desktopCapture.chooseDesktopMedia(
            ["screen", "window", "tab", "audio"],
            null,
            (streamId) => {
              notePickerToStorage({ doneAt: Date.now() });
              chrome.runtime
                .sendMessage({
                  type: "offscreen-diag",
                  source: "desktop-picker-callback",
                  payload: {
                    streamIdPresent: !!streamId,
                    streamIdPrefix: String(streamId || "").slice(0, 16),
                    lastError: chrome.runtime.lastError?.message || null,
                  },
                })
                .catch(() => {});
              if (!streamId) {
                sendRecordingError(
                  "User cancelled stream selection [desktop-picker null streamId]",
                  true
                );
              } else {
                startStream(data, streamId, permissions, permissions2);
              }
            }
          );
        }
      } else {
        _diagBranch("final-else-tabID");
        startStream(data, tabID.current, permissions, permissions2);
      }
    } catch (err) {
      sendRecordingError("Failed to setup streaming: " + err.message);
    }
  };

  const getStreamID = async (id) => {
    try {
      let streamId;
      if (IS_OFFSCREEN_HOST) {
        // chrome.tabCapture is not callable from offscreen; delegate to SW.
        const response = await chrome.runtime
          .sendMessage({
            type: "offscreen-request-stream",
            mode: "tab",
            targetTabId: id,
          })
          .catch((err) => ({ ok: false, error: String(err) }));
        if (!response?.ok || !response.streamId) {
          throw new Error(response?.error || "offscreen tab stream failed");
        }
        streamId = response.streamId;
      } else {
        streamId = await chrome.tabCapture.getMediaStreamId({
          targetTabId: id,
        });
      }
      tabID.current = streamId;
    } catch (err) {
      sendRecordingError("Failed to get stream ID: " + err.message);
    }
  };

  useEffect(() => {
    if (!IS_IFRAME_CONTEXT) return;

    const sendReady = () => {
      window.parent.postMessage(
        { type: "screenity-region-capture-loaded" },
        "*"
      );
    };

    sendReady();
  }, []);

  useEffect(() => {
    if (!IS_IFRAME_CONTEXT) return;

    const onMessage = (event) => {
      if (event.data.type === "crop-target") {
        armHostHealth();
        target.current = event.data.target;
        regionRef.current = true;
        regionWidth.current = event.data.width;
        regionHeight.current = event.data.height;
      } else if (event.data.type === "restart-recording") {
        // Legacy: restart is now orchestrated via runtime message.
        void setCloudRestartPhase("restart-postmessage-ignored");
      }
    };
    window.addEventListener("message", onMessage);

    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, []);

  function getActiveVideoTime() {
    const now = Date.now();
    const timer = screenTimer.current.start
      ? screenTimer
      : cameraTimer.current.start
      ? cameraTimer
      : null;
    if (!timer) return 0;

    return timer.current.paused
      ? timer.current.total
      : timer.current.total + (now - timer.current.start);
  }

  // Idempotent: the pull response and the push race each other by design.
  const consumeStreamingData = (dataStr) => {
    if (!dataStr) return;
    if (streamingDataReceivedAt.current != null) return;
    streamingDataReceivedAt.current = Date.now();
    startStreaming(JSON.parse(dataStr));
  };

  // Mirrors Recorder.jsx's requestStreamingDataWithRetry, which the cloud path
  // never got. BG answers the pull directly, so no push has to land in time.
  const pullStreamingData = (attempt = 0) => {
    if (streamingDataReceivedAt.current != null) return;
    const backoffMs = [0, 250, 500, 1000, 2000, 3000];
    const delay = backoffMs[Math.min(attempt, backoffMs.length - 1)];
    if (streamingDataRetryTimer.current) {
      clearTimeout(streamingDataRetryTimer.current);
    }
    streamingDataRetryTimer.current = setTimeout(() => {
      streamingDataRetryTimer.current = null;
      if (streamingDataReceivedAt.current != null) return;
      const retryIfNeeded = () => {
        if (
          streamingDataReceivedAt.current == null &&
          attempt + 1 < backoffMs.length
        ) {
          pullStreamingData(attempt + 1);
        }
      };
      try {
        chrome.runtime.sendMessage(
          { type: "get-streaming-data" },
          (response) => {
            if (chrome.runtime.lastError) return retryIfNeeded();
            if (response?.data) return consumeStreamingData(response.data);
            retryIfNeeded();
          }
        );
      } catch {
        retryIfNeeded();
      }
    }, delay);
  };

  // The idle content-script iframe must not ack the offscreen route's
  // `loaded`: that ends the SW retry loop before the offscreen take frame is
  // listening (same hole as the Region iframe).
  const offscreenRoute = useRef(false);
  useEffect(() => {
    if (!IS_IFRAME_CONTEXT) return;
    try {
      chrome.storage.local.get(["offscreen"], (r) => {
        offscreenRoute.current = Boolean(r?.offscreen);
      });
    } catch {}
    const onChanged = (changes, area) => {
      if (area === "local" && changes.offscreen) {
        offscreenRoute.current = Boolean(changes.offscreen.newValue);
      }
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, []);

  const onMessage = useCallback((request, sender, sendResponse) => {
    // A take frame is filtered by installTakeFrame before this runs.
    if (
      !currentTakeFrameId() &&
      !shouldDeliverToTabRecorder({
        msg: request,
        stopped: takeStoppedRef.current,
        superseded: isSupersededByAttempt({
          finishing: takeStoppedRef.current,
          ownAttemptId: takeAttemptIdRef.current,
          storedAttemptId: storedAttemptIdRef.current,
        }),
      })
    ) {
      return false;
    }
    if (request.type === "loaded") {
      if (IS_IFRAME_CONTEXT && offscreenRoute.current) return false;
      // BG redelivers `loaded` after an SW restart. Skip re-init if it
      // already ran: re-calling getStreamID would invalidate the active
      // tabCapture token (single-use). Just re-pull streaming-data.
      if (isInit.current) {
        pullStreamingData();
        // BG retries `loaded` until something confirms. Without this it can
        // only see the port close, which any extension context produces.
        sendResponse?.({ ok: true, alreadyInit: true });
        return;
      }
      sendResponse?.({ ok: true });
      setInitProject(false);
      // offscreen has no visible Warning; surface system-audio guidance as a toast
      if (IS_OFFSCREEN_HOST && !request.isTab) {
        sendSystemAudioGuidanceToast();
      }
      if (IS_IFRAME_CONTEXT) {
        // Skip payloads targeted at offscreen; otherwise both contexts race for the stream.
        if (request.region && request._targetHost !== "offscreen") {
          armHostHealth();
          isInit.current = true;
          pullStreamingData();
        }
      } else if (!request.region || (IS_OFFSCREEN_HOST && request.isTab)) {
        // Apply tabPreferred synchronously: chrome.storage.local.get races against
        // "loaded" and would set isTab.current incorrectly on the first playground attempt.
        if (typeof request.tabPreferred === "boolean") {
          tabPreferred.current = request.tabPreferred;
          console.info(
            "[CloudRecorder] tabPreferred from loaded message:",
            request.tabPreferred
          );
        }
        if (!tabPreferred.current) {
          isTab.current = request.isTab;
          recordingTabId.current = request.tabID || null;
          if (IS_OFFSCREEN_HOST && request.isTab && request.tabStreamId) {
            tabID.current = request.tabStreamId;
          } else if (request.isTab) {
            // offscreen doc delegates to SW (getStreamID branches on IS_OFFSCREEN_HOST); SW streamId is consumable here now isolation is gone
            getStreamID(request.tabID);
          }
        } else {
          isTab.current = false;
        }
        isInit.current = true;
        pullStreamingData();
      }
    } else if (request.type === "streaming-data") {
      if (!isInit.current) return;
      // Dedup: SW push + tab pull both deliver this by design.
      // Only mark received once we actually take the call, otherwise an
      // ignored delivery in the wrong context blocks the right one.
      const willHandle =
        (IS_IFRAME_CONTEXT && regionRef.current) ||
        (!IS_IFRAME_CONTEXT &&
          (!regionRef.current || (IS_OFFSCREEN_HOST && isTab.current)));
      if (!willHandle) return;
      // Same as `loaded`: BG's push retries until the recorder confirms.
      sendResponse?.({ ok: true });
      consumeStreamingData(request.data);
    } else if (request.type === "start-recording-tab") {
      if (!isInit.current) return;
      takeAttemptIdRef.current = request.recordingAttemptId || null;
      takeContextRef.current = null;
      if (initFailedRef.current) {
        sendResponse?.({ ok: true, ignored: "start-failed" });
        return;
      }

      chrome.storage.local.set({
        lastStartRecordingTabMessage: {
          ts: Date.now(),
          region: Boolean(request.region),
          isIframe: IS_IFRAME_CONTEXT,
        },
      });

      // The background re-checks a start nobody answered as possibly dead,
      // so say the start was taken even when it has to wait for uploaders.
      if (IS_IFRAME_CONTEXT) {
        if (request.region || target.current) {
          if (target.current) {
            regionRef.current = true;
          }
          pendingStartRef.current = true;
          pendingStartAttempts.current = 0;
          sendResponse?.({ ok: true, accepted: true, host: "iframe" });
          maybeStartRecording("start-message");
        }
      } else if (!regionRef.current || (IS_OFFSCREEN_HOST && isTab.current)) {
        pendingStartRef.current = true;
        pendingStartAttempts.current = 0;
        sendResponse?.({
          ok: true,
          accepted: true,
          host: IS_OFFSCREEN_HOST ? "offscreen" : "tab",
        });
        maybeStartRecording("start-message");
      }
    } else if (request.type === "restart-recording-tab") {
      if (!isInit.current) return;
      Promise.resolve(restartRecording())
        .then((restarted) => {
          if (!restarted) {
            sendResponse?.({
              ok: false,
              error: "restart-teardown-failed",
            });
            return;
          }
          sendResponse?.({ ok: true, restarted: true });
        })
        .catch((error) => {
          sendResponse?.({
            ok: false,
            error: error?.message || String(error),
          });
        });
      return true;
    } else if (request.type === "stop-recording-tab") {
      chrome.runtime.sendMessage({ type: "recorder-stop-received" }).catch(() => {});
      if (!isInit.current) {
        if (alreadyStoppingStopAck()) {
          sendResponse?.({ ok: true, alreadyStopping: true });
          return true;
        }
        return;
      }
      stopRecording(true, request.reason || "message-stop");
      sendResponse?.({ ok: true });
      return true;
    } else if (request.type === "park-for-next-take") {
      // The next take starts beside this one in the host document. Only a take
      // already draining after its scene stands down, so the new take gets the
      // uplink; one still finishing keeps going.
      if (
        !shouldParkForNextTake({
          reason: "new-recording-start",
          drainActive: drainActiveRef.current,
        })
      ) {
        sendResponse?.({ ok: true, parked: false });
        return false;
      }
      parkDrainForNextTake()
        .then(() => sendResponse?.({ ok: true, parked: true }))
        .catch(() => sendResponse?.({ ok: false, parked: false }));
      return true;
    } else if (request.type === "offscreen-shutdown") {
      const timeoutMs = Number(request.timeoutMs) || 20000;
      (async () => {
        try {
          if (
            shouldParkForNextTake({
              reason: request.reason,
              shouldFinalize: request.shouldFinalize,
              drainActive: drainActiveRef.current,
            })
          ) {
            await parkDrainForNextTake();
            return;
          }
          // Only cancel and discard send shouldFinalize:false.
          if (request.shouldFinalize === false) await markSessionDiscarded();
          if (isInit.current) {
            await stopRecording(
              request.shouldFinalize !== false,
              request.reason || "offscreen-shutdown"
            );
          }
          // An in-flight stop (e.g. the timer alarm) makes the call above a no-op;
          // ack after its finalize, within the timeout.
          if (request.shouldFinalize !== false && stopPromiseRef.current) {
            await Promise.race([
              stopPromiseRef.current.catch(() => {}),
              new Promise((resolve) => setTimeout(resolve, timeoutMs)),
            ]);
          }
          // Don't stop capture tracks here: it raced a slow start (isInit not
          // yet flipped, tracks live) and killed the capture mid-start.
          const drainPromise = Promise.all([
            // A deferred close in flight is part of the upload: wait for it.
            (request.shouldFinalize !== false &&
              deferredSettleRef.current?.promise) ||
              Promise.resolve(),
            screenUploader.current?.waitForPendingUploads?.() ??
              Promise.resolve(),
            cameraUploader.current?.waitForPendingUploads?.() ??
              Promise.resolve(),
            audioUploader.current?.waitForPendingUploads?.() ??
              Promise.resolve(),
          ]);
          await Promise.race([
            drainPromise,
            new Promise((resolve) => setTimeout(resolve, timeoutMs)),
          ]);
        } catch (err) {
          console.warn("[CloudRecorder] offscreen-shutdown error", err);
        } finally {
          chrome.runtime
            .sendMessage({ type: "offscreen-shutdown-complete" })
            .catch(() => {});
        }
      })();
      sendResponse?.({ ok: true, accepted: true });
      return true;
    } else if (request.type === "set-mic-active-tab") {
      if (!isInit.current) return;
      setMic(request);
    } else if (request.type === "set-audio-output-volume") {
      if (!isInit.current) return;
      setAudioOutputVolume(request.volume);
    } else if (request.type === "get-video-time") {
      if (!isInit.current) return;
      const videoTime = getActiveVideoTime() / 1000;
      sendResponse({ videoTime });
      return true;
    } else if (request.type === "pause-recording-tab") {
      if (!isInit.current) return;
      if (pausedStateRef.current) return;

      if (
        screenRecorder.current &&
        screenRecorder.current.state === "recording"
      ) {
        screenRecorder.current.pause();
      }
      if (
        cameraRecorder.current &&
        cameraRecorder.current.state === "recording"
      ) {
        cameraRecorder.current.pause();
      }
      if (
        audioRecorder.current &&
        audioRecorder.current.state === "recording"
      ) {
        audioRecorder.current.pause();
      }
      // Suspend the audio graph: WebAudio keeps the audio thread
      // ticking otherwise. Paired with resume below. Not while the mic file
      // records its own bus: Chrome's MP4 MediaRecorder on a destination whose
      // context was suspended and resumed collapsed every timestamp after the
      // resume (measured), so the graph keeps running and only the recorders
      // pause. The screen recorder drops audio while paused either way.
      if (
        aCtx.current &&
        aCtx.current.state === "running" &&
        !micBusLive.current
      ) {
        aCtx.current.suspend().catch(() => {});
      }

      const now = Date.now();
      if (!screenTimer.current.paused && screenTimer.current.start) {
        screenTimer.current.total += now - screenTimer.current.start;
        screenTimer.current.paused = true;
      }
      if (!cameraTimer.current.paused && cameraTimer.current.start) {
        cameraTimer.current.total += now - cameraTimer.current.start;
        cameraTimer.current.paused = true;
      }
      // Gated on the recorder: a pause landing during mic setup is skipped for
      // the mic alone, and the clock has to track the file, not the session.
      if (
        audioRecorder.current?.state === "paused" &&
        !audioTimer.current.paused &&
        audioTimer.current.start
      ) {
        audioTimer.current.total += now - audioTimer.current.start;
        audioTimer.current.paused = true;
      }
      pausedStateRef.current = true;
      void setRecordingTimingState({
        paused: true,
        pausedAt: now,
      });
      void persistSessionState({
        paused: true,
        pausedAt: now,
      });
    } else if (request.type === "resume-recording-tab") {
      if (!isInit.current) return;
      if (!pausedStateRef.current) return;

      // The mic file's bus has to be running before its recorder resumes.
      if (
        micBusLive.current &&
        aCtx.current &&
        aCtx.current.state === "suspended"
      ) {
        aCtx.current.resume().catch(() => {});
      }
      if (screenRecorder.current && screenRecorder.current.state === "paused") {
        screenRecorder.current.resume();
      }
      if (cameraRecorder.current && cameraRecorder.current.state === "paused") {
        cameraRecorder.current.resume();
      }
      if (audioRecorder.current && audioRecorder.current.state === "paused") {
        audioRecorder.current.resume();
      }
      // Resume the audio graph (paired with suspend in pause).
      if (aCtx.current && aCtx.current.state === "suspended") {
        aCtx.current.resume().catch(() => {});
      }

      const now = Date.now();
      if (screenTimer.current.paused) {
        screenTimer.current.start = now;
        screenTimer.current.paused = false;
      }
      if (cameraTimer.current.paused) {
        cameraTimer.current.start = now;
        cameraTimer.current.paused = false;
      }
      if (
        audioTimer.current.paused &&
        audioRecorder.current?.state === "recording"
      ) {
        audioTimer.current.start = now;
        audioTimer.current.paused = false;
      }
      pausedStateRef.current = false;
      void (async () => {
        try {
          const { pausedAt, totalPausedMs } = await chrome.storage.local.get([
            "pausedAt",
            "totalPausedMs",
          ]);
          const additional = pausedAt ? Math.max(0, now - pausedAt) : 0;
          await setRecordingTimingState({
            paused: false,
            pausedAt: null,
            totalPausedMs: (totalPausedMs || 0) + additional,
          });
          await persistSessionState({
            paused: false,
            resumedAt: now,
          });
        } catch (err) {
          console.warn("Failed to update resume timing state:", err);
        }
      })();
    } else if (request.type === "dismiss-recording") {
      if (!isInit.current) return;
      const dismissReason = request.reason || "dismiss-recording-msg";
      // Stopped to be saved: its uploads and scene request are a take being
      // saved, and a dismiss would abort and delete them (a cancel shortcut
      // pressed just after Stop). Ignored, as it is once the finalize starts.
      if (takeStoppedRef.current) {
        void emitUploadTelemetry("dismiss_ignored_take_stopped", {
          reason: dismissReason,
        });
        return;
      }
      // Cross-talk guard: a dismiss for a previous recording can
      // reach this recorder via the global recordingTab pointer.
      // Ignore when projectIds disagree; unknown ids are honored.
      const myProjectId = recorderSession.current?.projectId || null;
      const targetProjectId = request.projectId || null;
      if (myProjectId && targetProjectId && myProjectId !== targetProjectId) {
        console.warn(
          "[CloudRecorder] dismiss-recording ignored: project mismatch",
          { myProjectId, targetProjectId, reason: dismissReason }
        );
        void emitUploadTelemetry("dismiss_ignored_project_mismatch", {
          reason: dismissReason,
          targetProjectId,
        });
        return;
      }
      // The background asks (dismiss-recording-status) whether to hold its
      // teardown, and holds it until "done": the deletes have left the page.
      const dismissId = request.dismissId || null;
      const status = dismissId ? { id: dismissId, settled: false } : null;
      dismissStatusRef.current = status;
      const settle = () => {
        if (!status || status.settled) return;
        status.settled = true;
        try {
          chrome.runtime
            .sendMessage({
              type: DISMISS_PROGRESS_TYPE,
              dismissId,
              phase: "done",
            })
            ?.catch?.(() => {});
        } catch {}
      };
      dismissRecording(false, dismissReason, { onDeletesSettled: settle })
        .catch((err) => console.warn("[CloudRecorder] dismiss failed", err))
        .finally(settle);
    } else if (request.type === DISMISS_STATUS_TYPE) {
      // The recorder running that dismiss answers; so does a take stopped to
      // be saved. Any other context stays silent and the background tears down.
      const status = dismissStatusRef.current;
      if (status && request.dismissId && status.id === request.dismissId) {
        sendResponse?.({ deleting: !status.settled });
        return false;
      }
      // Asked by the attempt it belongs to: a newer Start's dismiss names its own.
      if (
        takeSavingRef.current &&
        request.attemptId &&
        request.attemptId === takeAttemptIdRef.current
      ) {
        sendResponse?.({ deleting: false, saving: true });
      }
      return false;
    } else if (request.type === "retry-finalize") {
      // Every finishing take in the host hears this; only one that failed acts.
      if (
        currentTakeFrameId() &&
        !finalizeFailureRef.current &&
        !deferredFinalizeRef.current
      ) {
        return false;
      }
      retryFinalize();
      sendResponse?.({ ok: true });
      return true;
    } else if (request.type === "export-finalize-diagnostics") {
      if (currentTakeFrameId() && !finalizeFailureRef.current) return false;
      exportFinalizeDiagnostics(finalizeFailureRef.current);
      sendResponse?.({ ok: true });
      return true;
    }
  }, []);

  useEffect(() => {
    chrome.storage.local.get(["tabPreferred"], (result) => {
      tabPreferred.current = result.tabPreferred;
    });

    chrome.runtime.onMessage.addListener(onMessage);
    return () => chrome.runtime.onMessage.removeListener(onMessage);
  }, []);

  return (
    <RecorderUI
      started={started}
      isTab={isTab.current}
      initProject={initProject}
      finalizeFailure={finalizeFailure}
      retryingFinalize={retryingFinalize}
      onRetryFinalize={retryFinalize}
      onExportDiagnostics={() =>
        exportFinalizeDiagnostics(finalizeFailureRef.current)
      }
    />
  );
};

export default CloudRecorder;
