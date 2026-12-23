// AAC encoders emit priming before the first real sample, and
// WebCodecs neither reports it nor corrects for it, so audio plays late by that
// much (2112 samples, 44ms, on macOS). It varies by browser and OS, so measure
// it: encode an impulse, decode it, see how far it moved.
// Tests: tests/unit/aacPriming.test.mjs

const IMPULSE_INDEX = 4096;
// Known encoders sit at 1024-2112 samples. More means the probe misread.
const MAX_DELAY_SAMPLES = 4096;
const PROBE_WAIT_MS = 300;

export const primingUsFor = (delaySamples, sampleRate) => {
  if (!Number.isFinite(delaySamples)) return 0;
  if (delaySamples < 0 || delaySamples > MAX_DELAY_SAMPLES) return 0;
  return Math.round((delaySamples * 1_000_000) / sampleRate);
};

const measureDelaySamples = async (config) => {
  const { sampleRate, numberOfChannels } = config;
  let failure = null;
  const onError = (err) => {
    failure = failure || err;
  };
  const chunks = [];
  let decoderConfig = null;
  let encoder = null;
  let decoder = null;
  try {
    encoder = new AudioEncoder({
      output: (chunk, meta) => {
        decoderConfig = decoderConfig || meta?.decoderConfig || null;
        chunks.push(chunk);
      },
      error: onError,
    });
    encoder.configure(config);
    const frames = IMPULSE_INDEX * 2;
    const pcm = new Float32Array(frames * numberOfChannels);
    for (let c = 0; c < numberOfChannels; c += 1) {
      pcm[c * frames + IMPULSE_INDEX] = 1;
    }
    const input = new AudioData({
      format: "f32-planar",
      sampleRate,
      numberOfFrames: frames,
      numberOfChannels,
      timestamp: 0,
      data: pcm,
    });
    encoder.encode(input);
    input.close();
    await encoder.flush();
    if (failure || !decoderConfig) return null;

    let decoded = 0;
    let peak = 0;
    let peakIndex = null;
    decoder = new AudioDecoder({
      output: (data) => {
        const plane = new Float32Array(data.numberOfFrames);
        data.copyTo(plane, { planeIndex: 0, format: "f32-planar" });
        data.close();
        for (let i = 0; i < plane.length; i += 1) {
          const level = Math.abs(plane[i]);
          if (level > peak) {
            peak = level;
            peakIndex = decoded + i;
          }
        }
        decoded += plane.length;
      },
      error: onError,
    });
    decoder.configure(decoderConfig);
    for (const chunk of chunks) decoder.decode(chunk);
    await decoder.flush();
    if (failure || peakIndex == null) return null;
    return peakIndex - IMPULSE_INDEX;
  } finally {
    for (const codec of [encoder, decoder]) {
      try {
        if (codec && codec.state !== "closed") codec.close();
      } catch {}
    }
  }
};

const probes = new Map();

// Resolves to 0 when it can't be measured in time, which leaves the audio late
// by the priming. Never rejects.
export const getAacPrimingUs = (config, waitMs = PROBE_WAIT_MS) => {
  const key = [config.codec, config.sampleRate, config.numberOfChannels].join();
  let probe = probes.get(key);
  if (!probe) {
    probe = measureDelaySamples(config).then(
      (delaySamples) => primingUsFor(delaySamples, config.sampleRate),
      () => 0,
    );
    probes.set(key, probe);
  }
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(0), waitMs);
  });
  return Promise.race([probe, timeout]).finally(() => clearTimeout(timer));
};
