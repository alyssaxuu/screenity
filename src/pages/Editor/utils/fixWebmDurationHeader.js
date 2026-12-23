// Writes Duration into a MediaRecorder WebM by rewriting only the Info element.
// fix-webm-duration reads the whole file and copies it several times (about 4-5x
// its size in memory), which crashes the editor on multi-GB takes. Chrome writes
// an unknown-size Segment with no SeekHead or Cues, so Info can grow without
// moving any offset that something else points at: everything after Info stays
// a disk-backed slice of the original Blob and is never read.
// Returns the fixed Blob, the same Blob when it already has a duration, or null
// when the header is not the layout this handles.

export const HEAD_BYTES = 64 * 1024;

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEKHEAD = 0x114d9b74;
const ID_INFO = 0x1549a966;
const ID_CLUSTER = 0x1f43b675;
const ID_CUES = 0x1c53bb6b;
const ID_TIMECODESCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;

// EBML variable-length integer at p. For an ID the marker bit stays in the value.
const readVint = (buf, p, keepMarker) => {
  if (p >= buf.length) return null;
  const first = buf[p];
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && !(first & mask)) {
    length += 1;
    mask >>= 1;
  }
  if (length > 8 || p + length > buf.length) return null;
  let value = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i += 1) {
    value = value * 256 + buf[p + i];
    if (buf[p + i] !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
};

const readElement = (buf, p) => {
  const id = readVint(buf, p, true);
  if (!id) return null;
  const size = readVint(buf, p + id.length, false);
  if (!size) return null;
  const dataStart = p + id.length + size.length;
  return {
    id: id.value,
    start: p,
    dataStart,
    unknown: size.unknown,
    end: size.unknown ? null : dataStart + size.value,
  };
};

const encodeSize = (n) => {
  let length = 1;
  while (length < 8 && n >= 2 ** (7 * length) - 1) length += 1;
  const out = new Uint8Array(length);
  let v = n;
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  out[0] |= 0x80 >> (length - 1);
  return out;
};

const readUint = (buf, start, end) => {
  let v = 0;
  for (let i = start; i < end; i += 1) v = v * 256 + buf[i];
  return v;
};

const readFloat = (buf, start, end) => {
  const view = new DataView(buf.buffer, buf.byteOffset + start, end - start);
  if (end - start === 4) return view.getFloat32(0);
  if (end - start === 8) return view.getFloat64(0);
  return NaN;
};

const float64Bytes = (value) => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value);
  return out;
};

export const fixWebmDurationHeader = async (blob, durationMs) => {
  if (!(blob instanceof Blob) || !(durationMs > 0) || !Number.isFinite(durationMs)) {
    return null;
  }
  const head = new Uint8Array(
    await blob.slice(0, Math.min(HEAD_BYTES, blob.size)).arrayBuffer(),
  );

  const ebml = readElement(head, 0);
  if (!ebml || ebml.id !== ID_EBML || ebml.unknown || ebml.end > head.length) {
    return null;
  }
  const segment = readElement(head, ebml.end);
  // A known Segment size would have to change with Info.
  if (!segment || segment.id !== ID_SEGMENT || !segment.unknown) return null;

  let info = null;
  let p = segment.dataStart;
  for (;;) {
    const el = readElement(head, p);
    if (!el) return null;
    if (el.id === ID_CLUSTER) break;
    // Offsets these hold would shift when Info grows.
    if (el.id === ID_SEEKHEAD || el.id === ID_CUES) return null;
    if (el.unknown || el.end > head.length) return null;
    if (el.id === ID_INFO) {
      if (info) return null;
      info = el;
    }
    p = el.end;
  }
  if (!info) return null;

  let timecodeScale = null;
  let duration = null;
  for (let q = info.dataStart; q < info.end; ) {
    const el = readElement(head, q);
    if (!el || el.unknown || el.end > info.end) return null;
    if (el.id === ID_TIMECODESCALE) timecodeScale = readUint(head, el.dataStart, el.end);
    if (el.id === ID_DURATION) duration = el;
    q = el.end;
  }
  if (!(timecodeScale > 0)) return null;

  // Duration counts TimecodeScale units. Cluster timecodes use the same scale,
  // so it is left as it is.
  const value = (durationMs * 1e6) / timecodeScale;
  const type = blob.type || "video/webm";

  if (duration) {
    const current = readFloat(head, duration.dataStart, duration.end);
    if (current > 0) return blob;
    const width = duration.end - duration.dataStart;
    if (width !== 4 && width !== 8) return null;
    const patched = head.slice(duration.dataStart, duration.end);
    const view = new DataView(patched.buffer);
    if (width === 4) view.setFloat32(0, value);
    else view.setFloat64(0, value);
    return new Blob(
      [head.subarray(0, duration.dataStart), patched, blob.slice(duration.end)],
      { type },
    );
  }

  const durationEl = new Uint8Array([0x44, 0x89, 0x88, ...float64Bytes(value)]);
  const infoBody = head.subarray(info.dataStart, info.end);
  const infoId = head.subarray(info.start, info.start + 4);
  const newInfo = new Uint8Array([
    ...infoId,
    ...encodeSize(infoBody.length + durationEl.length),
    ...infoBody,
    ...durationEl,
  ]);
  return new Blob(
    [head.subarray(0, info.start), newInfo, blob.slice(info.end)],
    { type },
  );
};
