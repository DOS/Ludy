// SPDX-License-Identifier: AGPL-3.0-only
// Bounded Audio/Video Clips (Soundbites) pure helpers (#12057): highlight anchor-to-clip range resolution,
// strict ?clip= and ?hl= URL parameter parsing/formatting, authenticated in-org clip deep-link builder
// (ADR-0047 compliant: zero public URLs or media tickets), instant playback bound evaluation, and synced caption lookup.
import { linesOf, type HighlightRange } from './highlights.ts';
import { activeTranscriptSegment } from './transcript-focus.ts';

export const MAX_CLIP_SECONDS = 86_400;
export const DEFAULT_SINGLE_LINE_CLIP_DURATION_SECONDS = 15;
export const MIN_CLIP_DURATION_SECONDS = 1;

const CLIP_PARAM_RE = /^(\d{1,5})-(\d{1,5})$/;
const UUID_PARAM_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNSAFE_URL_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu;
const FORMAT_CHARS_RE = /\p{Cf}/gu;
const WHITESPACE_RE = /\s+/gu;

export interface ClipSegmentLike {
  id?: string | undefined;
  startSeconds: number;
  endSeconds?: number | null | undefined;
  speakerLabel?: string | null | undefined;
  text?: string | null | undefined;
  stage?: 'draft' | 'published' | undefined;
}

export interface ClipRange {
  startSeconds: number;
  endSeconds: number;
}

export interface ActiveMeetingClip extends ClipRange {
  highlightId?: string | undefined;
  label?: string | undefined;
  loop?: boolean | undefined;
  primedFromDeepLink?: boolean | undefined;
}

export type ClipPlaybackBoundAction =
  | { action: 'none' }
  | { action: 'stop'; targetSeconds: number }
  | { action: 'loop'; targetSeconds: number };

export interface BuildInternalClipUrlOptions {
  /** Authenticated in-org base URL (full http(s) origin+pathname or relative pathname). */
  baseUrl?: string | undefined;
  /** Optional org slug fallback when baseUrl is omitted. */
  orgSlug?: string | undefined;
  /** Optional meeting ID fallback when baseUrl is omitted. */
  meetingId?: string | undefined;
  startSeconds: number;
  endSeconds: number;
  highlightId?: string | null | undefined;
}

export interface FormatClipShareTextOptions {
  url: string;
  startSeconds: number;
  endSeconds: number;
  title?: string | null | undefined;
  excerpt?: string | null | undefined;
}

export interface ClipCaptionLine {
  speakerLabel: string;
  text: string;
}

function isWhitespaceControl(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isStrippedBmpChar(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xffa0
  );
}

function stripLoneSurrogatesAndControls(text: string): string {
  if (text.length === 0) return '';
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (code === 0xdb40 && next >= 0xdc00 && next <= 0xdc7f) {
          out += text.slice(chunkStart, i);
          chunkStart = i + 2;
        }
        i += 1;
        continue;
      }
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (isWhitespaceControl(code)) {
      out += `${text.slice(chunkStart, i)} `;
      chunkStart = i + 1;
      continue;
    }
    if (isStrippedBmpChar(code)) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return text;
  return out + text.slice(chunkStart);
}

