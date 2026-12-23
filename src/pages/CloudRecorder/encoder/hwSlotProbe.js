// Probes HW H.264 slot availability via isConfigSupported. Screen +
// camera each want a slot; returned separately so chooseEncoder can
// fall camera back to MediaRecorder/VP9 when only one slot is free.

// 4 Mbps baseline; real encoder uses the configured bitrate later.
const PROBE_BITRATE = 4_000_000;

// 64002A = High L4.2, 42E028 = Baseline L4.0 (Main 4D... omitted: silent-no-output
// bug on Chromium's Windows MFT wrapper, accepts encode() but emits no chunks).
const CODEC_CANDIDATES = [
  "avc1.64002A",
  "avc1.42E028",
];

const HW_OPTIONS = ["prefer-hardware", "no-preference"];

const buildVideoConfig = ({ codec, width, height, framerate, hwOption }) => ({
  codec,
  width,
  height,
  bitrate: PROBE_BITRATE,
  framerate,
  bitrateMode: "constant",
  latencyMode: "realtime",
  hardwareAcceleration: hwOption,
});

// Try codec × hw-option until one reports supported. SW-only H.264
// still gets WebCodecs (more reliable than MediaRecorder VP9, also SW).
// "all-mr" triggers only when every combo fails.
const probeOne = async (label, { width, height, framerate }) => {
  if (typeof VideoEncoder === "undefined") {
    return { label, supported: false, reason: "VideoEncoder unavailable" };
  }
  const attempts = [];
  for (const codec of CODEC_CANDIDATES) {
    for (const hwOption of HW_OPTIONS) {
      const config = buildVideoConfig({
        codec,
        width,
        height,
        framerate,
        hwOption,
      });
      try {
        const result = await VideoEncoder.isConfigSupported(config);
        attempts.push({
          codec,
          hwOption,
          supported: Boolean(result?.supported),
        });
        if (result?.supported) {
          return {
            label,
            supported: true,
            configResolved: result.config || config,
            attempts,
          };
        }
      } catch (err) {
        attempts.push({
          codec,
          hwOption,
          supported: false,
          error: String(err?.message || err),
        });
      }
    }
  }
  return { label, supported: false, attempts };
};

// Two-encoder concurrency probe. isConfigSupported reports each
// encoder independently; both can return supported on a one-slot HW
// (macOS especially), where the second silently falls back to
// software and runs at ~4fps. Open two real encoders and check both
// emit at rate; if the second is >2x slower, force camera onto
// MediaRecorder. 30 frames (~1s) because 8 missed it (keyframe
// buffering hides asymmetry until ~500ms in). Memoized. The timeout is checked
// between frames; the flush wait and the late-output grace come on top, so a
// probe can run to about 2.8s.
const CONCURRENT_FRAME_COUNT = 30;
const CONCURRENT_TIMEOUT_MS = 2500;
// Windows D3D11 HW encoder (crbug 1504122) crashes when frames pile into
// encode() without awaiting. Cap queue depth and yield so it can drain.
const CONCURRENT_QUEUE_YIELD_EVERY = 5;
const CONCURRENT_MAX_QUEUE_DEPTH = 16;
// The macOS probe paces frames instead of bursting them: a setTimeout(0) burst
// never lets encodeQueueSize drop, so it "overflows" (5/10/15/20) on every machine.
// 2x the capture rate with the lag allowance below means ~1.67x real time to pass.
const CONCURRENT_PACE_FACTOR = 2;
const CONCURRENT_PACE_MIN_FPS = 30;
const CONCURRENT_FLUSH_MIN_MS = 500;
// Max growth in each encoder's lag (chunk out after frame in). Growth, because a
// cold encoder's first chunk can take 250ms. Draining late still fails: the camera
// can't move to software mid-take (the file keeps the first encoder's avcC).
const CONCURRENT_LAG_GROWTH_MAX_MS = 100;
const CONCURRENT_MISSING_CHUNKS_MAX = 1;
// Late output callbacks (crbug 529852980, see probeSingleHw): wait this long
// before counting a short pair as missing chunks.
const CONCURRENT_LATE_OUTPUT_MS = 150;

