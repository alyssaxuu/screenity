// Prod telemetry for what became of a separated mic. Both upload-event shapers
// pass `reason` and `errMsg` through but drop unknown fields, so the detail is
// packed into errMsg. Enums, ids and numbers only.

const clip = (v, n = 80) => String(v).slice(0, n);
const num = (v) => (Number.isFinite(v) ? Math.round(v) : "na");
const flag = (v) => (v ? 1 : 0);

// result: attached | skipped | failed | threw
export const micOutcomeFields = ({
  result,
  reason = null,
  willUploadMic,
  separated,
  micRecorded,
  bytes,
  mediaId = null,
  ms = null,
}) => ({
  reason: reason ? `${result}:${clip(reason)}` : result,
  errMsg: [
    `result=${result}`,
    `will=${flag(willUploadMic)}`,
    `sep=${flag(separated)}`,
    `mic=${flag(micRecorded)}`,
    `bytes=${num(bytes)}`,
    `media=${mediaId ? clip(mediaId, 40) : "na"}`,
    `ms=${num(ms)}`,
  ].join(" "),
});

// One recovery pass over one marker.
export const micRecoveryFields = (marker, res, now = Date.now()) => ({
  name: "mic-recovery",
  recordingSessionId: marker?.chunkTagId || marker?.sessionId || null,
  projectId: marker?.projectId || null,
  sceneId: marker?.sceneId || null,
  ...(marker?.targetMediaId ? { mediaId: String(marker.targetMediaId) } : {}),
  reason: res?.ok
    ? res.attached === false
      ? "settled"
      : "attached"
    : clip(res?.reason || "unknown"),
  errMsg: [
    `ran=${flag(res?.ran)}`,
    `ok=${flag(res?.ok)}`,
    `attempts=${num(Number(marker?.attempts || 0))}`,
    `serverFails=${num(Number(marker?.serverFails || 0))}`,
    `backend=${marker?.backend || "na"}`,
    `awaitScene=${flag(marker?.awaitScene)}`,
    `reused=${flag(marker?.uploadedMediaId)}`,
    `resolved=${res?.resolvedBy || "na"}`,
    `ageMin=${num((now - Number(marker?.at || now)) / 60000)}`,
  ].join(" "),
});
