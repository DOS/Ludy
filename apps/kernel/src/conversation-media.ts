// SPDX-License-Identifier: AGPL-3.0-only
// The fetch and byte-level inspection of customer conversation attachments (issues #2357, #3131, #9833, plan
// docs/plan/conversations.md section 10). Addresses come from platform notices, so they are fetched only through the
// egress guard of @ludy/kernel-runtime (public address, connection pinned to checked IP), only from the platform's
// allowed media hosts on every redirect hop, bounded to per-kind size caps, and classified solely by magic bytes
// (never by Content-Type or filename extension, and never accepting HTML, SVG, XML, scripts, or plain ZIPs).
//
// Nothing here logs or returns the address or any byte of an attachment except as the result's own bytes: a failure is a short code.
import { FACEBOOK_MEDIA_HOSTS, INSTAGRAM_MEDIA_HOSTS, TELEGRAM_MEDIA_HOSTS, WHATSAPP_MEDIA_HOSTS, ZALO_MEDIA_HOSTS, mediaHostAllowed, type ConversationAdapter } from '@ludy/channel';
import {
  CONVERSATION_IMAGE_MAX_BYTES,
  conversationAttachmentKindOfType,
  conversationAttachmentMaxBytes,
  type ConversationAttachmentKind,
  type ConversationAttachmentType,
  type ConversationImageType,
} from '@ludy/kernel-contract';
import { EgressError, egressFetch, guardedFetch, type EgressOptions } from '@ludy/kernel-runtime';
import { imageSize } from './media-probe.ts';

// The fetch's deadline, redirects included.
export const CONVERSATION_IMAGE_TIMEOUT_MS = 20_000;
// Larger audio/video/document transfers up to 20 MiB get a slightly wider transfer deadline.
export const CONVERSATION_MEDIA_TIMEOUT_MS = 45_000;
const MAX_REDIRECTS = 2;

export type ConversationImage =
  | { kind: 'image'; bytes: Buffer; contentType: ConversationImageType; width: number | null; height: number | null }
  // retry: asking again may succeed (a timeout, the host's error); else the image is dropped for good.
  | { kind: 'failed'; retry: boolean; code: string };

export type ConversationAttachmentResult =
  | { kind: 'attachment'; mediaKind: ConversationAttachmentKind; bytes: Buffer; contentType: ConversationAttachmentType; width: number | null; height: number | null }
  | { kind: 'failed'; retry: boolean; code: string; keepRefusal?: boolean };

const startsWith = (bytes: Uint8Array, signature: readonly number[], offset = 0): boolean =>
  bytes.byteLength >= offset + signature.length && signature.every((b, i) => bytes[offset + i] === b);

const asciiAt = (bytes: Uint8Array, offset: number, length: number): string =>
  bytes.byteLength >= offset + length ? Buffer.from(bytes.buffer, bytes.byteOffset + offset, length).toString('latin1') : '';

// The image type the bytes themselves say, or null.
export function sniffConversationImage(bytes: Uint8Array): ConversationImageType | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return 'image/gif';
  return null;
}

const OOXML_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' as const;
const OOXML_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' as const;
const OOXML_PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation' as const;
const MAX_ZIP_ENTRIES_SCAN = 4096;