// The burst probe: Windows and Linux always, macOS when the server switches the
// hardware camera off.
const probeConcurrentHwBurst = async ({ codec, framerate }) => {
  if (
    typeof VideoEncoder === "undefined" ||
    typeof VideoFrame === "undefined" ||
    typeof OffscreenCanvas === "undefined"
  ) {
    return { ran: false, reason: "no-webcodecs" };
  }
  const width = 1280;
  const height = 720;
  const config = {
    codec,
    width,
    height,
    bitrate: PROBE_BITRATE,
    framerate,
    bitrateMode: "constant",
    latencyMode: "realtime",
    hardwareAcceleration: "prefer-hardware",
  };
  const makeEncoder = () => {
    let chunks = 0;
    let error = null;
    const encoder = new VideoEncoder({
      output: () => {
        chunks += 1;
      },
      error: (err) => {
        error = String(err?.message || err);
      },
    });
    try {
      encoder.configure(config);
    } catch (err) {
      try {
        encoder.close();
      } catch {}
      return null;
    }
    return {
      encoder,
      getChunks: () => chunks,
      getError: () => error,
      close: () => {
        try {
          encoder.close();
        } catch {}
      },
    };
  };

  const a = makeEncoder();
  const b = makeEncoder();
  if (!a || !b) {
    a?.close();
    b?.close();
    return { ran: false, reason: "configure-failed" };
  }

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    a.close();
    b.close();
    return { ran: false, reason: "no-2d-context" };
  }
  const started =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  let queueOverflow = false;
  let framesSubmitted = 0;
  for (let i = 0; i < CONCURRENT_FRAME_COUNT; i++) {
    ctx.fillStyle = `hsl(${(i * 31) % 360}, 50%, 40%)`;
    ctx.fillRect(0, 0, width, height);
    const ts = Math.round((i * 1_000_000) / framerate);
    const dur = Math.round(1_000_000 / framerate);
    try {
      const frameA = new VideoFrame(canvas, {
        timestamp: ts,
        duration: dur,
      });
      a.encoder.encode(frameA, { keyFrame: i === 0 });
      frameA.close();
    } catch {}
    try {
      const frameB = new VideoFrame(canvas, {
        timestamp: ts,
        duration: dur,
      });
      b.encoder.encode(frameB, { keyFrame: i === 0 });
      frameB.close();
    } catch {}
    framesSubmitted = i + 1;

    // Yield every N frames so the encoder can drain. If either queue runs past
    // the cap, HW is starved: bail and let the caller treat it as not-concurrent.
    if (i % CONCURRENT_QUEUE_YIELD_EVERY === CONCURRENT_QUEUE_YIELD_EVERY - 1) {
      await new Promise((r) => setTimeout(r, 0));
      let qa = 0;
      let qb = 0;
      try {
        qa = a.encoder?.encodeQueueSize ?? 0;
        qb = b.encoder?.encodeQueueSize ?? 0;
      } catch {}
      if (
        qa > CONCURRENT_MAX_QUEUE_DEPTH ||
        qb > CONCURRENT_MAX_QUEUE_DEPTH
      ) {
        queueOverflow = true;
        break;
      }
    }
  }
  try {
    await Promise.race([
      Promise.allSettled([a.encoder.flush(), b.encoder.flush()]),
      new Promise((r) => setTimeout(r, CONCURRENT_TIMEOUT_MS)),
    ]);
  } catch {}
  const elapsed =
    (typeof performance !== "undefined" ? performance.now() : Date.now()) -
    started;
  const aChunks = a.getChunks();
  const bChunks = b.getChunks();
  a.close();
  b.close();
  // Healthy dual-HW: both encoders emit close to the input frame count.
  // We require at least 4 chunks from each (allowing for encoder
  // buffering of the last keyframe close-out). A 2x ratio is the
  // tripwire: anything worse means the second encoder is starved.
  // Queue overflow is itself a not-concurrent signal: HW couldn't drain.
  const minPerEncoder = 4;
  const concurrent =
    !queueOverflow &&
    aChunks >= minPerEncoder &&
    bChunks >= minPerEncoder &&
    Math.max(aChunks, bChunks) / Math.max(1, Math.min(aChunks, bChunks)) < 2;
  return {
    ran: true,
    concurrent,
    aChunks,
    bChunks,
    framesSubmitted,
    queueOverflow,
    elapsedMs: Math.round(elapsed),
  };
};