/** Sanitizes clip label, caption, or share text onto a single NFC-normalized line free of controls and BiDi marks. */
export function sanitizeClipText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  return stripLoneSurrogatesAndControls(value)
    .replace(FORMAT_CHARS_RE, '')
    .normalize('NFC')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function sanitizeRelativePathname(raw: string): string {
  const cleaned = raw.replace(UNSAFE_URL_CHARS_RE, '').trim();
  if (cleaned === '') return '';
  const withoutQueryOrHash = (cleaned.split(/[?#]/, 1)[0] ?? '').trim();
  if (withoutQueryOrHash === '') return '';
  // Collapse leading slashes/backslashes so the relative path can never become protocol-relative.
  const strippedLeading = withoutQueryOrHash.replace(/^[/\\]+/, '');
  if (strippedLeading === '') return '';
  return `/${strippedLeading}`;
}

/** Formats non-negative seconds as M:SS or H:MM:SS without em dashes. */
export function formatClipTimestamp(seconds: number): string {
  const whole = isFiniteNonNegative(seconds) ? Math.floor(seconds) : 0;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/**
 * Resolves a bounded playback range `[startSeconds, endSeconds]` for a Meeting Highlight anchor.
 * Highlights store floor start seconds (`startSeconds === endSeconds` for single-line marks), so this resolves
 * covered segments via `linesOf(highlight, segments)` and derives:
 * - `clipStart = covered[0]?.startSeconds ?? highlight.startSeconds`
 * - `clipEnd = lastCovered.endSeconds > clipStart ? lastCovered.endSeconds : nextSegment.startSeconds > clipStart ? nextSegment.startSeconds : clipStart + 15`
 * Clamps cleanly to `mediaDuration` when known and enforces a minimum 1s duration when media permits.
 */
export function resolveHighlightClipRange(
  highlight: HighlightRange | null | undefined,
  segments: readonly ClipSegmentLike[] | null | undefined,
  mediaDuration?: number | null | undefined,
): ClipRange | null {
  if (!highlight || typeof highlight !== 'object') return null;
  if (!isFiniteNonNegative(highlight.startSeconds) || !isFiniteNonNegative(highlight.endSeconds)) return null;
  if (highlight.startSeconds > highlight.endSeconds) return null;

  const safeSegments = Array.isArray(segments) ? segments : [];
  const covered = linesOf(highlight, safeSegments);
  const firstCovered = covered[0];
  const lastCovered = covered.length > 0 ? covered[covered.length - 1] : undefined;

  let clipStart = normalizeZero(firstCovered ? firstCovered.startSeconds : highlight.startSeconds);
  if (clipStart >= MAX_CLIP_SECONDS) return null;

  let rawEnd: number;
  if (lastCovered) {
    let maxCoveredEnd = -1;
    for (const seg of covered) {
      if (isFiniteNonNegative(seg.endSeconds) && seg.endSeconds > maxCoveredEnd) {
        maxCoveredEnd = seg.endSeconds;
      }
    }
    if (maxCoveredEnd > lastCovered.startSeconds && maxCoveredEnd > clipStart) {
      rawEnd = maxCoveredEnd;
    } else {
      let nextStart = Number.POSITIVE_INFINITY;
      for (const seg of safeSegments) {
        if (!seg || typeof seg !== 'object') continue;
        if (!isFiniteNonNegative(seg.startSeconds)) continue;
        if (seg.startSeconds > lastCovered.startSeconds && seg.startSeconds > clipStart && seg.startSeconds < nextStart) {
          nextStart = seg.startSeconds;
        }
      }
      if (Number.isFinite(nextStart) && nextStart > clipStart) {
        rawEnd = nextStart;
      } else {
        rawEnd = Math.max(lastCovered.startSeconds, clipStart) + DEFAULT_SINGLE_LINE_CLIP_DURATION_SECONDS;
      }
    }
  } else {
    rawEnd =
      highlight.endSeconds > clipStart
        ? highlight.endSeconds
        : clipStart + DEFAULT_SINGLE_LINE_CLIP_DURATION_SECONDS;
  }

  const hasDuration = typeof mediaDuration === 'number' && Number.isFinite(mediaDuration) && mediaDuration > 0;
  const hardMax = hasDuration ? Math.min(mediaDuration, MAX_CLIP_SECONDS) : MAX_CLIP_SECONDS;

  let clipEnd = Math.min(Math.max(rawEnd, clipStart + MIN_CLIP_DURATION_SECONDS), hardMax);

  if (clipEnd - clipStart < MIN_CLIP_DURATION_SECONDS) {
    if (hardMax >= MIN_CLIP_DURATION_SECONDS) {
      clipStart = Math.max(0, clipEnd - MIN_CLIP_DURATION_SECONDS);
    } else {
      clipStart = 0;
      clipEnd = hardMax;
    }
  }

  if (clipEnd <= clipStart) return null;

  return {
    startSeconds: normalizeZero(clipStart),
    endSeconds: normalizeZero(clipEnd),
  };
}

/**
 * Strictly parses a `?clip=` query token matching `^\d{1,5}-\d{1,5}$` with `0 <= start < end <= 86400`.
 * Returns `null` on any malformed, negative, inverted, zero-length, or out-of-range value.
 */
export function parseClipParam(raw: unknown): ClipRange | null {
  if (typeof raw !== 'string') return null;
  const match = CLIP_PARAM_RE.exec(raw);
  if (!match) return null;
  const start = Number.parseInt(match[1]!, 10);
  const end = Number.parseInt(match[2]!, 10);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  if (start < 0 || end <= start || end > MAX_CLIP_SECONDS) return null;
  return {
    startSeconds: normalizeZero(start),
    endSeconds: normalizeZero(end),
  };
}

/** Strictly validates a `?hl=` highlight UUID query token and normalizes it to lowercase. */
export function parseHighlightIdParam(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (!UUID_PARAM_RE.test(raw)) return null;
  return raw.toLowerCase();
}

/** Formats a bounded clip range into a strict whole-second `start-end` query token for `?clip=`. */
export function formatClipParam(startSeconds: number, endSeconds: number): string | null {
  if (!isFiniteNonNegative(startSeconds) || !isFiniteNonNegative(endSeconds)) return null;
  let start = Math.floor(startSeconds);
  let end = Math.ceil(endSeconds);
  if (end <= start) end = start + MIN_CLIP_DURATION_SECONDS;
  if (end > MAX_CLIP_SECONDS) {
    end = MAX_CLIP_SECONDS;
    if (start >= end) {
      start = Math.max(0, end - MIN_CLIP_DURATION_SECONDS);
    }
  }
  if (start < 0 || end <= start || end > MAX_CLIP_SECONDS) return null;
  return `${start}-${end}`;
}

/**
 * Builds an authenticated in-org clip deep-link (`/<slug>/meetings/<id>?tab=transcript&clip=<start>-<end>&hl=<id>`).
 * Strictly strips any pre-existing query parameters or hashes from `baseUrl` so media tickets, auth tokens, or
 * untrusted parameters can never leak into a shared clip URL (ADR-0047).
 */
export function buildInternalClipUrl(options: BuildInternalClipUrlOptions): string {
  if (!options || typeof options !== 'object') return '';
  const clipParam = formatClipParam(options.startSeconds, options.endSeconds);
  if (!clipParam) return '';

  let origin = '';
  let pathname = '';

  if (typeof options.baseUrl === 'string' && options.baseUrl.trim() !== '') {
    const cleanedBase = options.baseUrl.replace(UNSAFE_URL_CHARS_RE, '').trim();
    if (/^https?:\/\//i.test(cleanedBase)) {
      try {
        const parsed = new URL(cleanedBase);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
        origin = parsed.origin;
        pathname = sanitizeRelativePathname(parsed.pathname);
      } catch {
        return '';
      }
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(cleanedBase)) {
      // Reject non-http(s) schemes such as javascript:, data:, blob:, or file:.
      return '';
    } else {
      pathname = sanitizeRelativePathname(cleanedBase);
    }
  } else if (
    typeof options.orgSlug === 'string' &&
    typeof options.meetingId === 'string'
  ) {
    const cleanSlug = options.orgSlug.replace(UNSAFE_URL_CHARS_RE, '').trim();
    const cleanId = options.meetingId.replace(UNSAFE_URL_CHARS_RE, '').trim();
    if (!cleanSlug || !cleanId) return '';
    pathname = `/${encodeURIComponent(cleanSlug)}/meetings/${encodeURIComponent(cleanId)}`;
    if (typeof window !== 'undefined' && window.location) {
      try {
        const locOrigin = window.location.origin;
        if (typeof locOrigin === 'string' && /^https?:\/\//i.test(locOrigin)) {
          origin = locOrigin;
        }
      } catch {
        // Ignore restricted window.location getters in sandboxed environments.
      }
    }
  } else if (typeof window !== 'undefined' && window.location) {
    try {
      const locOrigin = window.location.origin;
      const locPath = window.location.pathname;
      if (typeof locOrigin === 'string' && /^https?:\/\//i.test(locOrigin)) {
        origin = locOrigin;
      }
      if (typeof locPath === 'string') {
        pathname = sanitizeRelativePathname(locPath);
      }
    } catch {
      return '';
    }
  }

  if (!pathname) return '';

  const params = new URLSearchParams();
  params.set('tab', 'transcript');
  params.set('clip', clipParam);
  const validHl = parseHighlightIdParam(options.highlightId);
  if (validHl) {
    params.set('hl', validHl);
  }
  return `${origin}${pathname}?${params.toString()}`;
}

/** Formats a clean plain-text internal clip share snippet containing timestamp range, optional context, and authenticated URL. */
export function formatClipShareText(options: FormatClipShareTextOptions): string {
  if (!options || typeof options !== 'object') return '';
  const url = typeof options.url === 'string' ? options.url.replace(UNSAFE_URL_CHARS_RE, '').trim() : '';
  if (!url) return '';
  const rangeText = `${formatClipTimestamp(options.startSeconds)} - ${formatClipTimestamp(options.endSeconds)}`;
  const cleanTitle = sanitizeClipText(options.title);
  const cleanExcerpt = sanitizeClipText(options.excerpt);
  const header = cleanTitle ? `[${rangeText}] ${cleanTitle}` : `[${rangeText}]`;
  const lines = [header];
  if (cleanExcerpt) lines.push(cleanExcerpt);
  lines.push(url);
  return lines.join('\n');
}

/**
 * Evaluates bounded clip playback on raw `timeupdate` BEFORE any UI throttler so stop/loop latency is instant.
 * Returns `{ action: 'loop', targetSeconds: clip.startSeconds }` when `loop` is enabled and playback reached `endSeconds`,
 * `{ action: 'stop', targetSeconds: clip.endSeconds }` when `loop` is disabled and playback reached `endSeconds`,
 * or `{ action: 'none' }` otherwise.
 */
export function evaluateClipPlaybackBound(
  currentTimeSeconds: number,
  clip: { startSeconds: number; endSeconds: number; loop?: boolean | undefined } | null | undefined,
): ClipPlaybackBoundAction {
  if (!clip || typeof clip !== 'object') return { action: 'none' };
  if (!isFiniteNonNegative(currentTimeSeconds)) return { action: 'none' };
  if (!isFiniteNonNegative(clip.startSeconds) || !isFiniteNonNegative(clip.endSeconds)) return { action: 'none' };
  if (clip.endSeconds <= clip.startSeconds) return { action: 'none' };

  if (currentTimeSeconds >= clip.endSeconds) {
    if (clip.loop === true) {
      return { action: 'loop', targetSeconds: normalizeZero(clip.startSeconds) };
    }
    return { action: 'stop', targetSeconds: normalizeZero(clip.endSeconds) };
  }
  return { action: 'none' };
}

/** Computes `[0, 100]` progress percentage within an active clip window. */
export function computeClipProgressPercent(
  currentTimeSeconds: number | null | undefined,
  clip: ClipRange | null | undefined,
): number {
  if (!clip || !isFiniteNonNegative(clip.startSeconds) || !isFiniteNonNegative(clip.endSeconds)) return 0;
  const span = clip.endSeconds - clip.startSeconds;
  if (span <= 0) return 0;
  if (!isFiniteNonNegative(currentTimeSeconds)) return 0;
  const clamped = Math.min(clip.endSeconds, Math.max(clip.startSeconds, currentTimeSeconds));
  return Math.min(100, Math.max(0, ((clamped - clip.startSeconds) / span) * 100));
}

/**
 * Resolves the sanitized active transcript caption line for the current clip position from already-loaded,
 * RLS-filtered transcript segments (respecting redaction; zero extra RPCs).
 */
export function findClipCaptionLine(
  segments: readonly ClipSegmentLike[] | null | undefined,
  currentTimeSeconds: number | null | undefined,
  clip: ClipRange | null | undefined,
): ClipCaptionLine | null {
  if (!clip || !Array.isArray(segments) || segments.length === 0) return null;
  if (!isFiniteNonNegative(clip.startSeconds) || !isFiniteNonNegative(clip.endSeconds) || clip.endSeconds <= clip.startSeconds) {
    return null;
  }

  const probeTime =
    isFiniteNonNegative(currentTimeSeconds) &&
    currentTimeSeconds >= clip.startSeconds &&
    currentTimeSeconds <= clip.endSeconds
      ? currentTimeSeconds
      : clip.startSeconds;

  const indexed: Array<{ id: string; startSeconds: number; endSeconds?: number | undefined; seg: ClipSegmentLike }> = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg || typeof seg !== 'object' || !isFiniteNonNegative(seg.startSeconds)) continue;
    const end = isFiniteNonNegative(seg.endSeconds) ? seg.endSeconds : undefined;
    indexed.push({
      id: typeof seg.id === 'string' && seg.id !== '' ? seg.id : `clip-seg-${i}`,
      startSeconds: seg.startSeconds,
      ...(end !== undefined ? { endSeconds: end } : {}),
      seg,
    });
  }

  const active = activeTranscriptSegment(indexed, probeTime);
  if (active) {
    const activeEnd = active.endSeconds ?? active.startSeconds;
    const overlapsClip = active.startSeconds <= clip.endSeconds && activeEnd >= clip.startSeconds;
    if (overlapsClip) {
      const text = sanitizeClipText(active.seg.text);
      if (text !== '') {
        return {
          speakerLabel: sanitizeClipText(active.seg.speakerLabel),
          text,
        };
      }
    }
  }

  // Fall back to the first segment overlapping the clip window.
  let firstInClip: ClipSegmentLike | null = null;
  for (const item of indexed) {
    const itemEnd = item.endSeconds ?? item.startSeconds;
    const overlaps = item.startSeconds <= clip.endSeconds && itemEnd >= clip.startSeconds;
    if (!overlaps) continue;
    if (!firstInClip || item.startSeconds < firstInClip.startSeconds) {
      const text = sanitizeClipText(item.seg.text);
      if (text !== '') {
        firstInClip = item.seg;
      }
    }
  }
  if (!firstInClip) return null;
  const fallbackText = sanitizeClipText(firstInClip.text);
  if (!fallbackText) return null;
  return {
    speakerLabel: sanitizeClipText(firstInClip.speakerLabel),
    text: fallbackText,
  };
}