// Inspects ZIP directory entry names without decompressing any stream to distinguish DOCX/XLSX/PPTX from plain ZIPs.
function sniffOoxml(bytes: Uint8Array): typeof OOXML_DOCX | typeof OOXML_XLSX | typeof OOXML_PPTX | null {
  if (!startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let hasContentTypes = false;
  let hasWord = false;
  let hasExcel = false;
  let hasPpt = false;
  const recordName = (name: string): void => {
    if (name === '[Content_Types].xml') hasContentTypes = true;
    else if (name === 'word/document.xml') hasWord = true;
    else if (name === 'xl/workbook.xml') hasExcel = true;
    else if (name === 'ppt/presentation.xml') hasPpt = true;
  };
  // Prefer the End of Central Directory record so data-descriptor local headers (compressedSize = 0) are handled cleanly.
  const minEocd = Math.max(0, bytes.byteLength - 65_557);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minEocd; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06 &&
      i + 22 + view.getUint16(i + 20, true) === bytes.byteLength
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset >= 0 && eocdOffset + 22 <= bytes.byteLength) {
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    if (cdOffset + cdSize > eocdOffset) return null;
    const cdEnd = cdOffset + cdSize;
    let pos = cdOffset;
    let scanned = 0;
    while (pos + 46 <= cdEnd && scanned < MAX_ZIP_ENTRIES_SCAN) {
      if (bytes[pos] !== 0x50 || bytes[pos + 1] !== 0x4b || bytes[pos + 2] !== 0x01 || bytes[pos + 3] !== 0x02) break;
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const next = pos + 46 + nameLen + extraLen + commentLen;
      if (next > cdEnd || next <= pos) break;
      if (nameLen > 0 && nameLen <= 256) {
        recordName(Buffer.from(bytes.buffer, bytes.byteOffset + pos + 46, nameLen).toString('utf8'));
      }
      pos = next;
      scanned++;
    }
  } else {
    // Fallback walk of local headers when no EOCD is present.
    let pos = 0;
    let scanned = 0;
    while (pos + 30 <= bytes.byteLength && scanned < 64) {
      if (bytes[pos] !== 0x50 || bytes[pos + 1] !== 0x4b || bytes[pos + 2] !== 0x03 || bytes[pos + 3] !== 0x04) break;
      const flags = view.getUint16(pos + 6, true);
      const compSize = view.getUint32(pos + 18, true);
      const nameLen = view.getUint16(pos + 26, true);
      const extraLen = view.getUint16(pos + 28, true);
      if (pos + 30 + nameLen > bytes.byteLength) break;
      if (nameLen > 0 && nameLen <= 256) {
        recordName(Buffer.from(bytes.buffer, bytes.byteOffset + pos + 30, nameLen).toString('utf8'));
      }
      if ((flags & 0x08) !== 0) break;
      const next = pos + 30 + nameLen + extraLen + compSize;
      if (next <= pos || next > bytes.byteLength) break;
      pos = next;
      scanned++;
    }
  }
  if (!hasContentTypes) return null;
  const matches = [hasWord, hasExcel, hasPpt].filter(Boolean).length;
  if (matches !== 1) return null;
  if (hasWord) return OOXML_DOCX;
  if (hasExcel) return OOXML_XLSX;
  return OOXML_PPTX;
}

const AUDIO_FTYP_BRANDS = new Set(['M4A ', 'M4B ', 'mp4a', 'F4A ', 'F4B ']);
const VIDEO_MP4_BRANDS = new Set(['isom', 'iso2', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'dash', 'msnv']);

function sniffIsoBmff(bytes: Uint8Array, expectedKind?: ConversationAttachmentKind): 'audio/mp4' | 'video/mp4' | 'video/quicktime' | 'video/3gpp' | null {
  if (bytes.byteLength < 12 || asciiAt(bytes, 4, 4) !== 'ftyp') return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxSize = view.getUint32(0, false);
  if (boxSize < 12 || boxSize > Math.max(bytes.byteLength, 4096)) return null;
  const major = asciiAt(bytes, 8, 4);
  if (AUDIO_FTYP_BRANDS.has(major)) return 'audio/mp4';
  if (major === 'qt  ') return 'video/quicktime';
  if (major.startsWith('3gp') || major.startsWith('3g2')) return 'video/3gpp';
  if (VIDEO_MP4_BRANDS.has(major)) return expectedKind === 'audio' ? 'audio/mp4' : 'video/mp4';
  // Check compatible brands inside the ftyp box (capped at 64 bytes).
  const limit = Math.min(bytes.byteLength, boxSize, 64);
  for (let offset = 16; offset + 4 <= limit; offset += 4) {
    const brand = asciiAt(bytes, offset, 4);
    if (AUDIO_FTYP_BRANDS.has(brand)) return 'audio/mp4';
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand.startsWith('3gp') || brand.startsWith('3g2')) return 'video/3gpp';
    if (VIDEO_MP4_BRANDS.has(brand)) return expectedKind === 'audio' ? 'audio/mp4' : 'video/mp4';
  }
  return null;
}

