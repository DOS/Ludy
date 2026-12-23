// SPDX-License-Identifier: AGPL-3.0-only
// Pure Hermes-safe bounded Audio Clip (Soundbite) helpers for Ludy Mobile Meetings (issue #12058):
// resolves non-zero bounded clip ranges from highlight anchors + transcript segments, builds
// authorized in-org deep-link URLs with zero media tickets (ADR-0047), and evaluates playback bounds.

import { normalizeServerUrl, serverAllowed, type ServerPolicy } from '../../config.ts';
import type { MeetingAudioSnapshot } from '../../platform/audio-player.ts';
import { isValidUuid } from '../conversations/model.ts';
import { isUnicodeControlOrFormat } from './hermes-unicode.ts';
import {
  covers,
  formatHighlightRangeLabel,
  HIGHLIGHT_SECOND_MAX,
  secondOf,
  type HighlightRange,
} from './highlights.ts';

export const MOBILE_CLIP_DEFAULT_TAIL_SECONDS = 15;
export const MOBILE_CLIP_MIN_SPAN_SECONDS = 1;

export interface MobileAudioClipRange {
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly highlightId?: string | null;
}

export interface ActiveMobileAudioClip extends MobileAudioClipRange {
  readonly meetingId: string;
  readonly loop: boolean;
}

export type MobileClipBoundDecision =
  | { readonly action: 'noop' }
  | { readonly action: 'loop'; readonly seekToSeconds: number }
  | { readonly action: 'stop'; readonly seekToSeconds: number };

const FORBIDDEN_CLIP_QUERY_PARAMS = new Set([
  'ticket',
  'media_ticket',
  'mediaticket',
  'token',
  'access_token',
  'sig',
  'signature',
  'auth',
  'key',
]);

function normalizeDurationLimit(durationSeconds: number | null | undefined): number | null {
  if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return null;
  }
  const floored = Math.floor(durationSeconds);
  if (floored <= 0) return null;
  return Math.min(HIGHLIGHT_SECOND_MAX, floored);
}

function normalizeTailSeconds(tailSeconds: number | undefined): number {
  if (typeof tailSeconds !== 'number' || !Number.isFinite(tailSeconds) || tailSeconds <= 0) {
    return MOBILE_CLIP_DEFAULT_TAIL_SECONDS;
  }
  return Math.min(HIGHLIGHT_SECOND_MAX, Math.max(MOBILE_CLIP_MIN_SPAN_SECONDS, Math.floor(tailSeconds)));
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        if (isUnicodeControlOrFormat(cp)) return true;
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
    if (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0b ||
      code === 0x0c ||
      code === 0x0d ||
      code === 0x00a0 ||
      code === 0x2028 ||
      code === 0x2029 ||
      isUnicodeControlOrFormat(code)
    ) {
      return true;
    }
  }
  return false;
}