const probeConcurrentHwPaced = async ({ codec, framerate }) => {
  if (
    typeof VideoEncoder === "undefined" ||
    typeof VideoFrame === "undefined" ||
    typeof OffscreenCanvas === "undefined"
  ) {
    return { ran: false, reason: "no-webcodecs" };
  }
  const width = 1280;
  const height = 720;
  const config = {
    codec,
    width,
    height,
    bitrate: PROBE_BITRATE,
    framerate,
    bitrateMode: "constant",
    latencyMode: "realtime",
    hardwareAcceleration: "prefer-hardware",
  };
  const now = () =>
    typeof performance !== "undefined" ? performance.now() : Date.now();
  const makeEncoder = () => {
    let chunks = 0;
    let firstOutAt = null;
    let lastOutAt = null;
    let error = null;
    const encoder = new VideoEncoder({
      output: () => {
        chunks += 1;
        lastOutAt = now();
        if (firstOutAt === null) firstOutAt = lastOutAt;
      },
      error: (err) => {
        error = String(err?.message || err);
      },
    });
    try {
      encoder.configure(config);
    } catch (err) {
      try {
        encoder.close();
      } catch {}
      return null;
    }
    return {
      encoder,
      getChunks: () => chunks,
      getFirstOutAt: () => firstOutAt,
      getLastOutAt: () => lastOutAt,
      getError: () => error,
      close: () => {
        try {
          encoder.close();
        } catch {}
      },
    };
  };

  const a = makeEncoder();
  const b = makeEncoder();
  if (!a || !b) {
    a?.close();
    b?.close();
    return { ran: false, reason: "configure-failed" };
  }

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    a.close();
    b.close();
    return { ran: false, reason: "no-2d-context" };
  }
  const started = now();
  const paceMs = Math.max(
    5,
    Math.round(
      1000 /
        (Math.max(CONCURRENT_PACE_MIN_FPS, framerate) * CONCURRENT_PACE_FACTOR),
    ),
  );
  const queueDepth = () => {
    try {
      return Math.max(
        a.encoder?.encodeQueueSize ?? 0,
        b.encoder?.encodeQueueSize ?? 0,
      );
    } catch {
      return 0;
    }
  };
  let queueOverflow = false;
  let timedOut = false;
  let fellBehind = false;
  // Time the feed waited at the cap after both encoders had output. Counted
  // into lag growth: the wait delays the submits that lag is measured from.
  let heldBackMs = 0;
  const bothWarm = () =>
    a.getFirstOutAt() !== null && b.getFirstOutAt() !== null;
  let framesSubmitted = 0;
  let firstSubmitAt = null;
  let lastSubmitAt = started;
  for (let i = 0; i < CONCURRENT_FRAME_COUNT; i++) {
    // Throttled timers can stretch the feed; record start waits on it.
    if (now() - started > CONCURRENT_TIMEOUT_MS) {
      timedOut = true;
      break;
    }
    ctx.fillStyle = `hsl(${(i * 31) % 360}, 50%, 40%)`;
    ctx.fillRect(0, 0, width, height);
    const ts = Math.round((i * 1_000_000) / framerate);
    const dur = Math.round(1_000_000 / framerate);
    try {
      const frameA = new VideoFrame(canvas, {
        timestamp: ts,
        duration: dur,
      });
      a.encoder.encode(frameA, { keyFrame: i === 0 });
      frameA.close();
    } catch {}
    try {
      const frameB = new VideoFrame(canvas, {
        timestamp: ts,
        duration: dur,
      });
      b.encoder.encode(frameB, { keyFrame: i === 0 });
      frameB.close();
    } catch {}
    framesSubmitted = i + 1;
    lastSubmitAt = now();
    if (firstSubmitAt === null) firstSubmitAt = lastSubmitAt;

    // Never feed past the cap (the D3D11 guard). A cold start fills the queue and a
    // healthy pair drains it within a frame or two of warming up, so a longer wait
    // once both are warm means one cannot keep up.
    await new Promise((r) => setTimeout(r, paceMs));
    while (queueDepth() > CONCURRENT_MAX_QUEUE_DEPTH) {
      if (now() - started > CONCURRENT_TIMEOUT_MS) {
        queueOverflow = true;
        break;
      }
      const warm = bothWarm();
      const waitFrom = now();
      await new Promise((r) => setTimeout(r, paceMs));
      if (warm) heldBackMs += now() - waitFrom;
      if (heldBackMs > CONCURRENT_LAG_GROWTH_MAX_MS) {
        fellBehind = true;
        break;
      }
    }
    if (queueOverflow || fellBehind) break;
  }
  try {
    await Promise.race([
      Promise.allSettled([a.encoder.flush(), b.encoder.flush()]),
      new Promise((r) =>
        setTimeout(
          r,
          Math.max(
            CONCURRENT_FLUSH_MIN_MS,
            CONCURRENT_TIMEOUT_MS - (now() - started),
          ),
        ),
      ),
    ]);
  } catch {}
  const short = (enc) =>
    enc.getChunks() < framesSubmitted - CONCURRENT_MISSING_CHUNKS_MAX;
  if (!fellBehind && (short(a) || short(b))) {
    await new Promise((r) => setTimeout(r, CONCURRENT_LATE_OUTPUT_MS));
  }
  const elapsed = now() - started;
  const aChunks = a.getChunks();
  const bChunks = b.getChunks();
  const aError = a.getError();
  const bError = b.getError();
  // Lag of the last chunk minus lag of the first, plus any time the feed was
  // held back for it: how far it fell behind the paced feed.
  const lagGrowthMs = (enc) =>
    enc.getLastOutAt() === null || firstSubmitAt === null
      ? null
      : Math.round(
          enc.getLastOutAt() -
            lastSubmitAt -
            (enc.getFirstOutAt() - firstSubmitAt) +
            heldBackMs,
        );
  const aLagGrowthMs = lagGrowthMs(a);
  const bLagGrowthMs = lagGrowthMs(b);
  a.close();
  b.close();
  // The burst probe's checks (4-chunk floor, 2x ratio, overflow), plus keeping up.
  const minPerEncoder = 4;
  const keptUp = (chunks, lag) =>
    chunks >= framesSubmitted - CONCURRENT_MISSING_CHUNKS_MAX &&
    lag !== null &&
    lag <= CONCURRENT_LAG_GROWTH_MAX_MS;
  const concurrent =
    !queueOverflow &&
    !timedOut &&
    !fellBehind &&
    !aError &&
    !bError &&
    aChunks >= minPerEncoder &&
    bChunks >= minPerEncoder &&
    Math.max(aChunks, bChunks) / Math.max(1, Math.min(aChunks, bChunks)) < 2 &&
    keptUp(aChunks, aLagGrowthMs) &&
    keptUp(bChunks, bLagGrowthMs);
  return {
    ran: true,
    concurrent,
    aChunks,
    bChunks,
    framesSubmitted,
    queueOverflow,
    timedOut,
    fellBehind,
    heldBackMs: Math.round(heldBackMs),
    aError,
    bError,
    aLagGrowthMs,
    bLagGrowthMs,
    elapsedMs: Math.round(elapsed),
  };
};