function sniffWebm(bytes: Uint8Array, expectedKind?: ConversationAttachmentKind): 'audio/webm' | 'video/webm' | null {
  if (!startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return null;
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 64)).toString('latin1').toLowerCase();
  if (!head.includes('webm')) return null;
  return expectedKind === 'audio' ? 'audio/webm' : 'video/webm';
}

function looksLikeId3v2(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 10 || !startsWith(bytes, [0x49, 0x44, 0x33])) return false;
  const major = bytes[3] ?? 0;
  const rev = bytes[4] ?? 0;
  const flags = bytes[5] ?? 0;
  if (major < 2 || major > 4 || rev !== 0 || (flags & 0x0f) !== 0) return false;
  return (bytes[6] ?? 0x80) < 0x80 && (bytes[7] ?? 0x80) < 0x80 && (bytes[8] ?? 0x80) < 0x80 && (bytes[9] ?? 0x80) < 0x80;
}

// Strict MPEG audio frame header check (rejects UTF-16LE BOM 0xFF 0xFE 0x3C 0x00 since sampleIdx === 3 is reserved).
function looksLikeMpegFrame(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return false;
  const b0 = bytes[0] ?? 0;
  const b1 = bytes[1] ?? 0;
  const b2 = bytes[2] ?? 0;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false;
  const version = (b1 >> 3) & 0x03;
  const layer = (b1 >> 1) & 0x03;
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleIdx = (b2 >> 2) & 0x03;
  return version !== 1 && layer !== 0 && bitrateIdx !== 0 && bitrateIdx !== 0x0f && sampleIdx !== 3;
}

// Strict ADTS AAC frame header: >= 7 bytes, 12-bit syncword 0xFFF, layer bits 00, valid sampling_frequency_index (< 13).
function looksLikeAdtsAac(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 7) return false;
  if (bytes[0] !== 0xff || ((bytes[1] ?? 0) & 0xf6) !== 0xf0) return false;
  const sampleFreqIdx = ((bytes[2] ?? 0xff) >> 2) & 0x0f;
  return sampleFreqIdx < 13;
}

// Detects any supported conversation attachment type strictly from its bytes (never trusting headers or extensions).
// Never accepts HTML, SVG, XML, scripts, executables, or plain ZIP archives.
export function sniffConversationAttachment(bytes: Uint8Array, expectedKind?: ConversationAttachmentKind): ConversationAttachmentType | null {
  if (bytes.byteLength < 4) return null;
  const image = sniffConversationImage(bytes);
  if (image) return image;
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return sniffOoxml(bytes);
  if (startsWith(bytes, [0x4f, 0x67, 0x67, 0x53])) return 'audio/ogg';
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x41, 0x56, 0x45], 8)) return 'audio/wav';
  if (startsWith(bytes, [0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a]) || startsWith(bytes, [0x23, 0x21, 0x41, 0x4d, 0x52, 0x2d, 0x57, 0x42, 0x0a])) return 'audio/amr';
  const iso = sniffIsoBmff(bytes, expectedKind);
  if (iso) return iso;
  const webm = sniffWebm(bytes, expectedKind);
  if (webm) return webm;
  if (looksLikeId3v2(bytes)) return 'audio/mpeg';
  if (looksLikeAdtsAac(bytes)) return 'audio/aac';
  if (looksLikeMpegFrame(bytes)) return 'audio/mpeg';
  return null;
}

