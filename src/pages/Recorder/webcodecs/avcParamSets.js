// H.264 parameter sets (SPS/PPS) carried in-band, for encoder switches mid-take.
//
// An MP4 track keeps the avcC of its first chunk, and the decoder reads every
// frame against it. An encoder rebuilt on the other backend (hardware <->
// software) emits different SPS/PPS, so its frames stop decoding: Chrome's
// player errors out, AVFoundation reports "Cannot Decode", ffmpeg shows
// garbage. Putting the new encoder's SPS/PPS in front of each of its keyframes
// makes those frames decodable again in all three, seeking included.
// Tests: tests/unit/avcParamSets.test.mjs

const NAL_AUD = 9;

export function toBytes(desc) {
  if (desc instanceof Uint8Array) return desc;
  if (desc instanceof ArrayBuffer) return new Uint8Array(desc);
  if (ArrayBuffer.isView(desc)) {
    return new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
  }
  return null;
}

export function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// AVCDecoderConfigurationRecord (ISO/IEC 14496-15). Null when malformed.
export function parseAvcC(bytes) {
  if (!bytes || bytes.length < 7 || bytes[0] !== 1) return null;
  const lengthSize = (bytes[4] & 0x03) + 1;
  if (lengthSize === 3) return null;
  let o = 5;
  const readSets = (count) => {
    const sets = [];
    for (let i = 0; i < count; i++) {
      if (o + 2 > bytes.length) return null;
      const len = (bytes[o] << 8) | bytes[o + 1];
      o += 2;
      if (len === 0 || o + len > bytes.length) return null;
      sets.push(bytes.subarray(o, o + len));
      o += len;
    }
    return sets;
  };
  const sps = readSets(bytes[o++] & 0x1f);
  if (!sps || !sps.length || o >= bytes.length) return null;
  const pps = readSets(bytes[o++]);
  if (!pps || !pps.length) return null;
  return { lengthSize, sps, pps };
}

// SPS then PPS NAL units, each behind a lengthSize-byte big-endian length.
export function buildInBandParamSets({ lengthSize, sps, pps }) {
  const nals = [...sps, ...pps];
  const out = new Uint8Array(
    nals.reduce((n, nal) => n + lengthSize + nal.length, 0),
  );
  let o = 0;
  for (const nal of nals) {
    for (let i = lengthSize - 1; i >= 0; i--) {
      out[o++] = Math.floor(nal.length / 2 ** (8 * i)) & 0xff;
    }
    out.set(nal, o);
    o += nal.length;
  }
  return out;
}

// The sample with the parameter sets inserted, after a leading access unit
// delimiter if there is one (an AUD has to open the access unit).
export function insertParamSets(sample, paramSets, lengthSize) {
  let cut = 0;
  if (sample.length > lengthSize && (sample[lengthSize] & 0x1f) === NAL_AUD) {
    let len = 0;
    for (let i = 0; i < lengthSize; i++) len = len * 256 + sample[i];
    if (lengthSize + len <= sample.length) cut = lengthSize + len;
  }
  const out = new Uint8Array(sample.length + paramSets.length);
  out.set(sample.subarray(0, cut), 0);
  out.set(paramSets, cut);
  out.set(sample.subarray(cut), cut + paramSets.length);
  return out;
}

// What to do when an encoder announces its decoder config. `inBand` is the prefix
// for its keyframes, or null when none is needed or it can't be built (`skipped`
// says why). `sticky`: in-band sets already went out and the decoder keeps them
// (same SPS/PPS ids), so a switch back (A, B, A) must carry A's again.
// its own. Otherwise a switch back (A, B, A) decodes A against B's sets.
export function planParamSets(muxedAvcC, encoderAvcC, sticky = false) {
  if (!sticky && sameBytes(muxedAvcC, encoderAvcC)) return { inBand: null, lengthSize: 0, skipped: null };
  const muxed = parseAvcC(muxedAvcC);
  const next = parseAvcC(encoderAvcC);
  if (!muxed || !next) return { inBand: null, lengthSize: 0, skipped: "unparsable-avcc" };
  // Sample NAL lengths are read with the file's length size.
  if (muxed.lengthSize !== next.lengthSize) {
    return { inBand: null, lengthSize: 0, skipped: "length-size-mismatch" };
  }
  return {
    inBand: buildInBandParamSets(next),
    lengthSize: next.lengthSize,
    skipped: null,
  };
}
