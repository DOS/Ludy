// SPDX-License-Identifier: AGPL-3.0-only
// Pure model of the mobile multi-meeting Highlight Reel (issue #12394): clip shape, bounded composition from
// published transcript lines, clip navigation and the internal link. No media URL or ticket is ever held.

import { resolveMobileHighlightClipRange } from './clips.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import { linesOf, type MeetingHighlight } from './highlights.ts';

export const REEL_MEETINGS_MAX = 8;
export const REEL_CLIPS_MAX = 30;
export const REEL_CAPTIONS_MAX = 20;

export const REEL_TARGET_KINDS = ['party', 'deal', 'project'] as const;
export type ReelTargetKind = (typeof REEL_TARGET_KINDS)[number];
export interface ReelTarget {
  kind: ReelTargetKind;
  id: string;
  name: string;
}
export type ReelScope = { type: 'all' } | { type: 'mine' } | { type: 'linked'; target: ReelTarget };

export interface ReelCaption {
  startSeconds: number;
  endSeconds: number;
  speakerLabel: string;
  text: string;
}

export interface ReelClip {
  highlightId: string;
  meetingId: string;
  meetingTitle: string;
  startSeconds: number;
  clipEndSeconds: number;
  captions: ReelCaption[];
  hasAudio: boolean;
}

export function toReelCaption(raw: {
  startSeconds: number;
  endSeconds: number;
  speakerLabel: string | null;
  text: string;
}): ReelCaption {
  return {
    startSeconds: raw.startSeconds,
    endSeconds: raw.endSeconds,
    speakerLabel: sanitizeHermesDisplayLine(raw.speakerLabel ?? ''),
    text: sanitizeHermesDisplayLine(raw.text),
  };
}

export function composeMeetingClips(input: {
  meeting: { id: string; title: string; hasAudio?: boolean; lengthSeconds?: number | null };
  highlights: readonly MeetingHighlight[];
  segments: readonly (ReelCaption & { stage: string })[];
  mineOnly: boolean;
}): ReelClip[] {
  const published = input.segments.filter((segment) => segment.stage === 'published');
  // Members can mark the same range: one clip per range, the caller's own mark first.
  const ranges = new Map<string, MeetingHighlight>();
  for (const highlight of input.highlights) {
    if (input.mineOnly && !highlight.mine) continue;
    const key = `${highlight.startSeconds}:${highlight.endSeconds}`;
    if (!ranges.has(key) || highlight.mine) ranges.set(key, highlight);
  }
  return [...ranges.values()]
    .sort((a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds)
    .map((highlight) => {
      const range = resolveMobileHighlightClipRange({
        highlight,
        segments: published,
        durationSeconds: input.meeting.lengthSeconds ?? null,
      });
      return {
        highlightId: highlight.id,
        meetingId: input.meeting.id,
        meetingTitle: sanitizeHermesDisplayLine(input.meeting.title),
        startSeconds: range.startSeconds,
        clipEndSeconds: range.endSeconds,
        captions: linesOf(highlight, published).slice(0, REEL_CAPTIONS_MAX).map(toReelCaption),
        hasAudio: input.meeting.hasAudio === true,
      };
    });
}

/**
 * The caption line at this playback second, else the first line of the clip. Null once the last line of a clip
 * cut at REEL_CAPTIONS_MAX has ended: the lines spoken after it are missing (same rule as web findReelCaptionLine).
 */
export function captionAt(clip: ReelClip, seconds: number): ReelCaption | null {
  let current: ReelCaption | null = clip.captions[0] ?? null;
  let maxEnd = 0;
  for (const caption of clip.captions) {
    if (caption.startSeconds <= seconds) current = caption;
    maxEnd = Math.max(maxEnd, caption.endSeconds);
  }
  const capped = clip.captions.length >= REEL_CAPTIONS_MAX;
  if (capped && current && seconds >= maxEnd && maxEnd > current.startSeconds) return null;
  return current;
}

/** The next clip with audio after `from` in `direction`, or null at either end. */
export function nextPlayableIndex(clips: readonly ReelClip[], from: number, direction: 1 | -1): number | null {
  for (let i = from + direction; i >= 0 && i < clips.length; i += direction) {
    if (clips[i]?.hasAudio) return i;
  }
  return null;
}

/** Manual Prev/Next step state: resets `wantsPlay` when landing on a clip without audio. */
export function stepReelSelection(input: {
  clips: readonly ReelClip[];
  index: number;
  direction: 1 | -1;
  wantsPlay: boolean;
}): { index: number; wantsPlay: boolean } | null {
  const next = input.index + input.direction;
  if (next < 0 || next >= input.clips.length) return null;
  const target = input.clips[next];
  return {
    index: next,
    wantsPlay: target?.hasAudio ? input.wantsPlay : false,
  };
}

/** True when the OS paused an actively playing clip mid-clip (not clip end or our own pause). */
export function isExternalClipPause(input: {
  wantsPlay: boolean;
  armedForKey: string | null;
  playKey: string | null;
  snapshot: { status: string; meetingId: string | null; currentSeconds: number; didJustFinish: boolean };
  clip: ReelClip | null;
  decisionAction: string;
}): boolean {
  if (!input.wantsPlay || !input.clip || !input.playKey) return false;
  if (input.armedForKey !== input.playKey) return false;
  if (input.snapshot.meetingId !== input.clip.meetingId) return false;
  if (input.snapshot.status !== 'paused' || input.snapshot.didJustFinish) return false;
  if (input.snapshot.currentSeconds >= input.clip.clipEndSeconds) return false;
  return input.decisionAction !== 'stop';
}

/** True when a clip is reloading (for example on 401 token refresh) and must disarm until playing resumes. */
export function shouldDisarmForReload(status: string): boolean {
  return status === 'loading' || status === 'ready';
}

/** True when native audio resumes for the current clip while the reel UI is paused (`wantsPlay === false`). */
export function shouldPauseUnexpectedPlay(input: {
  wantsPlay: boolean;
  clip: ReelClip | null;
  snapshot: { status: string; meetingId: string | null };
}): boolean {
  return (
    !input.wantsPlay &&
    input.clip !== null &&
    input.snapshot.meetingId === input.clip.meetingId &&
    input.snapshot.status === 'playing'
  );
}

/** Entities the loaded meetings are linked to, for the scope chips. */
export function reelTargetsOf(
  meetings: readonly { links?: readonly { kind: string; id: string; name: string }[] }[],
): ReelTarget[] {
  const seen = new Map<string, ReelTarget>();
  for (const meeting of meetings) {
    for (const link of meeting.links ?? []) {
      const kind = REEL_TARGET_KINDS.find((value) => value === link.kind);
      const name = sanitizeHermesDisplayLine(link.name);
      if (kind && name && !seen.has(`${kind}:${link.id}`)) seen.set(`${kind}:${link.id}`, { kind, id: link.id, name });
    }
  }
  return [...seen.values()].slice(0, 12);
}