// Fast head-bytes check used when serving a SHA-256-verified stored attachment (including streamed/Range reads where
// only the leading bytes are available up front). Refuses HTML/SVG/mismatched headers even if a row were tampered with.
export function matchesConversationAttachmentSignature(head: Uint8Array, contentType: ConversationAttachmentType): boolean {
  if (head.byteLength < 4) return false;
  if (contentType === 'image/png' || contentType === 'image/jpeg' || contentType === 'image/webp' || contentType === 'image/gif') {
    return sniffConversationImage(head) === contentType;
  }
  if (contentType === 'application/pdf') return startsWith(head, [0x25, 0x50, 0x44, 0x46, 0x2d]);
  if (contentType === OOXML_DOCX || contentType === OOXML_XLSX || contentType === OOXML_PPTX) {
    return startsWith(head, [0x50, 0x4b, 0x03, 0x04]);
  }
  if (contentType === 'audio/ogg') return startsWith(head, [0x4f, 0x67, 0x67, 0x53]);
  if (contentType === 'audio/wav') return startsWith(head, [0x52, 0x49, 0x46, 0x46]) && startsWith(head, [0x57, 0x41, 0x56, 0x45], 8);
  if (contentType === 'audio/amr') {
    return startsWith(head, [0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a]) || startsWith(head, [0x23, 0x21, 0x41, 0x4d, 0x52, 0x2d, 0x57, 0x42, 0x0a]);
  }
  if (contentType === 'audio/mpeg') {
    return looksLikeId3v2(head) || looksLikeMpegFrame(head);
  }
  if (contentType === 'audio/aac') return looksLikeAdtsAac(head);
  if (contentType === 'audio/mp4') return sniffIsoBmff(head, 'audio') === 'audio/mp4';
  if (contentType === 'video/mp4') return sniffIsoBmff(head, 'video') === 'video/mp4';
  if (contentType === 'video/quicktime') return sniffIsoBmff(head, 'video') === 'video/quicktime';
  if (contentType === 'video/3gpp') return sniffIsoBmff(head, 'video') === 'video/3gpp';
  if (contentType === 'audio/webm') return sniffWebm(head, 'audio') === 'audio/webm';
  if (contentType === 'video/webm') return sniffWebm(head, 'video') === 'video/webm';
  return false;
}

// A GIF's logical screen size, from its header (width and height are little-endian 16-bit numbers after the six-byte signature).
function gifSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 10) return null;
  const width = (bytes[6] ?? 0) | ((bytes[7] ?? 0) << 8);
  const height = (bytes[8] ?? 0) | ((bytes[9] ?? 0) << 8);
  return width >= 1 && height >= 1 ? { width, height } : null;
}

// The hosts a provider's media may come from: its own list, or the deployment's. A provider with no list has no allowed host. `configured` is Zalo's
// (CHANNEL_ZALO_MEDIA_HOSTS); `byProvider` holds the deployment's list of another provider (CHANNEL_WHATSAPP_MEDIA_HOSTS), an empty one meaning the built-in.
export function mediaHostsOf(provider: string, configured: readonly string[] | undefined, byProvider?: Readonly<Record<string, readonly string[]>>): readonly string[] {
  if (provider === 'zalo_oa') return configured && configured.length > 0 ? configured : ZALO_MEDIA_HOSTS;
  if (provider === 'facebook_page') return FACEBOOK_MEDIA_HOSTS;
  if (provider === 'instagram') return INSTAGRAM_MEDIA_HOSTS;
  // Telegram serves a bot's files from the Bot API's own host (#3192): the one host, never the deployment's to widen.
  if (provider === 'telegram') return TELEGRAM_MEDIA_HOSTS;
  if (provider === 'whatsapp') {
    const own = byProvider && Object.hasOwn(byProvider, provider) ? byProvider[provider] : undefined;
    return own && own.length > 0 ? own : WHATSAPP_MEDIA_HOSTS;
  }
  return [];
}

