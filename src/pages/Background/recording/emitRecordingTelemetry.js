// SW analog of emitUploadTelemetry; fire-and-forget to /log/upload-event.

const API_BASE = process.env.SCREENITY_API_BASE_URL;
const ENDPOINT = `${API_BASE}/log/upload-event`;

let disabled = false;

const getOsName = () => {
  const p =
    (typeof navigator !== "undefined" && navigator.platform) || "";
  if (p.includes("Mac")) return "macOS";
  if (p.includes("Win")) return "Windows";
  if (p.includes("Linux")) return "Linux";
  return "Other";
};

const getBrowserName = () => {
  const ua =
    (typeof navigator !== "undefined" && navigator.userAgent) || "";
  if (ua.includes("Edg/")) return "Edge";
  if (ua.includes("Chrome/")) return "Chrome";
  if (ua.includes("Firefox/")) return "Firefox";
  if (ua.includes("Safari/") && !ua.includes("Chrome/")) return "Safari";
  return "Other";
};

const getBrowserMajor = () => {
  const ua =
    (typeof navigator !== "undefined" && navigator.userAgent) || "";
  const m = ua.match(/Chrome\/([0-9]+)/);
  return m ? parseInt(m[1], 10) : null;
};

export const emitRecordingTelemetry = async (eventType, extra = {}) => {
  if (disabled) return;
  if (!API_BASE) return;
  try {
    const snap = await chrome.storage.local.get([
      "recordingSessionId",
      "recorderSession",
      "screenityToken",
    ]);
    // Signed out means nothing is sent: the server only takes this with the
    // extension token, never the website cookie.
    if (!snap.screenityToken) return;
    const session = snap.recorderSession || null;
    // A recovery pass is about an earlier take. With no id of its own it goes
    // unscoped rather than borrowing the live take's.
    const unscoped =
      eventType === "recording_forensic_event" && extra.name === "mic-recovery";
    const recordingSessionId =
      extra.recordingSessionId ||
      (unscoped
        ? null
        : session?.recordingSessionId ||
          session?.id ||
          snap.recordingSessionId ||
          null);
    if (!recordingSessionId && !unscoped) return;

    const screenUploader = session?.tracks?.screen?.uploader || null;
    const cameraUploader = session?.tracks?.camera?.uploader || null;
    // The early beacons fire before this attempt has a session doc, so a
    // recorderSession in storage is the prior recording's. Skip the fallback
    // so we don't tag the beacon with a stale mediaId.
    const isEarlyBeacon =
      eventType === "recording_initiated_beacon" ||
      eventType === "recording_click_beacon" ||
      // Keyed on the attempt id from the click on, like the beacons.
      eventType === "recording_signals" ||
      (eventType === "recording_forensic_event" &&
        (extra.name === "cloud-startup-failure" ||
          extra.name === "stale-take-cleared" ||
          extra.name === "start-stuck" ||
          extra.name === "start-failed" ||
          // About an earlier take: the live session's ids would mislabel it.
          extra.name === "mic-recovery"));
    const mediaId =
      extra.mediaId ||
      (isEarlyBeacon
        ? null
        : screenUploader?.mediaId || cameraUploader?.mediaId || null);

    const extVersion = chrome?.runtime?.getManifest?.()?.version || null;

    const requestRecordingId =
      extra.recordingId ||
      mediaId ||
      recordingSessionId ||
      (unscoped ? `mic-recovery:${extra.projectId || "unknown"}` : null);

    const body = JSON.stringify({
      recordingId: requestRecordingId,
      recordingSessionId,
      projectId: extra.projectId || (isEarlyBeacon ? null : session?.projectId) || null,
      sceneId: extra.sceneId || (isEarlyBeacon ? null : session?.sceneId) || null,
      mediaId,
      source: "extension",
      extVersion,
      env: {
        os: getOsName(),
        browser: getBrowserName(),
        browserMajor: getBrowserMajor(),
        appVersion: extVersion || null,
      },
      event: {
        type: eventType,
        t: Date.now(),
        ...extra,
        recordingSessionId,
        projectId: extra.projectId || (isEarlyBeacon ? null : session?.projectId) || null,
        sceneId: extra.sceneId || (isEarlyBeacon ? null : session?.sceneId) || null,
        mediaId,
      },
    });

    const headers = {
      "Content-Type": "application/json",
      "x-screenity-source": "extension",
    };
    if (extVersion) headers["x-screenity-ext-version"] = String(extVersion);
    headers.Authorization = `Bearer ${snap.screenityToken}`;

    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers,
      credentials: "omit",
      keepalive: true,
      body,
    });
    if (res.status === 404 || res.status === 405 || res.status === 413) {
      // 413 means the payload is too big; stop sending until a redeploy.
      disabled = true;
    }
  } catch {
    // best-effort
  }
};