function isHermesSafeOrgSlug(orgSlug: unknown): orgSlug is string {
  if (typeof orgSlug !== 'string' || orgSlug.length === 0) return false;
  if (orgSlug === '.' || orgSlug === '..') return false;
  if (orgSlug.includes('/') || orgSlug.includes('\\')) return false;
  if (hasControlOrWhitespace(orgSlug)) return false;
  if (/%2e/i.test(orgSlug) || /%2f/i.test(orgSlug) || /%5c/i.test(orgSlug)) return false;
  try {
    const decoded = decodeURIComponent(orgSlug);
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

function normalizeMeetingIdKey(meetingId: string | null | undefined): string | null {
  if (typeof meetingId !== 'string') return null;
  const trimmed = meetingId.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolves a bounded, non-zero playback range `[startSeconds, endSeconds]` for a meeting highlight
 * using loaded transcript segment end bounds when available, falling back to `+15s` tail clamped
 * to the recording duration so single-line highlights never produce 0-second playback.
 */
export function resolveMobileHighlightClipRange(input: {
  readonly highlight: Pick<HighlightRange, 'startSeconds' | 'endSeconds'> & { readonly id?: string | null };
  readonly segments?: readonly { readonly startSeconds: number; readonly endSeconds?: number | null }[];
  readonly durationSeconds?: number | null;
  readonly fallbackTailSeconds?: number;
}): MobileAudioClipRange {
  const rawStart = secondOf(input.highlight?.startSeconds ?? 0);
  const rawEnd = secondOf(input.highlight?.endSeconds ?? rawStart);
  const anchorStart = Math.min(rawStart, rawEnd);
  const anchorEnd = Math.max(rawStart, rawEnd);
  const tail = normalizeTailSeconds(input.fallbackTailSeconds);
  const maxDuration = normalizeDurationLimit(input.durationSeconds);

  let maxCoveredSegEnd = -1;
  if (Array.isArray(input.segments)) {
    const anchorRange: HighlightRange = { startSeconds: anchorStart, endSeconds: anchorEnd };
    for (const seg of input.segments) {
      if (!seg || typeof seg !== 'object') continue;
      if (typeof seg.startSeconds !== 'number' || !Number.isFinite(seg.startSeconds)) continue;
      if (!covers(anchorRange, seg.startSeconds)) continue;
      if (typeof seg.endSeconds === 'number' && Number.isFinite(seg.endSeconds) && seg.endSeconds > anchorStart) {
        const segEndCeil = Math.min(HIGHLIGHT_SECOND_MAX, Math.ceil(seg.endSeconds));
        if (segEndCeil > maxCoveredSegEnd) {
          maxCoveredSegEnd = segEndCeil;
        }
      }
    }
  }

  let startSeconds = anchorStart;
  let endSeconds: number;
  if (maxCoveredSegEnd > anchorStart) {
    endSeconds = Math.max(anchorEnd, maxCoveredSegEnd);
  } else if (anchorEnd > anchorStart) {
    endSeconds = anchorEnd;
  } else {
    endSeconds = Math.min(HIGHLIGHT_SECOND_MAX, anchorStart + tail);
  }

  if (maxDuration !== null) {
    if (startSeconds >= maxDuration) {
      startSeconds = Math.max(0, maxDuration - MOBILE_CLIP_MIN_SPAN_SECONDS);
      endSeconds = maxDuration;
    } else {
      endSeconds = Math.min(endSeconds, maxDuration);
      if (endSeconds <= startSeconds) {
        endSeconds = Math.min(maxDuration, startSeconds + MOBILE_CLIP_MIN_SPAN_SECONDS);
      }
    }
  } else if (endSeconds <= startSeconds) {
    endSeconds = Math.min(HIGHLIGHT_SECOND_MAX, startSeconds + tail);
  }

  const normalizedId =
    typeof input.highlight?.id === 'string' && input.highlight.id.trim().length > 0
      ? input.highlight.id.trim()
      : null;

  return {
    startSeconds,
    endSeconds,
    ...(normalizedId !== null ? { highlightId: normalizedId } : {}),
  };
}

/**
 * Formats a bounded clip range as `mm:ss - mm:ss` (or `hh:mm:ss - hh:mm:ss`) using ASCII hyphens.
 */
export function formatMobileClipRangeLabel(range: Pick<MobileAudioClipRange, 'startSeconds' | 'endSeconds'>): string {
  return formatHighlightRangeLabel({
    startSeconds: range.startSeconds,
    endSeconds: range.endSeconds,
  });
}

/**
 * Builds an authorized in-org deep-link URL for a meeting highlight clip:
 * `${serverUrl}/${orgSlug}/meetings/${meetingId}?tab=transcript&clip=${start}-${end}&hl=${id}`
 * When `segmentId` is a valid UUID, appends `&seg=${segmentId}` so the existing web meeting
 * route (`validateSearch` reading `?seg=`) immediately scrolls to and marks the anchor line.
 * Strictly adheres to ADR-0047: never embeds media tickets, tokens, or unauthenticated media URLs.
 */
export function buildMobileClipDeepLinkUrl(input: {
  readonly serverUrl: string;
  readonly orgSlug: string;
  readonly meetingId: string;
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly highlightId?: string | null;
  readonly segmentId?: string | null;
  readonly policy?: ServerPolicy;
}): string | null {
  if (!input || typeof input !== 'object') return null;
  const origin = normalizeServerUrl(input.serverUrl);
  if (!origin) return null;
  if (input.policy && !serverAllowed(input.policy, origin)) return null;
  if (!isHermesSafeOrgSlug(input.orgSlug)) return null;

  const rawMeetingId = typeof input.meetingId === 'string' ? input.meetingId.trim().toLowerCase() : '';
  if (!isValidUuid(rawMeetingId)) return null;

  const rawStart = secondOf(input.startSeconds);
  const rawEnd = secondOf(input.endSeconds);
  const start = Math.min(rawStart, rawEnd);
  const end = Math.max(rawStart, rawEnd);

  const rawHl = typeof input.highlightId === 'string' ? input.highlightId.trim().toLowerCase() : '';
  const safeHl = rawHl !== '' && isValidUuid(rawHl) ? rawHl : null;

  const rawSeg = typeof input.segmentId === 'string' ? input.segmentId.trim().toLowerCase() : '';
  const safeSeg = rawSeg !== '' && isValidUuid(rawSeg) ? rawSeg : null;

  const encodedOrg = encodeURIComponent(input.orgSlug);
  const params = [`tab=transcript`, `clip=${start}-${end}`];
  if (safeHl) params.push(`hl=${safeHl}`);
  if (safeSeg) params.push(`seg=${safeSeg}`);
  const candidate = `${origin}/${encodedOrg}/meetings/${rawMeetingId}?${params.join('&')}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.origin !== origin || parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (!parsed.pathname.startsWith(`/${encodedOrg}/meetings/`)) {
    return null;
  }
  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_CLIP_QUERY_PARAMS.has(key.toLowerCase())) {
      return null;
    }
  }
  return parsed.toString();
}

/**
 * Evaluates whether bounded clip playback has reached or passed `clip.endSeconds` for the active
 * meeting and returns the next deterministic playback action (`noop`, `stop`, or `loop`).
 */
export function evaluateMobileClipBound(input: {
  readonly clip: ActiveMobileAudioClip | null | undefined;
  readonly snapshot: Pick<MeetingAudioSnapshot, 'status' | 'meetingId' | 'currentSeconds' | 'didJustFinish'>;
  readonly meetingId: string;
}): MobileClipBoundDecision {
  const { clip, snapshot, meetingId } = input;
  if (!clip || !snapshot) return { action: 'noop' };

  const targetMeeting = normalizeMeetingIdKey(meetingId);
  const clipMeeting = normalizeMeetingIdKey(clip.meetingId);
  const snapshotMeeting = normalizeMeetingIdKey(snapshot.meetingId);
  if (!targetMeeting || clipMeeting !== targetMeeting || snapshotMeeting !== targetMeeting) {
    return { action: 'noop' };
  }

  if (
    typeof clip.startSeconds !== 'number' ||
    !Number.isFinite(clip.startSeconds) ||
    clip.startSeconds < 0 ||
    typeof clip.endSeconds !== 'number' ||
    !Number.isFinite(clip.endSeconds) ||
    clip.endSeconds <= clip.startSeconds
  ) {
    return { action: 'noop' };
  }

  const reachedEnd =
    (snapshot.status === 'playing' &&
      typeof snapshot.currentSeconds === 'number' &&
      Number.isFinite(snapshot.currentSeconds) &&
      snapshot.currentSeconds >= clip.endSeconds) ||
    snapshot.didJustFinish === true;

  if (!reachedEnd) {
    return { action: 'noop' };
  }

  if (clip.loop) {
    return { action: 'loop', seekToSeconds: clip.startSeconds };
  }
  return { action: 'stop', seekToSeconds: clip.startSeconds };
}