export interface FetchConversationImageOptions {
  hosts: readonly string[];
  // Tests only: the resolver, the address check and any port (a local test server), which the guard otherwise never allows.
  egress?: Pick<EgressOptions, 'resolve' | 'allowed' | 'anyPort' | 'httpsOnly'>;
}

export async function fetchConversationImage(url: string, options: FetchConversationImageOptions): Promise<ConversationImage> {
  let answer;
  try {
    answer = await guardedFetch(url, {
      timeoutMs: CONVERSATION_IMAGE_TIMEOUT_MS,
      maxBytes: CONVERSATION_IMAGE_MAX_BYTES,
      overLimit: 'fail',
      maxRedirects: MAX_REDIRECTS,
      accept: 'image/jpeg, image/png, image/webp, image/gif',
      hostAllowed: (host) => mediaHostAllowed(host, options.hosts),
      httpsOnly: true,
      ...options.egress,
    });
  } catch (error) {
    if (!(error instanceof EgressError)) return { kind: 'failed', retry: true, code: 'FETCH_ERROR' };
    // A host that is not allowed, a bad address, a body over the cap or a compressed one will not change on asking again; a name that does
    // not resolve, a timeout and a dropped connection may.
    const transient = error.code === 'dns' || error.code === 'timeout' || error.code === 'network';
    return { kind: 'failed', retry: transient, code: `EGRESS_${error.code.toUpperCase()}` };
  }
  if (answer.status === 429 || answer.status >= 500) return { kind: 'failed', retry: true, code: `HTTP_${answer.status}` };
  if (answer.status !== 200) return { kind: 'failed', retry: false, code: `HTTP_${answer.status}` };
  if (answer.truncated || answer.body.byteLength === 0 || answer.body.byteLength > CONVERSATION_IMAGE_MAX_BYTES) return { kind: 'failed', retry: false, code: 'BAD_SIZE' };
  const image = inspectConversationImage(answer.body);
  if (!image) return { kind: 'failed', retry: false, code: 'NOT_AN_IMAGE' };
  return { kind: 'image', bytes: answer.body, ...image };
}

// What the bytes of an image say of themselves (the type from the first bytes, the size in pixels when the header gives it), or null when
// they are not a JPEG, PNG, WebP or GIF. Shared by the fetch of a platform's image and the images a customer's mail carries (#2758).
export function inspectConversationImage(bytes: Buffer): { contentType: ConversationImageType; width: number | null; height: number | null } | null {
  const contentType = sniffConversationImage(bytes);
  if (!contentType) return null;
  const shown = contentType === 'image/gif' ? gifSize(bytes) : imageSize(bytes, contentType);
  return { contentType, width: shown?.width ?? null, height: shown?.height ?? null };
}

// Classifies any supported conversation attachment from its bytes and reads pixel dimensions for images.
export function inspectConversationAttachment(
  bytes: Buffer,
  expectedKind?: ConversationAttachmentKind,
): { mediaKind: ConversationAttachmentKind; contentType: ConversationAttachmentType; width: number | null; height: number | null } | null {
  const contentType = sniffConversationAttachment(bytes, expectedKind);
  if (!contentType) return null;
  const mediaKind = conversationAttachmentKindOfType(contentType);
  if (mediaKind === 'image') {
    const imgType = contentType as ConversationImageType;
    const shown = imgType === 'image/gif' ? gifSize(bytes) : imageSize(bytes, imgType);
    return { mediaKind, contentType, width: shown?.width ?? null, height: shown?.height ?? null };
  }
  return { mediaKind, contentType, width: null, height: null };
}

function acceptHeaderFor(mediaKind: ConversationAttachmentKind): string {
  switch (mediaKind) {
    case 'image':
      return 'image/jpeg, image/png, image/webp, image/gif';
    case 'audio':
      return 'audio/ogg, audio/mpeg, audio/mp4, audio/aac, audio/wav, audio/webm, audio/amr';
    case 'video':
      return 'video/mp4, video/webm, video/quicktime, video/3gpp';
    case 'file':
      return 'application/pdf, application/vnd.openxmlformats-officedocument.wordprocessingml.document, application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/vnd.openxmlformats-officedocument.presentationml.presentation, image/*, audio/*, video/*';
  }
}

