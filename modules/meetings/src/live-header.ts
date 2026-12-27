// SPDX-License-Identifier: AGPL-3.0-only
// The container header of a live recording (issue #3110, ADR-0052 L4a-2). The pieces of #3109 are consecutive slices of ONE MediaRecorder stream, so only the first
// one carries the header (the codec, the track, the timescale) and every later one starts in the middle of the stream: alone it is bytes no provider and no probe can
// read. To transcribe piece N the worker puts the header of piece 0 in front of it; this file finds that header. Pure bytes in, bytes out: no decoding, nothing logged.
//
//   WebM (Chrome, Edge, Firefox): the EBML header and the Segment's own elements (info, tracks), up to the first Cluster. The Segment of a live stream has an unknown
//                                 size, so the walk reads element headers and stops at the Cluster id.
//   MP4 (Safari, fragmented): the boxes before the first `moof` (ftyp and moov).
// Anything else is `null`, and the piece is then sent as it is (the provider answers for it; a window that fails keeps a fixed code).

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const CLUSTER = 0x1f43b675;
export const MAX_HEADER_ELEMENTS = 4096;
// Far above what a browser writes (a few kilobytes): a longer header is a crafted file, and the walk stops.
const HEADER_BYTES_MAX = 1024 * 1024;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function isDetached(bytes: Uint8Array): boolean {
  return 'detached' in bytes.buffer && bytes.buffer.detached === true;
}

// The first `end` bytes as a copy of their own. `slice` on a Buffer would share its memory, and the caller wipes the piece after this.
const headerCopy = (bytes: Uint8Array, end: number): Uint8Array | null => (end > 0 && end <= HEADER_BYTES_MAX ? new Uint8Array(bytes.subarray(0, end)) : null);

// An EBML element id: its length is the leading zero bits of the first byte plus one (1 to 4 bytes), and it keeps its length marker.
function readId(bytes: Uint8Array, at: number): { id: number; length: number } | null {
  const first = bytes[at];
  if (first === undefined || first === 0) return null;
  let length = 1;
  while (length <= 4 && (first & (0x80 >> (length - 1))) === 0) length += 1;
  if (length > 4 || at + length > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < length; i += 1) id = id * 256 + (bytes[at + i] as number);
  return { id, length };
}

// An EBML data size (1 to 8 bytes, the marker removed); the all-ones value is "unknown" and comes back as null.
// Fails closed if a non-unknown size exceeds Number.MAX_SAFE_INTEGER (56-bit precision loss) or, when bounded to the buffer, exceeds bytes.length.
function readSize(bytes: Uint8Array, at: number, allowPastBuffer = false): { size: number | null; length: number } | null {
  const first = bytes[at];
  if (first === undefined || first === 0) return null;
  let length = 1;
  while (length <= 8 && (first & (0x80 >> (length - 1))) === 0) length += 1;
  if (length > 8 || at + length > bytes.length) return null;
  const topMask = 0xff >> length;
  const top = first & topMask;
  let value = BigInt(top);
  let allOnes = top === topMask;
  for (let i = 1; i < length; i += 1) {
    const byte = bytes[at + i] as number;
    value = (value << 8n) | BigInt(byte);
    if (byte !== 0xff) allOnes = false;
  }
  if (allOnes) return { size: null, length };
  if (value > MAX_SAFE_BIGINT) return null;
  const size = Number(value);
  if (!allowPastBuffer && size > bytes.length) return null;
  return { size, length };
}

function webmHeader(bytes: Uint8Array): Uint8Array | null {
  let at = 0;
  // The EBML header element, whole.
  const ebml = readId(bytes, at);
  if (!ebml || ebml.id !== EBML) return null;
  at += ebml.length;
  const ebmlSize = readSize(bytes, at);
  if (!ebmlSize || ebmlSize.size === null) return null;
  if (ebmlSize.length + ebmlSize.size > bytes.length - at) return null;
  at += ebmlSize.length + ebmlSize.size;
  // The Segment: its header, then its children until the first Cluster.
  const segment = readId(bytes, at);
  if (!segment || segment.id !== SEGMENT) return null;
  at += segment.length;
  // A finite Segment may span multiple live pieces; still reject 8-byte VINT overflow above Number.MAX_SAFE_INTEGER.
  const segmentSize = readSize(bytes, at, true);
  if (!segmentSize) return null;
  at += segmentSize.length;
  // A finite Segment may end past piece 0 (the piece is a slice of the stream), but none of its children may end past it.
  const segmentStart = at;
  const segmentLimit = segmentSize.size;
  for (let elements = 0; at < bytes.length && at <= HEADER_BYTES_MAX && (segmentLimit === null || at - segmentStart < segmentLimit); elements += 1) {
    if (elements >= MAX_HEADER_ELEMENTS) return null;
    const child = readId(bytes, at);
    if (!child) return null;
    if (child.id === CLUSTER) return segmentLimit === null || child.length <= segmentLimit - (at - segmentStart) ? headerCopy(bytes, at) : null;
    const size = readSize(bytes, at + child.length);
    // A child of unknown size before the first Cluster is not a header this walk understands.
    if (!size || size.size === null) return null;
    const step = child.length + size.length + size.size;
    if (step > bytes.length - at || (segmentLimit !== null && step > segmentLimit - (at - segmentStart))) return null;
    at += step;
  }
  return null;
}

function mp4Header(bytes: Uint8Array): Uint8Array | null {
  let at = 0;
  let sawMoov = false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let boxes = 0; at + 8 <= bytes.length && at <= HEADER_BYTES_MAX; boxes += 1) {
    if (boxes >= MAX_HEADER_ELEMENTS) return null;
    const size = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4] as number, bytes[at + 5] as number, bytes[at + 6] as number, bytes[at + 7] as number);
    // 0 means "to the end" and 1 a 64 bit size: neither is a box of an init segment.
    if (size < 8) return null;
    // The init segment ends before the first moof; piece 0 may end partway through that moof while ftyp + moov are complete.
    if (type === 'moof') return sawMoov ? headerCopy(bytes, at) : null;
    if (size > bytes.length - at) return null;
    if (at === 0 && type !== 'ftyp') return null;
    if (type === 'moov') sawMoov = true;
    at += size;
  }
  return null;
}

/** The header to put in front of a later piece, from the first piece's bytes, or null when the container is not one this knows. */
export function liveContainerHeader(first: Uint8Array): Uint8Array | null {
  if (!(first instanceof Uint8Array) || isDetached(first) || first.length < 16) return null;
  if (first[0] === 0x1a && first[1] === 0x45 && first[2] === 0xdf && first[3] === 0xa3) return webmHeader(first);
  if (first[4] === 0x66 && first[5] === 0x74 && first[6] === 0x79 && first[7] === 0x70) return mp4Header(first);
  return null;
}

/** A file a provider can read for piece `seq`: the first piece as it is, any later one behind the header. Bare when there is no header or `seq` is not the number of a piece; no bytes for what is not bytes. */
export function livePieceFile(seq: number, piece: Uint8Array, header: Uint8Array | null): Uint8Array {
  if (!(piece instanceof Uint8Array) || isDetached(piece)) return new Uint8Array(0);
  if (!Number.isSafeInteger(seq) || seq <= 0 || !(header instanceof Uint8Array) || isDetached(header) || header.length === 0) return piece;
  const out = new Uint8Array(header.length + piece.length);
  out.set(header, 0);
  out.set(piece, header.length);
  return out;
}
