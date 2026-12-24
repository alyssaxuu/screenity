import { startRecorderSession } from "./openRecorderTab";
import { perfMark } from "../../utils/perfMarks";
import { checkProGate } from "../auth/proGate";
import { loginWithWebsite } from "../auth/loginWithWebsite";
import { sendMessageTab } from "../tabManagement";
import { releaseAttemptClaim } from "./attemptLock";
import { dispatchLocal } from "../../../messaging/messageRouter";

const CLOUD_FEATURES_ENABLED =
  process.env.SCREENITY_ENABLE_CLOUD_FEATURES === "true";
// Content asks the gate moments before it sends desktop-capture.
const PRO_GATE_REUSE_MS = 60 * 1000;

// Left pending, a refused start shows "Starting" until the watchdog fails it at 60s.
const refuseStart = async (request, message) => {
  await chrome.storage.local.set({ pendingRecording: false });
  // No id means content's claim failed; an id-less release would drop
  // whatever claim is current, possibly another tab's start.
  if (request?.claimedId) {
    await releaseAttemptClaim(request.claimedId).catch(() => {});
  }
  if (typeof request?.initiatingTabId === "number") {
    // A region start sent its crop target first, so its picker may be open.
    sendMessageTab(request.initiatingTabId, {
      ...message,
      region: Boolean(request?.region),
    }).catch(() => {});
  }
};

export const desktopCapture = async (request) => {
  perfMark("BG.desktopCapture.enter", {
    region: Boolean(request?.region),
    camera: Boolean(request?.camera),
    customRegion: Boolean(request?.customRegion),
  });
  console.log("[Screenity][desktopCapture] entered", request);
  // batched: two sequential gets added 80-160ms of storage-queue latency
  const { onboarding } = await chrome.storage.local.get(["onboarding"]);

  // onboarding gate: prevent recorder tab opening behind the Welcome splash
  if (onboarding === true) {
    perfMark("BG.desktopCapture.blocked-by-onboarding");
    console.log(
      "[Screenity][desktopCapture] blocked: onboarding active",
    );
    await refuseStart(request, { type: "onboarding-blocked" });
    return;
  }

  // Backstop for any start that did not come through content's own gate.
  const gate = await checkProGate({
    login: loginWithWebsite,
    storage: chrome.storage.local,
    cloud: CLOUD_FEATURES_ENABLED,
    maxAgeMs: PRO_GATE_REUSE_MS,
  }).catch(() => ({ blocked: false }));
  if (gate.blocked) {
    perfMark("BG.desktopCapture.blocked-by-pro-gate");
    await refuseStart(request, { type: "pro-gate-blocked", verdict: gate });
    return;
  }

  chrome.storage.local.set({ sendingChunks: false });

  // getCurrentTab uses lastFocusedWindow which races with editor-open focus pulls;
  // prefer the explicit sender tab id
  const initiatingTabId =
    typeof request?.initiatingTabId === "number"
      ? request.initiatingTabId
      : null;

  // The sender doesn't await this, so an uncaught throw leaves the start pending.
  startRecorderSession(request, initiatingTabId).catch((err) => {
    console.error("[Screenity][desktopCapture] start failed", err);
    void dispatchLocal({
      type: "recording-error",
      error: "stream-error",
      why: "start session failed: " + String(err?.message || err),
      errorCode: "REC_START_SESSION_THREW",
    });
  });
};