function validateFetchedBytes(bytes: Buffer, expectedKind: ConversationAttachmentKind): ConversationAttachmentResult {
  const expectedCap = conversationAttachmentMaxBytes(expectedKind);
  if (bytes.byteLength === 0) return { kind: 'failed', retry: false, code: 'BAD_SIZE' };
  if (bytes.byteLength > expectedCap) return { kind: 'failed', retry: false, code: 'TOO_LARGE', keepRefusal: true };
  const inspected = inspectConversationAttachment(bytes, expectedKind);
  if (!inspected) return { kind: 'failed', retry: false, code: 'UNSUPPORTED_TYPE', keepRefusal: true };
  // Enforce expected kind strictly for image/audio/video; a 'file' slot may hold any safe sniffed kind (e.g. uncompressed photo/PDF sent as document).
  if (expectedKind !== 'file' && inspected.mediaKind !== expectedKind) {
    return { kind: 'failed', retry: false, code: 'UNSUPPORTED_TYPE', keepRefusal: true };
  }
  if (bytes.byteLength > conversationAttachmentMaxBytes(inspected.mediaKind)) {
    return { kind: 'failed', retry: false, code: 'TOO_LARGE', keepRefusal: true };
  }
  return { kind: 'attachment', bytes, ...inspected };
}

export async function fetchConversationAttachmentUrl(
  url: string,
  options: FetchConversationImageOptions & { mediaKind?: ConversationAttachmentKind },
): Promise<ConversationAttachmentResult> {
  const mediaKind = options.mediaKind ?? 'image';
  const maxBytes = conversationAttachmentMaxBytes(mediaKind);
  let answer;
  try {
    answer = await guardedFetch(url, {
      timeoutMs: mediaKind === 'image' ? CONVERSATION_IMAGE_TIMEOUT_MS : CONVERSATION_MEDIA_TIMEOUT_MS,
      maxBytes,
      overLimit: 'fail',
      maxRedirects: MAX_REDIRECTS,
      accept: acceptHeaderFor(mediaKind),
      hostAllowed: (host) => mediaHostAllowed(host, options.hosts),
      httpsOnly: true,
      ...options.egress,
    });
  } catch (error) {
    if (!(error instanceof EgressError)) return { kind: 'failed', retry: true, code: 'FETCH_ERROR' };
    if (error.code === 'too_large') return { kind: 'failed', retry: false, code: 'TOO_LARGE', keepRefusal: true };
    const transient = error.code === 'dns' || error.code === 'timeout' || error.code === 'network';
    return { kind: 'failed', retry: transient, code: `EGRESS_${error.code.toUpperCase()}` };
  }
  if (answer.status === 429 || answer.status >= 500) return { kind: 'failed', retry: true, code: `HTTP_${answer.status}` };
  if (answer.status !== 200) return { kind: 'failed', retry: false, code: `HTTP_${answer.status}` };
  if (answer.truncated) return { kind: 'failed', retry: false, code: 'TOO_LARGE', keepRefusal: true };
  return validateFetchedBytes(answer.body, mediaKind);
}

// An image the platform gave only by a reference (WhatsApp's media id, #3131): the provider's adapter turns it into bytes with the connection's credential,
// and every byte of that goes through the egress guard (public addresses only, the connection pinned to the checked address, the provider's media hosts
// only on the first request and on any redirect, https only, no redirect followed, at most CONVERSATION_IMAGE_MAX_BYTES). The bytes are an image only if
// their first bytes say so, as for a fetched address. A failure is a short code: never the reference, the token, an address or a platform's words.
export interface FetchConversationMediaOptions {
  externalAccountId: string;
  // The opened credential (the provider's own JSON): passed to the adapter and nowhere else.
  secret: string;
  mediaRef: string;
  hosts: readonly string[];
  egress?: FetchConversationImageOptions['egress'];
}

