// The mix context for a local recording. Without a rate it takes the output
// device's: AirPods with their mic open drop to call mode at 16 or 24 kHz,
// which Chrome's AAC encoder rejects, so the take was saved with no audio.
// At 48 kHz Chrome resamples every source and both AAC and Opus accept it.
export function createMixAudioContext() {
  try {
    return new AudioContext({ sampleRate: 48000 });
  } catch {
    return new AudioContext();
  }
}