// Output-liveness probe for screen-only recordings, which skip the concurrent
// probe and pick an encoder on isConfigSupported alone: that misses a HW encoder
// that configures cleanly but emits zero chunks (the "28-byte empty recording" bug).
const SINGLE_FRAME_COUNT = 30;
const SINGLE_TIMEOUT_MS = 2500;
const SINGLE_MIN_CHUNKS = 4;

const probeSingleHw = async ({ codec, framerate }) => {
  if (
    typeof VideoEncoder === "undefined" ||
    typeof VideoFrame === "undefined" ||
    typeof OffscreenCanvas === "undefined"
  ) {
    return { ran: false, reason: "no-webcodecs" };
  }
  const width = 1280;
  const height = 720;
  const config = {
    codec,
    width,
    height,
    bitrate: PROBE_BITRATE,
    framerate,
    bitrateMode: "constant",
    latencyMode: "realtime",
    hardwareAcceleration: "prefer-hardware",
  };
  let chunks = 0;
  let error = null;
  let encoder = null;
  try {
    encoder = new VideoEncoder({
      output: () => {
        chunks += 1;
      },
      error: (err) => {
        error = String(err?.message || err);
      },
    });
    encoder.configure(config);
  } catch (err) {
    try {
      encoder?.close();
    } catch {}
    return { ran: false, reason: "configure-failed" };
  }
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    try {
      encoder.close();
    } catch {}
    return { ran: false, reason: "no-2d-context" };
  }
  for (let i = 0; i < SINGLE_FRAME_COUNT; i++) {
    ctx.fillStyle = `hsl(${(i * 31) % 360}, 50%, 40%)`;
    ctx.fillRect(0, 0, width, height);
    const ts = Math.round((i * 1_000_000) / framerate);
    const dur = Math.round(1_000_000 / framerate);
    try {
      const frame = new VideoFrame(canvas, { timestamp: ts, duration: dur });
      encoder.encode(frame, { keyFrame: i === 0 });
      frame.close();
    } catch {}
    // Same D3D11-crash guard as the concurrent probe: yield so encode() drains.
    if (i % CONCURRENT_QUEUE_YIELD_EVERY === CONCURRENT_QUEUE_YIELD_EVERY - 1) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  try {
    await Promise.race([
      encoder.flush(),
      new Promise((r) => setTimeout(r, SINGLE_TIMEOUT_MS)),
    ]);
  } catch {}
  // Output (and error) callbacks can land AFTER flush() resolves on some
  // Chrome versions (crbug 529852980, fixed only ~M149); a too-tight read
  // would undercount a healthy encoder's chunks and false-flag it dead.
  await new Promise((r) => setTimeout(r, 150));
  const emitted = chunks;
  try {
    encoder.close();
  } catch {}
  return {
    ran: true,
    alive: emitted >= SINGLE_MIN_CHUNKS,
    chunks: emitted,
    error,
  };
};