export async function fetchConversationMedia(adapter: ConversationAdapter, options: FetchConversationMediaOptions): Promise<ConversationImage> {
  if (!adapter.media) return { kind: 'failed', retry: false, code: 'NO_MEDIA_ADAPTER' };
  const guarded = egressFetch({
    timeoutMs: CONVERSATION_IMAGE_TIMEOUT_MS,
    maxBytes: CONVERSATION_IMAGE_MAX_BYTES,
    overLimit: 'fail',
    accept: 'image/jpeg, image/png, image/webp, image/gif',
    hostAllowed: (host) => mediaHostAllowed(host, options.hosts),
    httpsOnly: true,
    ...options.egress,
  });
  let answer;
  try {
    answer = await adapter.media({ externalAccountId: options.externalAccountId, secret: options.secret, mediaRef: options.mediaRef, fetch: guarded, maxBytes: CONVERSATION_IMAGE_MAX_BYTES, hosts: options.hosts });
  } catch {
    // A throw out of an adapter says nothing of what it did: asked again later, up to the row's five tries.
    return { kind: 'failed', retry: true, code: 'MEDIA_ADAPTER_ERROR' };
  }
  if (answer.kind === 'failed') return { kind: 'failed', retry: answer.retry, code: answer.code };
  const bytes = Buffer.from(answer.bytes);
  if (bytes.byteLength === 0 || bytes.byteLength > CONVERSATION_IMAGE_MAX_BYTES) return { kind: 'failed', retry: false, code: 'BAD_SIZE' };
  const image = inspectConversationImage(bytes);
  if (!image) return { kind: 'failed', retry: false, code: 'NOT_AN_IMAGE' };
  return { kind: 'image', bytes, ...image };
}

// Multi-kind counterpart of fetchConversationMedia (#9833): applies per-kind size caps (5/10/15/20 MiB) and full magic-byte inspection.
export async function fetchConversationAttachmentMedia(
  adapter: ConversationAdapter,
  options: FetchConversationMediaOptions & { mediaKind?: ConversationAttachmentKind },
): Promise<ConversationAttachmentResult> {
  if (!adapter.media) return { kind: 'failed', retry: false, code: 'NO_MEDIA_ADAPTER' };
  const mediaKind = options.mediaKind ?? 'image';
  const maxBytes = conversationAttachmentMaxBytes(mediaKind);
  let sawTooLarge = false;
  const guardedBase = egressFetch({
    timeoutMs: mediaKind === 'image' ? CONVERSATION_IMAGE_TIMEOUT_MS : CONVERSATION_MEDIA_TIMEOUT_MS,
    maxBytes,
    overLimit: 'fail',
    accept: acceptHeaderFor(mediaKind),
    hostAllowed: (host) => mediaHostAllowed(host, options.hosts),
    httpsOnly: true,
    ...options.egress,
  });
  const guarded = async (input: string, init?: RequestInit): Promise<Response> => {
    try {
      return await guardedBase(input, init);
    } catch (error) {
      if (error instanceof EgressError && error.code === 'too_large') sawTooLarge = true;
      throw error;
    }
  };
  let answer;
  try {
    answer = await adapter.media({ externalAccountId: options.externalAccountId, secret: options.secret, mediaRef: options.mediaRef, fetch: guarded, maxBytes, hosts: options.hosts });
  } catch {
    return { kind: 'failed', retry: true, code: 'MEDIA_ADAPTER_ERROR' };
  }
  if (answer.kind === 'failed') {
    if (sawTooLarge || answer.code === 'BAD_SIZE') {
      return { kind: 'failed', retry: false, code: 'TOO_LARGE', keepRefusal: true };
    }
    return { kind: 'failed', retry: answer.retry, code: answer.code };
  }
  return validateFetchedBytes(Buffer.from(answer.bytes), mediaKind);
}