// MP4 carries AAC audio. probeOne only verifies the H.264 *video* encoder, so
// a build that encodes H.264 but not AAC (some Chromium builds without
// proprietary codecs) would pick the WebCodecs MP4 path and then silently drop
// audio. AAC support is device-global, so probe it once; when missing,
// chooseEncoder routes video tracks to MediaRecorder (VP9-WebM), which records
// audio natively. isConfigSupported-only, matching the video probe's style.
const AAC_PROBE_CONFIG = {
  codec: "mp4a.40.2",
  sampleRate: 48000,
  numberOfChannels: 2,
  bitrate: 128000,
};

const probeAacSupported = async () => {
  if (typeof AudioEncoder === "undefined") return false;
  try {
    const support = await AudioEncoder.isConfigSupported(AAC_PROBE_CONFIG);
    return Boolean(support?.supported);
  } catch {
    return false;
  }
};

// Server kill switch (verify user.flags.macCameraHardware, mirrored by
// Background/auth/serverFlags.js). Only an explicit false turns the Mac
// hardware camera off and restores the burst probe; missing means on.
export const MAC_CAMERA_HARDWARE_FLAG_KEY = "macCameraHardware";

export const probeHwSlots = async ({
  framerate = 30,
} = {}) => {
  // Probe at 720p baseline; modern HW that encodes 720p H.264 handles
  // anything we'd capture. Probing at the real resolution is flaky:
  // getSettings() lies during track warmup, and headless Chromium
  // rejects 1080p that the real encoder accepts once started.
  const screenProbe = await probeOne("screen", {
    width: 1280,
    height: 720,
    framerate,
  });
  const cameraProbe = await probeOne("camera", {
    width: 1280,
    height: 720,
    framerate,
  });

  // Two hardware encoders hold 30 fps each on Apple silicon and software h264 costs
  // a third of a core or more, so a Mac that passes the paced probe uses hardware.
  // VideoToolbox has been known to lock up, hence the server switch.
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const isMacUA = /Mac OS X|Macintosh/i.test(ua);
  // Read only on macOS: elsewhere it changes nothing, and record start waits.
  let macCameraHardwareFlag = isMacUA;
  if (isMacUA) {
    try {
      const s =
        typeof chrome !== "undefined" && chrome.storage && chrome.storage.local
          ? await chrome.storage.local.get([MAC_CAMERA_HARDWARE_FLAG_KEY])
          : {};
      macCameraHardwareFlag = s?.[MAC_CAMERA_HARDWARE_FLAG_KEY] !== false;
    } catch {}
  }
  const pacedMacProbe = isMacUA && macCameraHardwareFlag;

  // Second stage: both probes can claim supported while only one HW
  // slot exists per process (macOS especially). Diag showed camera
  // at 4fps SW fallback in this case.
  let concurrentProbe = null;
  if (screenProbe.supported && cameraProbe.supported) {
    const codec =
      screenProbe.configResolved?.codec ||
      cameraProbe.configResolved?.codec ||
      CODEC_CANDIDATES[0];
    try {
      concurrentProbe = pacedMacProbe
        ? await probeConcurrentHwPaced({ codec, framerate })
        : await probeConcurrentHwBurst({ codec, framerate });
    } catch {
      concurrentProbe = { ran: false, reason: "exception" };
    }
  }

  // Screen HW output-liveness, gated behind screenHwOutputProbe (default off).
  // If the screen encoder emits no real chunks, record with software H.264 (same
  // MP4 container) instead of an empty file.
  let screenPreferSoftware = false;
  let screenProbe2 = null;
  if (screenProbe.supported) {
    let enableScreenProbe = false;
    try {
      const s =
        typeof chrome !== "undefined" && chrome.storage && chrome.storage.local
          ? await chrome.storage.local.get(["screenHwOutputProbe"])
          : {};
      enableScreenProbe = Boolean(s.screenHwOutputProbe);
    } catch {}
    if (enableScreenProbe) {
      // Fresh probe rather than reusing the concurrent probe's count: that count
      // was taken under camera contention, and at record time the camera may
      // run software (below), leaving the screen encoder the HW slot to itself.
      const screenCodec =
        screenProbe.configResolved?.codec || CODEC_CANDIDATES[0];
      try {
        screenProbe2 = await probeSingleHw({
          codec: screenCodec,
          framerate,
        });
      } catch {
        screenProbe2 = { ran: false, reason: "exception" };
      }
      screenPreferSoftware = Boolean(
        screenProbe2?.ran && screenProbe2.alive === false,
      );
    }
  }

  // cameraHw=false still records via WebCodecs SW (same h264 MP4).
  // Only flip to MediaRecorder when isConfigSupported itself fails.
  const cameraHwAvailable =
    cameraProbe.supported &&
    (!concurrentProbe || !concurrentProbe.ran || concurrentProbe.concurrent);

  // Force SW h264 for the camera on macOS (unless the switch is on and the paced
  // probe ran and showed both encoders keeping up), or when the concurrent
  // probe showed HW starvation. Same h264 MP4 output, just SW backend.
  const cameraPreferSoftware = pacedMacProbe
    ? concurrentProbe?.concurrent !== true
    : isMacUA ||
      Boolean(concurrentProbe?.ran && concurrentProbe.concurrent === false);

  // cameraHw is "viable for WebCodecs encoding". Software h264 still
  // counts; server only cares about the bitstream, not the backend.
  // The only way cameraHw becomes false is if isConfigSupported itself
  // rejected every codec candidate at the individual probe step.
  const cameraHwViable = cameraProbe.supported;

  const aacSupported = await probeAacSupported();

  return {
    screen: screenProbe,
    camera: cameraProbe,
    concurrentProbe,
    screenProbe2,
    summary: {
      screenHw: screenProbe.supported,
      cameraHw: cameraHwViable,
      aacSupported,
      cameraHwAvailable,
      cameraHwAdvertised: cameraProbe.supported,
      cameraPreferSoftware,
      screenPreferSoftware,
      concurrent: concurrentProbe?.concurrent ?? null,
      concurrentRan: Boolean(concurrentProbe?.ran),
      isMacUA,
      macCameraHardwareFlag,
      // - dual-hw                    → both encoders WebCodecs, both HW
      // - dual-webcodecs-camera-sw   → both encoders WebCodecs, camera SW
      //                                (Mac or HW-contended hardware)
      // - screen-hw-camera-mr        → only screen can use h264; camera
      //                                falls back to MediaRecorder VP9
      // - all-mr                     → no WebCodecs h264 support at all
      mode: screenProbe.supported
        ? cameraHwViable
          ? cameraPreferSoftware
            ? "dual-webcodecs-camera-sw"
            : "dual-hw"
          : "screen-hw-camera-mr"
        : "all-mr",
    },
  };
};
