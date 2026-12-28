// SPDX-License-Identifier: AGPL-3.0-only
// Sticky synced mini-player for Meeting Detail (#9221, #9649): transports, chapter markers & stepping,
// active chapter readout, 10s step seek, accessible range scrub, speed selector, Follow Transcript toggle,
// and WCAG 2.1.4-scoped playback keyboard shortcuts.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import type { Chapters } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { isImeComposing, type ImeKeyboardEventLike } from '../lib/ime.ts';
import {
  computeClipProgressPercent,
  evaluateClipPlaybackBound,
  sanitizeClipText,
  type ActiveMeetingClip,
  type ClipCaptionLine,
} from '../lib/meeting-clips.ts';
import { PLAYBACK_RATES, type PlaybackRate } from '../lib/playback.ts';
import {
  FollowTranscriptIcon,
  Forward10Icon,
  KeyboardIcon,
  NextChapterIcon,
  PauseIcon,
  PlayIcon,
  PrevChapterIcon,
  Rewind10Icon,
} from './meeting-ux-icons.tsx';
import { PlaybackSpeed } from './playback-speed.tsx';
import { clock } from './meeting-transcript.tsx';
import '../styles/meetings-detail-ux.css';

export const SEEK_STEP_SECONDS = 10;
export const TIME_UPDATE_THROTTLE_MS = 250;
export const MAX_TIME_UPDATE_THROTTLE_MS = 60_000;
export const CHAPTER_MARKER_MIN_GAP_PERCENT = 1.5;

const FORMAT_CHARS_RE = /\p{Cf}/gu;
const WHITESPACE_RE = /\s+/gu;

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

/**
 * Strips lone UTF-16 surrogates, Unicode Tags (U+E0000..U+E007F), C0/C1 controls, and invisible fillers,
 * turning whitespace controls and line separators into ASCII spaces so chapter text stays single-line.
 */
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

/** Sanitizes chapter identifiers/titles onto a single NFC-normalized line free of C0/C1, BiDi, and invisible chars. */
function sanitizeMiniPlayerText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  return stripLoneSurrogatesAndControls(value)
    .replace(FORMAT_CHARS_RE, '')
    .normalize('NFC')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

export interface MiniPlayerChapter {
  id: string;
  title: string;
  startSeconds: number;
}

export interface MiniPlayerChapterMarker extends MiniPlayerChapter {
  percent: number;
}

/**
 * Selects only the chapters visible to the current caller from the already-loaded `chaptersGet` payload.
 * Non-recorders strictly receive published chapters; recorders see their active draft if present, else published.
 */
export function selectVisibleMiniPlayerChapters(
  chaptersData: Chapters | undefined,
  isRecorder: boolean,
  meetingId?: string,
): MiniPlayerChapter[] {
  if (!chaptersData || typeof chaptersData !== 'object') return [];
  if (meetingId !== undefined) {
    if (typeof meetingId !== 'string' || typeof chaptersData.meetingId !== 'string') return [];
    const expectedId = meetingId.trim().toLowerCase();
    const payloadId = chaptersData.meetingId.trim().toLowerCase();
    if (!expectedId || payloadId !== expectedId) return [];
  }
  const draft = Array.isArray(chaptersData.draft) ? chaptersData.draft : [];
  const published = Array.isArray(chaptersData.published) ? chaptersData.published : [];
  const source = isRecorder && draft.length > 0 ? draft : published;
  const out: MiniPlayerChapter[] = [];
  const seenIds = new Set<string>();
  for (const chapter of source) {
    if (!chapter || typeof chapter !== 'object') continue;
    if (typeof chapter.id !== 'string' || typeof chapter.title !== 'string') continue;
    if (typeof chapter.startSeconds !== 'number' || !Number.isFinite(chapter.startSeconds) || chapter.startSeconds < 0) {
      continue;
    }
    const id = sanitizeMiniPlayerText(chapter.id);
    const title = sanitizeMiniPlayerText(chapter.title);
    if (!id || !title || seenIds.has(id)) continue;
    seenIds.add(id);
    out.push({
      id,
      title,
      startSeconds: chapter.startSeconds === 0 ? 0 : chapter.startSeconds,
    });
  }
  return out;
}

/**
 * Normalizes chapter items into a clean, strictly increasing list by `startSeconds`,
 * dropping invalid timestamps, empty/invisible titles, out-of-range starts (when duration is known),
 * duplicate timestamps, and duplicate chapter IDs.
 */
export function normalizeMiniPlayerChapters(
  chapters: readonly MiniPlayerChapter[] | undefined,
  durationSeconds?: number | null,
): MiniPlayerChapter[] {
  if (!Array.isArray(chapters) || chapters.length === 0) return [];
  const hasDuration =
    typeof durationSeconds === 'number' &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 0;
  const indexed: Array<{ chapter: MiniPlayerChapter; index: number }> = [];
  for (let i = 0; i < chapters.length; i += 1) {
    const item = chapters[i];
    if (!item || typeof item !== 'object') continue;
    if (typeof item.id !== 'string' || typeof item.title !== 'string') continue;
    const id = sanitizeMiniPlayerText(item.id);
    const title = sanitizeMiniPlayerText(item.title);
    if (!id || !title) continue;
    if (typeof item.startSeconds !== 'number' || !Number.isFinite(item.startSeconds) || item.startSeconds < 0) {
      continue;
    }
    if (hasDuration && item.startSeconds > durationSeconds) continue;
    indexed.push({
      chapter: { id, title, startSeconds: item.startSeconds === 0 ? 0 : item.startSeconds },
      index: i,
    });
  }
  indexed.sort((a, b) => a.chapter.startSeconds - b.chapter.startSeconds || a.index - b.index);
  const deduped: MiniPlayerChapter[] = [];
  const seenIds = new Set<string>();
  for (const entry of indexed) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.startSeconds === entry.chapter.startSeconds) continue;
    if (seenIds.has(entry.chapter.id)) continue;
    seenIds.add(entry.chapter.id);
    deduped.push(entry.chapter);
  }
  return deduped;
}

/**
 * Computes scrub-bar tick marker positions (`[0, 100]` percent) for valid chapters within `[0, durationSeconds]`,
 * suppressing overlapping ticks closer than `minGapPercent` to keep the scrub bar legible.
 */
export function computeChapterMarkers(
  chapters: readonly MiniPlayerChapter[] | undefined,
  durationSeconds: number,
  minGapPercent = CHAPTER_MARKER_MIN_GAP_PERCENT,
): MiniPlayerChapterMarker[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return [];
  const normalized = normalizeMiniPlayerChapters(chapters, durationSeconds);
  const gap = Number.isFinite(minGapPercent) && minGapPercent >= 0 ? minGapPercent : CHAPTER_MARKER_MIN_GAP_PERCENT;
  const markers: MiniPlayerChapterMarker[] = [];
  for (const chapter of normalized) {
    const percent = sliderProgressPercent(chapter.startSeconds, durationSeconds);
    const prev = markers[markers.length - 1];
    if (prev && percent - prev.percent < gap) continue;
    markers.push({ ...chapter, percent });
  }
  return markers;
}

/**
 * Finds the index of the active chapter for `currentSeconds` in a normalized ascending chapter list,
 * or `-1` when no chapters exist or playback is before the first chapter.
 */
export function findActiveChapterIndex(
  chapters: readonly MiniPlayerChapter[],
  currentSeconds: number | null,
): number {
  if (!Array.isArray(chapters) || chapters.length === 0) return -1;
  if (typeof currentSeconds !== 'number' || !Number.isFinite(currentSeconds) || currentSeconds < 0) return -1;
  for (let i = chapters.length - 1; i >= 0; i -= 1) {
    const chapter = chapters[i];
    if (chapter && currentSeconds >= chapter.startSeconds) {
      return i;
    }
  }
  return -1;
}

/**
 * Resolves the clean monotonic previous or next chapter target relative to `currentSeconds`.
 * Returns `null` when stepping before/at the first chapter (`prev`) or at/after the last chapter (`next`).
 */
export function resolveChapterStepTarget(
  chapters: readonly MiniPlayerChapter[],
  currentSeconds: number | null,
  direction: 'prev' | 'next',
): MiniPlayerChapter | null {
  if (!Array.isArray(chapters) || chapters.length === 0) return null;
  const current =
    typeof currentSeconds === 'number' && Number.isFinite(currentSeconds) && currentSeconds >= 0 ? currentSeconds : 0;
  const activeIdx = findActiveChapterIndex(chapters, current);
  if (direction === 'prev') {
    if (activeIdx <= 0) return null;
    return chapters[activeIdx - 1] ?? null;
  }
  const nextIdx = activeIdx + 1;
  if (nextIdx >= chapters.length) return null;
  return chapters[nextIdx] ?? null;
}

/** Steps playback speed one notch down or up across `PLAYBACK_RATES`, clamped at both ends. */
export function stepPlaybackRate(current: PlaybackRate, direction: 'down' | 'up'): PlaybackRate {
  const idx = PLAYBACK_RATES.indexOf(current);
  const baseIdx = idx >= 0 ? idx : 0;
  const nextIdx =
    direction === 'down'
      ? Math.max(0, baseIdx - 1)
      : Math.min(PLAYBACK_RATES.length - 1, baseIdx + 1);
  return PLAYBACK_RATES[nextIdx] ?? PLAYBACK_RATES[0];
}

export interface ShortcutElementLike {
  tagName?: string | undefined;
  isContentEditable?: boolean | undefined;
  contains?(node: unknown): boolean;
  closest?(selector: string): ShortcutElementLike | null;
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
  querySelectorAll?(selector: string): Iterable<ShortcutElementLike>;
}

export interface ShortcutDocumentLike {
  body?: ShortcutElementLike | null | undefined;
  documentElement?: ShortcutElementLike | null | undefined;
  activeElement?: unknown;
  querySelectorAll?(selector: string): Iterable<ShortcutElementLike>;
}

export interface ShortcutKeyEventLike extends ImeKeyboardEventLike {
  key: string;
  metaKey?: boolean | undefined;
  ctrlKey?: boolean | undefined;
  altKey?: boolean | undefined;
  shiftKey?: boolean | undefined;
  repeat?: boolean | undefined;
  defaultPrevented?: boolean | undefined;
  target?: unknown;
}

export interface MiniPlayerShortcutContext {
  scopeElement: ShortcutElementLike | null | undefined;
  activeElement?: unknown;
  document?: ShortcutDocumentLike | null | undefined;
  hasChapters: boolean;
}

export type MiniPlayerShortcutAction =
  | { type: 'togglePlay' }
  | { type: 'seekBy'; deltaSeconds: number }
  | { type: 'stepRate'; direction: 'down' | 'up' }
  | { type: 'stepChapter'; direction: 'prev' | 'next' }
  | { type: 'toggleFollow' };

const EDITABLE_GUARD_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="searchbox"]',
  '[role="spinbutton"]',
].join(', ');

const OVERLAY_GUARD_SELECTOR = [
  'dialog[open]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="popover-content"]',
  '[data-slot="sheet-content"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="select-content"]',
].join(', ');

const SPACE_INTERACTIVE_SELECTOR = [
  'button',
  'a',
  'summary',
  'input',
  'select',
  'textarea',
  'audio',
  'video',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="radio"]',
  '[role="slider"]',
].join(', ');

const ARROW_INTERACTIVE_SELECTOR = [
  'input',
  'textarea',
  'select',
  'audio',
  'video',
  '[role="slider"]',
  '[role="tab"]',
  '[role="tablist"]',
  '[role="menu"]',
  '[role="menubar"]',
  '[role="listbox"]',
  '[role="radiogroup"]',
].join(', ');

function asElementLike(value: unknown): ShortcutElementLike | null {
  if (!value || typeof value !== 'object') return null;
  return value as ShortcutElementLike;
}

function isBodyOrRoot(el: ShortcutElementLike | null, doc: ShortcutDocumentLike | null | undefined): boolean {
  if (!el) return true;
  if (doc && (el === doc.body || el === doc.documentElement)) return true;
  const tag = el.tagName?.toUpperCase();
  return tag === 'BODY' || tag === 'HTML';
}

function isEditableElement(el: ShortcutElementLike | null): boolean {
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  const ce = el.getAttribute?.('contenteditable');
  if (ce !== null && ce !== undefined && ce.toLowerCase() !== 'false') return true;
  return Boolean(el.closest?.(EDITABLE_GUARD_SELECTOR));
}

const SPACE_INTERACTIVE_TAGS = new Set(['BUTTON', 'A', 'SUMMARY', 'INPUT', 'SELECT', 'TEXTAREA', 'AUDIO', 'VIDEO']);
const SPACE_INTERACTIVE_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'switch', 'radio', 'slider']);

const ARROW_INTERACTIVE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'AUDIO', 'VIDEO']);
const ARROW_INTERACTIVE_ROLES = new Set(['slider', 'tab', 'tablist', 'menu', 'menubar', 'listbox', 'radiogroup']);

function isSpaceInteractiveElement(el: ShortcutElementLike | null): boolean {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag && SPACE_INTERACTIVE_TAGS.has(tag)) return true;
  const role = el.getAttribute?.('role')?.toLowerCase();
  if (role && SPACE_INTERACTIVE_ROLES.has(role)) return true;
  return Boolean(el.closest?.(SPACE_INTERACTIVE_SELECTOR));
}

function isArrowInteractiveElement(el: ShortcutElementLike | null): boolean {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag && ARROW_INTERACTIVE_TAGS.has(tag)) return true;
  const role = el.getAttribute?.('role')?.toLowerCase();
  if (role && ARROW_INTERACTIVE_ROLES.has(role)) return true;
  return Boolean(el.closest?.(ARROW_INTERACTIVE_SELECTOR));
}

function isInsideOverlay(el: ShortcutElementLike | null): boolean {
  if (!el) return false;
  if (el.tagName?.toUpperCase() === 'DIALOG' && el.hasAttribute?.('open')) return true;
  const role = el.getAttribute?.('role')?.toLowerCase();
  if (role === 'dialog' || role === 'alertdialog' || role === 'menu' || role === 'listbox') return true;
  const slot = el.getAttribute?.('data-slot');
  if (
    slot === 'popover-content' ||
    slot === 'sheet-content' ||
    slot === 'dropdown-menu-content' ||
    slot === 'select-content'
  ) {
    return true;
  }
  return Boolean(el.closest?.(OVERLAY_GUARD_SELECTOR));
}

function isHiddenOrClosedOverlay(node: ShortcutElementLike): boolean {
  if (node.hasAttribute?.('hidden')) return true;
  if (node.getAttribute?.('aria-hidden') === 'true') return true;
  if (node.getAttribute?.('data-state') === 'closed') return true;
  if (node.hasAttribute?.('data-closed')) return true;
  if (node.closest?.('[hidden], [inert]')) return true;
  return false;
}

function hasOpenOverlay(doc: ShortcutDocumentLike | null | undefined): boolean {
  if (!doc) return false;
  const root = typeof doc.querySelectorAll === 'function' ? doc : doc.body;
  if (!root || typeof root.querySelectorAll !== 'function') return false;
  for (const node of root.querySelectorAll(OVERLAY_GUARD_SELECTOR)) {
    if (!isHiddenOrClosedOverlay(node)) return true;
  }
  return false;
}

function isWithinShortcutScope(
  scopeElement: ShortcutElementLike | null | undefined,
  targetEl: ShortcutElementLike | null,
  activeEl: ShortcutElementLike | null,
  doc: ShortcutDocumentLike | null | undefined,
): boolean {
  if (!scopeElement) return false;
  if (scopeElement.hasAttribute?.('hidden') || Boolean(scopeElement.closest?.('[hidden], [inert]'))) {
    return false;
  }
  if (activeEl && !isBodyOrRoot(activeEl, doc)) {
    if (!scopeElement.contains?.(activeEl)) return false;
    if (targetEl && !isBodyOrRoot(targetEl, doc) && !scopeElement.contains?.(targetEl)) return false;
    return true;
  }
  return Boolean(targetEl && !isBodyOrRoot(targetEl, doc) && scopeElement.contains?.(targetEl));
}

function mapShortcutKey(
  event: ShortcutKeyEventLike,
  hasChapters: boolean,
): MiniPlayerShortcutAction | null {
  const key = event.key;
  if (key === '[') return { type: 'stepRate', direction: 'down' };
  if (key === ']') return { type: 'stepRate', direction: 'up' };

  if (event.shiftKey) return null;

  if (key === ' ') return { type: 'togglePlay' };
  if (key === 'ArrowLeft') return { type: 'seekBy', deltaSeconds: -SEEK_STEP_SECONDS };
  if (key === 'ArrowRight') return { type: 'seekBy', deltaSeconds: SEEK_STEP_SECONDS };

  const lower = key.toLowerCase();
  if (lower === 'j') return { type: 'seekBy', deltaSeconds: -SEEK_STEP_SECONDS };
  if (lower === 'l') return { type: 'seekBy', deltaSeconds: SEEK_STEP_SECONDS };
  if (lower === 'p') return hasChapters ? { type: 'stepChapter', direction: 'prev' } : null;
  if (lower === 'n') return hasChapters ? { type: 'stepChapter', direction: 'next' } : null;
  if (lower === 'f') return { type: 'toggleFollow' };

  return null;
}

/**
 * Resolves a WCAG 2.1.4-scoped mini-player keyboard shortcut action, or `null` when suppressed.
 * Strictly requires focus/target inside `scopeElement` and suppresses inside form controls,
 * contenteditable regions, open dialogs/popovers/menus, IME composition, and modifier combinations.
 */
export function resolveMiniPlayerShortcut(
  event: ShortcutKeyEventLike,
  context: MiniPlayerShortcutContext,
): MiniPlayerShortcutAction | null {
  if (event.defaultPrevented || event.repeat || isImeComposing(event)) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;

  const candidate = mapShortcutKey(event, context.hasChapters);
  if (!candidate) return null;

  const targetEl = asElementLike(event.target);
  const activeEl = asElementLike(context.activeElement ?? context.document?.activeElement);

  if (!isWithinShortcutScope(context.scopeElement, targetEl, activeEl, context.document)) {
    return null;
  }
  if (isEditableElement(targetEl) || isEditableElement(activeEl)) return null;
  if (isInsideOverlay(targetEl) || isInsideOverlay(activeEl)) return null;
  if (hasOpenOverlay(context.document)) return null;

  if (event.key === ' ') {
    if (isSpaceInteractiveElement(targetEl) || isSpaceInteractiveElement(activeEl)) {
      return null;
    }
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    if (isArrowInteractiveElement(targetEl) || isArrowInteractiveElement(activeEl)) {
      return null;
    }
  }

  return candidate;
}

/** Clamps a target seek timestamp safely to `[0, duration]` when duration is known and positive. */
export function clampSeekSeconds(targetSeconds: number, durationSeconds?: number | null): number {
  if (!Number.isFinite(targetSeconds) || targetSeconds <= 0) return 0;
  if (durationSeconds !== undefined && durationSeconds !== null && Number.isFinite(durationSeconds) && durationSeconds > 0) {
    return Math.min(targetSeconds, durationSeconds);
  }
  return targetSeconds;
}

/** Computes `[0, 100]` progress percentage for the mini-player scrub bar CSS fill. */
export function sliderProgressPercent(currentSeconds: number, durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  if (!Number.isFinite(currentSeconds) || currentSeconds <= 0) return 0;
  return Math.min(100, Math.max(0, (currentSeconds / durationSeconds) * 100));
}

/** Formats playback seconds cleanly using `m:ss` / `h:mm:ss`, falling back for missing values. */
export function formatMiniPlayerTime(seconds: number | null | undefined, fallback = '0:00'): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return fallback;
  }
  return clock(seconds);
}

export interface TimeUpdateThrottler {
  push: (seconds: number) => void;
  flush: (seconds: number) => void;
  cancel: () => void;
}

/**
 * Throttles high-frequency `timeupdate` emissions to `intervalMs` (~4Hz default) while letting
 * discrete events (`seeked`, `play`, `pause`) flush immediately.
 */
export function createTimeUpdateThrottler(
  onEmit: (seconds: number) => void,
  intervalMs = TIME_UPDATE_THROTTLE_MS,
): TimeUpdateThrottler {
  const safeIntervalMs =
    typeof intervalMs === 'number' && Number.isFinite(intervalMs) && intervalMs >= 0
      ? Math.min(intervalMs, MAX_TIME_UPDATE_THROTTLE_MS)
      : TIME_UPDATE_THROTTLE_MS;
  let lastEmitAt = -Infinity;
  let pendingSeconds: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const emitNow = (seconds: number) => {
    clearTimer();
    pendingSeconds = null;
    lastEmitAt = Date.now();
    try {
      onEmit(seconds === 0 ? 0 : seconds);
    } catch {
      // Isolate callback throws so timer state stays consistent and subsequent updates keep emitting.
    }
  };

  return {
    push(seconds: number) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return;
      const now = Date.now();
      const elapsed = now - lastEmitAt;
      if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= safeIntervalMs) {
        emitNow(seconds);
        return;
      }
      pendingSeconds = seconds;
      if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          if (pendingSeconds !== null) {
            emitNow(pendingSeconds);
          }
        }, Math.max(0, safeIntervalMs - elapsed));
      }
    },
    flush(seconds: number) {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return;
      emitNow(seconds);
    },
    cancel() {
      clearTimer();
      pendingSeconds = null;
    },
  };
}

export interface MeetingMiniPlayerProps {
  audioRef: RefObject<HTMLAudioElement | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  containerRef?: RefObject<HTMLElement | null> | undefined;
  shortcutScopeRef?: RefObject<HTMLElement | null> | undefined;
  shortcutsEnabled?: boolean | undefined;
  chapters?: readonly MiniPlayerChapter[] | undefined;
  hasAudioSource: boolean;
  hasVideoSource: boolean;
  isMediaLoading?: boolean | undefined;
  currentTimeSeconds: number | null;
  autoFollow: boolean;
  isPlaying: boolean;
  rate: PlaybackRate;
  stickyClassName?: string | undefined;
  onTimeChange: (seconds: number) => void;
  onPlayingChange: (playing: boolean) => void;
  onSeekSeconds: (seconds: number) => void;
  onAutoFollowChange: (follow: boolean) => void;
  onRateChange: (rate: PlaybackRate) => void;
  activeClip?: ActiveMeetingClip | null | undefined;
  activeClipCaption?: ClipCaptionLine | null | undefined;
  onClearClip?: (() => void) | undefined;
  onToggleClipLoop?: (() => void) | undefined;
  onPlayClip?: ((clip: ActiveMeetingClip) => void) | undefined;
}

function isActivelyPlaying(el: HTMLMediaElement): boolean {
  return el.paused === false && el.ended !== true;
}

export function MeetingMiniPlayer({
  audioRef,
  videoRef,
  containerRef,
  shortcutScopeRef,
  shortcutsEnabled = true,
  chapters,
  hasAudioSource,
  hasVideoSource,
  isMediaLoading = false,
  currentTimeSeconds,
  autoFollow,
  isPlaying,
  rate,
  stickyClassName,
  onTimeChange,
  onPlayingChange,
  onSeekSeconds,
  onAutoFollowChange,
  onRateChange,
  activeClip,
  activeClipCaption,
  onClearClip,
  onToggleClipLoop,
  onPlayClip,
}: MeetingMiniPlayerProps) {
  const t = useTranslations('meetings.detail.miniPlayer');
  const shortcutsPanelId = useId();
  const [durationSeconds, setDurationSeconds] = useState<number>(0);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const sectionRef = useRef<HTMLElement | null>(null);
  const shortcutsToggleRef = useRef<HTMLButtonElement | null>(null);
  const activeElementRef = useRef<HTMLMediaElement | null>(null);
  const throttlerRef = useRef<TimeUpdateThrottler | null>(null);
  const onTimeChangeRef = useRef(onTimeChange);
  onTimeChangeRef.current = onTimeChange;
  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;
  const activeClipRef = useRef<ActiveMeetingClip | null>(activeClip ?? null);
  activeClipRef.current = activeClip ?? null;
  const onClearClipRef = useRef(onClearClip);
  onClearClipRef.current = onClearClip;
  const endedAtClipMediaEndRef = useRef<HTMLMediaElement | null>(null);

  const setSectionNode = useCallback(
    (node: HTMLElement | null) => {
      sectionRef.current = node;
      if (containerRef) {
        (containerRef as { current: HTMLElement | null }).current = node;
      }
    },
    [containerRef],
  );

  const hasDuration = Number.isFinite(durationSeconds) && durationSeconds > 0;
  const displayCurrent = clampSeekSeconds(currentTimeSeconds ?? 0, hasDuration ? durationSeconds : undefined);

  const playableChapters = useMemo(
    () => normalizeMiniPlayerChapters(chapters, hasDuration ? durationSeconds : undefined),
    [chapters, hasDuration, durationSeconds],
  );
  const chapterMarkers = useMemo(
    () => computeChapterMarkers(playableChapters, durationSeconds),
    [playableChapters, durationSeconds],
  );
  const activeChapterIndex = useMemo(
    () => findActiveChapterIndex(playableChapters, displayCurrent),
    [playableChapters, displayCurrent],
  );
  const activeChapter = activeChapterIndex >= 0 ? (playableChapters[activeChapterIndex] ?? null) : null;
  const prevChapter = useMemo(
    () => resolveChapterStepTarget(playableChapters, displayCurrent, 'prev'),
    [playableChapters, displayCurrent],
  );
  const nextChapter = useMemo(
    () => resolveChapterStepTarget(playableChapters, displayCurrent, 'next'),
    [playableChapters, displayCurrent],
  );

  const getLiveDriver = (): HTMLMediaElement | null => {
    const elements = [audioRef.current, videoRef.current].filter((el): el is HTMLMediaElement => el !== null);
    const playing = elements.find(isActivelyPlaying);
    if (playing) return playing;
    if (activeElementRef.current && elements.includes(activeElementRef.current)) {
      return activeElementRef.current;
    }
    return audioRef.current ?? videoRef.current ?? null;
  };

  const togglePlayback = () => {
    const elements = [audioRef.current, videoRef.current].filter((el): el is HTMLMediaElement => el !== null);
    const playing = elements.filter(isActivelyPlaying);
    if (playing.length > 0) {
      for (const el of playing) {
        el.pause();
      }
      return;
    }
    const preferred =
      (activeElementRef.current && elements.includes(activeElementRef.current) ? activeElementRef.current : null) ??
      audioRef.current ??
      videoRef.current;
    if (!preferred) return;
    const clip = activeClipRef.current;
    if (clip) {
      const cur = Number.isFinite(preferred.currentTime) ? preferred.currentTime : 0;
      const prefDuration =
        Number.isFinite(preferred.duration) && preferred.duration > 0
          ? preferred.duration
          : hasDuration
            ? durationSeconds
            : undefined;
      const effectiveEnd = prefDuration !== undefined ? Math.min(clip.endSeconds, prefDuration) : clip.endSeconds;
      if (preferred.ended || cur < clip.startSeconds || cur >= effectiveEnd - 0.05) {
        const start = clampSeekSeconds(clip.startSeconds, prefDuration);
        endedAtClipMediaEndRef.current = null;
        try {
          preferred.currentTime = start;
        } catch {
          // Ignore unready media elements.
        }
        onSeekSeconds(start);
        throttlerRef.current?.flush(start);
      }
    }
    activeElementRef.current = preferred;
    void Promise.resolve(preferred.play?.()).catch(() => undefined);
  };

  const handleClipPlayClick = () => {
    const clip = activeClipRef.current;
    if (!clip) return;
    // Move focus to the mini-player landmark before the Play/Replay button unmounts on playback start.
    sectionRef.current?.focus({ preventScroll: true });
    if (onPlayClip) {
      onPlayClip(clip);
      return;
    }
    const elements = [audioRef.current, videoRef.current].filter((el): el is HTMLMediaElement => el !== null);
    const preferred =
      (activeElementRef.current && elements.includes(activeElementRef.current) ? activeElementRef.current : null) ??
      audioRef.current ??
      videoRef.current;
    if (!preferred) return;
    const start = clampSeekSeconds(clip.startSeconds, hasDuration ? durationSeconds : undefined);
    try {
      preferred.currentTime = start;
    } catch {
      // Ignore unready media elements.
    }
    onSeekSeconds(start);
    throttlerRef.current?.flush(start);
    activeElementRef.current = preferred;
    void Promise.resolve(preferred.play?.()).catch(() => undefined);
  };

  const getBaseSeconds = () => {
    const active = getLiveDriver();
    if (
      active &&
      Number.isFinite(active.currentTime) &&
      active.currentTime >= 0 &&
      (active.readyState > 0 || active.currentTime > 0)
    ) {
      return active.currentTime;
    }
    if (currentTimeSeconds !== null && Number.isFinite(currentTimeSeconds) && currentTimeSeconds >= 0) {
      return currentTimeSeconds;
    }
    if (active && Number.isFinite(active.currentTime) && active.currentTime >= 0) {
      return active.currentTime;
    }
    return 0;
  };

  const applySeek = (targetSeconds: number) => {
    const clamped = clampSeekSeconds(targetSeconds, hasDuration ? durationSeconds : undefined);
    const clip = activeClipRef.current;
    if (clip && (clamped < clip.startSeconds || clamped >= clip.endSeconds)) {
      activeClipRef.current = null;
      onClearClipRef.current?.();
    }
    onSeekSeconds(clamped);
    throttlerRef.current?.flush(clamped);
    return clamped;
  };

  const stepBy = (delta: number) => {
    applySeek(getBaseSeconds() + delta);
  };

  const stepChapter = (direction: 'prev' | 'next', retainFocusAtBoundary = false) => {
    const target = resolveChapterStepTarget(playableChapters, getBaseSeconds(), direction);
    if (!target) return;
    const clampedTarget = applySeek(target.startSeconds);
    if (retainFocusAtBoundary && resolveChapterStepTarget(playableChapters, clampedTarget, direction) === null) {
      sectionRef.current?.focus({ preventScroll: true });
    }
  };

  const stepRate = (direction: 'down' | 'up') => {
    const nextRate = stepPlaybackRate(rate, direction);
    if (nextRate !== rate) {
      onRateChange(nextRate);
    }
  };

  const closeShortcutsAndRestoreFocus = () => {
    setShortcutsOpen(false);
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (activeEl && sectionRef.current?.contains(activeEl)) {
      shortcutsToggleRef.current?.focus({ preventScroll: true });
    }
  };

  const shortcutHandlersRef = useRef({
    togglePlayback,
    stepBy,
    stepChapter,
    stepRate,
    toggleFollow: () => onAutoFollowChange(!autoFollow),
    closeShortcuts: closeShortcutsAndRestoreFocus,
    hasChapters: playableChapters.length > 0,
    shortcutsOpen,
  });
  shortcutHandlersRef.current = {
    togglePlayback,
    stepBy,
    stepChapter,
    stepRate,
    toggleFollow: () => onAutoFollowChange(!autoFollow),
    closeShortcuts: closeShortcutsAndRestoreFocus,
    hasChapters: playableChapters.length > 0,
    shortcutsOpen,
  };

  useEffect(() => {
    if (!shortcutsEnabled || (!hasAudioSource && !hasVideoSource)) return;
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;

    const onKeyDown = (event: KeyboardEvent) => {
      const scopeElement = (shortcutScopeRef?.current ?? sectionRef.current) as ShortcutElementLike | null;
      const doc = document as unknown as ShortcutDocumentLike;
      if (event.key === 'Escape' && shortcutHandlersRef.current.shortcutsOpen && !event.defaultPrevented && !isImeComposing(event)) {
        const targetEl = asElementLike(event.target);
        const activeEl = asElementLike(document.activeElement);
        if (
          isWithinShortcutScope(scopeElement, targetEl, activeEl, doc) &&
          !isEditableElement(targetEl) &&
          !isEditableElement(activeEl) &&
          !isInsideOverlay(targetEl) &&
          !isInsideOverlay(activeEl) &&
          !hasOpenOverlay(doc)
        ) {
          event.preventDefault();
          shortcutHandlersRef.current.closeShortcuts();
          return;
        }
      }

      const action = resolveMiniPlayerShortcut(event, {
        scopeElement,
        activeElement: document.activeElement,
        document: doc,
        hasChapters: shortcutHandlersRef.current.hasChapters,
      });
      if (!action) return;

      event.preventDefault();
      switch (action.type) {
        case 'togglePlay':
          shortcutHandlersRef.current.togglePlayback();
          break;
        case 'seekBy':
          shortcutHandlersRef.current.stepBy(action.deltaSeconds);
          break;
        case 'stepRate':
          shortcutHandlersRef.current.stepRate(action.direction);
          break;
        case 'stepChapter':
          shortcutHandlersRef.current.stepChapter(action.direction);
          break;
        case 'toggleFollow':
          shortcutHandlersRef.current.toggleFollow();
          break;
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [shortcutsEnabled, hasAudioSource, hasVideoSource, shortcutScopeRef]);

  useEffect(() => {
    if (!hasAudioSource && !hasVideoSource) {
      setDurationSeconds(0);
      setShortcutsOpen(false);
      activeElementRef.current = null;
      return;
    }

    const audioEl = audioRef.current;
    const videoEl = videoRef.current;
    const elements = [audioEl, videoEl].filter((el): el is HTMLMediaElement => el !== null);
    if (elements.length === 0) {
      setDurationSeconds(0);
      activeElementRef.current = null;
      return;
    }
    if (activeElementRef.current && !elements.includes(activeElementRef.current)) {
      activeElementRef.current = null;
    }

    const throttler = createTimeUpdateThrottler((seconds) => {
      onTimeChangeRef.current(seconds);
    }, TIME_UPDATE_THROTTLE_MS);
    throttlerRef.current = throttler;

    const hasValidDuration = (el: HTMLMediaElement | null | undefined): el is HTMLMediaElement =>
      Boolean(el && Number.isFinite(el.duration) && el.duration > 0);

    const pickDriver = (preferred?: HTMLMediaElement | null): HTMLMediaElement | undefined => {
      const playing = elements.find(isActivelyPlaying);
      if (playing) return playing;
      if (activeElementRef.current && elements.includes(activeElementRef.current)) {
        return activeElementRef.current;
      }
      if (preferred && elements.includes(preferred)) {
        return preferred;
      }
      return elements.find(hasValidDuration) ?? audioEl ?? videoEl ?? undefined;
    };

    const syncDuration = (el: HTMLMediaElement | undefined) => {
      if (!el || !hasValidDuration(el)) {
        setDurationSeconds(0);
        return;
      }
      setDurationSeconds(el.duration);
    };

    const handlePlay = (el: HTMLMediaElement) => {
      activeElementRef.current = el;
      // Pause any playing sibling before finalizing state for `el`: the sibling's synchronous
      // `pause` event runs `handlePauseOrEnded` while `el` is already active, and the calls below
      // settle final duration/playing/time for `el`.
      for (const sibling of elements) {
        if (sibling !== el && isActivelyPlaying(sibling)) {
          sibling.pause();
        }
      }
      const clip = activeClipRef.current;
      const effectiveEnd =
        clip && hasValidDuration(el) ? Math.min(clip.endSeconds, el.duration) : clip?.endSeconds;
      if (
        clip &&
        effectiveEnd !== undefined &&
        Number.isFinite(el.currentTime) &&
        (endedAtClipMediaEndRef.current === el ||
          el.ended ||
          el.currentTime < clip.startSeconds - 0.25 ||
          el.currentTime >= effectiveEnd - 0.05)
      ) {
        endedAtClipMediaEndRef.current = null;
        const start = clampSeekSeconds(clip.startSeconds, hasValidDuration(el) ? el.duration : undefined);
        try {
          el.currentTime = start;
        } catch {
          // Ignore unready media elements.
        }
      }
      syncDuration(el);
      onPlayingChangeRef.current(true);
      if (Number.isFinite(el.currentTime) && el.currentTime >= 0) {
        throttler.flush(el.currentTime);
      }
    };

    const handlePauseOrEnded = (el: HTMLMediaElement) => {
      const anyPlaying = elements.some(isActivelyPlaying);
      onPlayingChangeRef.current(anyPlaying);
      const driver = pickDriver(el);
      if (driver && Number.isFinite(driver.currentTime) && driver.currentTime >= 0) {
        throttler.flush(driver.currentTime);
      }
    };

    const handleTimeUpdate = (el: HTMLMediaElement) => {
      if (pickDriver(el) !== el) return;
      syncDuration(el);
      if (Number.isFinite(el.currentTime) && el.currentTime >= 0) {
        // Enforce bounded clip stop/loop on raw timeupdate BEFORE TimeUpdateThrottler for instant boundary latency (#12057).
        const clip = activeClipRef.current;
        if (clip && isActivelyPlaying(el)) {
          const decision = evaluateClipPlaybackBound(el.currentTime, clip);
          if (decision.action === 'stop') {
            el.pause();
            try {
              el.currentTime = decision.targetSeconds;
            } catch {
              // Ignore unready media elements.
            }
            onPlayingChangeRef.current(elements.some(isActivelyPlaying));
            throttler.flush(decision.targetSeconds);
            return;
          }
          if (decision.action === 'loop') {
            try {
              el.currentTime = decision.targetSeconds;
            } catch {
              // Ignore unready media elements.
            }
            throttler.flush(decision.targetSeconds);
            return;
          }
        }
        throttler.push(el.currentTime);
      }
    };

    const handleEnded = (el: HTMLMediaElement) => {
      const clip = activeClipRef.current;
      const canLoop = Boolean(clip && clip.loop === true && (!hasValidDuration(el) || clip.startSeconds < el.duration - 0.1));
      if (clip && canLoop && pickDriver(el) === el) {
        endedAtClipMediaEndRef.current = null;
        try {
          el.currentTime = clip.startSeconds;
        } catch {
          // Ignore unready media elements.
        }
        throttler.flush(clip.startSeconds);
        void Promise.resolve(el.play?.()).catch(() => undefined);
        return;
      }
      if (clip && pickDriver(el) === el) {
        endedAtClipMediaEndRef.current = el;
      }
      handlePauseOrEnded(el);
    };

    const handleSeeking = (el: HTMLMediaElement) => {
      const clip = activeClipRef.current;
      if (!clip || !Number.isFinite(el.currentTime) || el.currentTime < 0) return;
      // Per HTML media spec, calling native play() on an ended element sets paused=false and implicitly seeks to 0.
      // Treat that implicit seek-to-0 as a clip replay back to clip.startSeconds rather than exiting Clip Mode.
      if (endedAtClipMediaEndRef.current === el && !el.paused && el.currentTime < 0.25) {
        endedAtClipMediaEndRef.current = null;
        const start = clampSeekSeconds(clip.startSeconds, hasValidDuration(el) ? el.duration : undefined);
        try {
          el.currentTime = start;
        } catch {
          // Ignore unready media elements.
        }
        throttler.flush(start);
        return;
      }
      if (endedAtClipMediaEndRef.current === el) {
        endedAtClipMediaEndRef.current = null;
      }
      const effectiveStart = hasValidDuration(el) ? Math.min(clip.startSeconds, el.duration) : clip.startSeconds;
      const effectiveEnd = hasValidDuration(el) ? Math.min(clip.endSeconds, el.duration) : clip.endSeconds;
      if (el.currentTime < effectiveStart - 0.25 || el.currentTime > effectiveEnd + 0.25) {
        activeClipRef.current = null;
        onClearClipRef.current?.();
      }
    };

    const handleSeeked = (el: HTMLMediaElement) => {
      if (pickDriver(el) !== el) return;
      syncDuration(el);
      if (Number.isFinite(el.currentTime) && el.currentTime >= 0) {
        throttler.flush(el.currentTime);
      }
    };

    const handleMetadata = (el: HTMLMediaElement) => {
      const currentDriver = pickDriver();
      if (hasValidDuration(el)) {
        if (pickDriver(el) !== el) return;
        syncDuration(el);
        if (Number.isFinite(el.currentTime) && el.currentTime > 0) {
          throttler.flush(el.currentTime);
        }
        return;
      }
      if (currentDriver === el || !hasValidDuration(currentDriver)) {
        setDurationSeconds(0);
      }
    };

    const handleEmptied = (el: HTMLMediaElement) => {
      const currentDriver = pickDriver();
      const wasActive = activeElementRef.current === el;
      const otherPlaying = elements.find((candidate) => candidate !== el && isActivelyPlaying(candidate));
      if (otherPlaying) {
        syncDuration(otherPlaying);
        return;
      }
      if (wasActive || currentDriver === el) {
        throttler.cancel();
        if (wasActive) {
          onPlayingChangeRef.current(false);
        }
        setDurationSeconds(0);
      } else if (!hasValidDuration(currentDriver)) {
        setDurationSeconds(0);
      }
    };

    const cleanups = elements.map((el) => {
      const onPlay = () => handlePlay(el);
      const onPause = () => handlePauseOrEnded(el);
      const onEnded = () => handleEnded(el);
      const onTimeUpdate = () => handleTimeUpdate(el);
      const onSeeking = () => handleSeeking(el);
      const onSeeked = () => handleSeeked(el);
      const onLoadedMetadata = () => handleMetadata(el);
      const onDurationChange = () => handleMetadata(el);
      const onEmptied = () => handleEmptied(el);

      el.addEventListener('play', onPlay);
      el.addEventListener('pause', onPause);
      el.addEventListener('ended', onEnded);
      el.addEventListener('timeupdate', onTimeUpdate);
      el.addEventListener('seeking', onSeeking);
      el.addEventListener('seeked', onSeeked);
      el.addEventListener('loadedmetadata', onLoadedMetadata);
      el.addEventListener('durationchange', onDurationChange);
      el.addEventListener('emptied', onEmptied);

      return () => {
        el.removeEventListener('play', onPlay);
        el.removeEventListener('pause', onPause);
        el.removeEventListener('ended', onEnded);
        el.removeEventListener('timeupdate', onTimeUpdate);
        el.removeEventListener('seeking', onSeeking);
        el.removeEventListener('seeked', onSeeked);
        el.removeEventListener('loadedmetadata', onLoadedMetadata);
        el.removeEventListener('durationchange', onDurationChange);
        el.removeEventListener('emptied', onEmptied);
      };
    });

    const initialDriver = pickDriver();
    syncDuration(initialDriver);
    if (initialDriver && Number.isFinite(initialDriver.currentTime) && initialDriver.currentTime > 0) {
      throttler.flush(initialDriver.currentTime);
    }

    return () => {
      throttler.cancel();
      if (throttlerRef.current === throttler) {
        throttlerRef.current = null;
      }
      for (const cleanup of cleanups) cleanup();
    };
  }, [audioRef, videoRef, hasAudioSource, hasVideoSource]);

  if (!hasAudioSource && !hasVideoSource) {
    if (!isMediaLoading) return null;
    return (
      <section
        ref={setSectionNode}
        aria-label={t('regionLabel')}
        aria-busy="true"
        className={cn(
          'meetings-shimmer sticky top-14 z-20 rounded-xl border border-border bg-card p-3 shadow-sm md:top-3',
          stickyClassName,
        )}
        data-testid="meeting-mini-player-loading"
      >
        <div className="space-y-2.5">
          <div className="flex items-center gap-2">
            <Skeleton className="h-8 w-9" />
            <Skeleton className="h-8 w-14" />
            <Skeleton className="h-8 w-14" />
            <Skeleton className="ml-auto h-4 w-20" />
          </div>
          <Skeleton className="h-2.5 w-full rounded-full" />
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-7 w-44" />
            <Skeleton className="h-7 w-28" />
          </div>
        </div>
      </section>
    );
  }

  const progress = sliderProgressPercent(displayCurrent, durationSeconds);
  const formattedCurrent = formatMiniPlayerTime(displayCurrent, '0:00');
  const formattedDuration = hasDuration ? formatMiniPlayerTime(durationSeconds, t('durationUnknown')) : t('durationUnknown');
  const sliderStyle = { '--slider-progress': `${progress}%` } as CSSProperties;
  const clipRangeText = activeClip
    ? `${formatMiniPlayerTime(activeClip.startSeconds, '0:00')} - ${formatMiniPlayerTime(activeClip.endSeconds, '0:00')}`
    : '';
  const clipProgress = activeClip ? computeClipProgressPercent(displayCurrent, activeClip) : 0;
  const sanitizedClipLabel = activeClip?.label ? sanitizeClipText(activeClip.label) : '';
  const sanitizedCaptionSpeaker = activeClipCaption?.speakerLabel ? sanitizeClipText(activeClipCaption.speakerLabel) : '';
  const sanitizedCaptionText = activeClipCaption?.text ? sanitizeClipText(activeClipCaption.text) : '';
  const clipWindowStartPercent = activeClip && hasDuration ? sliderProgressPercent(activeClip.startSeconds, durationSeconds) : 0;
  const clipWindowEndPercent = activeClip && hasDuration ? sliderProgressPercent(activeClip.endSeconds, durationSeconds) : 0;

  return (
    <section
      ref={setSectionNode}
      tabIndex={-1}
      aria-label={t('regionLabel')}
      className={cn(
        'meetings-mini-player-surface sticky top-14 z-20 rounded-xl border border-border bg-card p-3 shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 md:top-3',
        stickyClassName,
      )}
      data-playing={isPlaying ? 'true' : undefined}
      data-clip-active={activeClip ? 'true' : undefined}
      data-testid="meeting-mini-player"
    >
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="default"
            className="min-w-9 max-md:min-h-11 max-md:min-w-11"
            aria-label={isPlaying ? t('pause') : t('play')}
            aria-pressed={isPlaying}
            onClick={togglePlayback}
            data-testid="mini-player-play-toggle"
          >
            {isPlaying ? <PauseIcon className="size-4" /> : <PlayIcon className="size-4" />}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            aria-label={t('rewind10Label')}
            onClick={() => stepBy(-SEEK_STEP_SECONDS)}
            data-testid="mini-player-rewind"
          >
            <Rewind10Icon className="size-3.5" />
            <span>{t('rewind10')}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            aria-label={t('forward10Label')}
            onClick={() => stepBy(SEEK_STEP_SECONDS)}
            data-testid="mini-player-forward"
          >
            <Forward10Icon className="size-3.5" />
            <span>{t('forward10')}</span>
          </Button>
          {playableChapters.length > 0 && (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-w-8 px-2 max-md:min-h-11 max-md:min-w-11"
                disabled={prevChapter === null}
                aria-disabled={prevChapter === null ? 'true' : undefined}
                aria-label={
                  prevChapter ? t('prevChapterWithTitle', { title: prevChapter.title }) : t('prevChapterDisabled')
                }
                onClick={() => stepChapter('prev', true)}
                data-testid="mini-player-prev-chapter"
              >
                <PrevChapterIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-w-8 px-2 max-md:min-h-11 max-md:min-w-11"
                disabled={nextChapter === null}
                aria-disabled={nextChapter === null ? 'true' : undefined}
                aria-label={
                  nextChapter ? t('nextChapterWithTitle', { title: nextChapter.title }) : t('nextChapterDisabled')
                }
                onClick={() => stepChapter('next', true)}
                data-testid="mini-player-next-chapter"
              >
                <NextChapterIcon className="size-3.5" />
              </Button>
            </>
          )}
          <span
            className="ml-auto font-mono text-xs text-muted-foreground tabular-nums"
            data-testid="mini-player-time"
          >
            {formattedCurrent} / {formattedDuration}
          </span>
        </div>

        {activeChapter && (
          <div
            className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
            data-testid="mini-player-active-chapter"
          >
            <span className="shrink-0 font-medium text-foreground/80">{t('nowPlayingLabel')}</span>
            <span
              className="min-w-0 truncate text-foreground"
              data-testid="mini-player-active-chapter-title"
            >
              {activeChapter.title}
            </span>
          </div>
        )}

        {activeClip && (
          <div
            className="meetings-mini-player-clip-bar"
            data-testid="mini-player-clip-bar"
            data-clip-primed={activeClip.primedFromDeepLink ? 'true' : undefined}
            data-clip-loop={activeClip.loop ? 'true' : undefined}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center rounded-full bg-primary/15 px-2 py-0.5 text-xs font-semibold text-primary">
                {t('clipBadge')}
              </span>
              <span
                className="font-mono text-xs font-medium text-foreground tabular-nums"
                data-testid="mini-player-clip-range"
              >
                {activeClip.primedFromDeepLink && !isPlaying
                  ? t('clipReadyBanner', { range: clipRangeText })
                  : clipRangeText}
              </span>
              {sanitizedClipLabel !== '' && (
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" data-testid="mini-player-clip-label">
                  {sanitizedClipLabel}
                </span>
              )}
              <div className="ml-auto flex flex-wrap items-center gap-1.5">
                {(!isPlaying || activeClip.primedFromDeepLink) && (
                  <Button
                    type="button"
                    size="sm"
                    variant={activeClip.primedFromDeepLink ? 'default' : 'outline'}
                    className="h-7 px-2 text-xs max-md:min-h-11"
                    onClick={handleClipPlayClick}
                    data-testid="mini-player-clip-play"
                  >
                    <PlayIcon className="size-3.5" />
                    <span>{activeClip.primedFromDeepLink ? t('clipPlay') : t('clipReplay')}</span>
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant={activeClip.loop ? 'secondary' : 'outline'}
                  aria-pressed={Boolean(activeClip.loop)}
                  className="h-7 px-2 text-xs max-md:min-h-11"
                  onClick={() => onToggleClipLoop?.()}
                  data-testid="mini-player-clip-loop"
                >
                  {t('clipLoop')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-xs max-md:min-h-11"
                  onClick={() => {
                    sectionRef.current?.focus({ preventScroll: true });
                    onClearClip?.();
                  }}
                  data-testid="mini-player-clip-exit"
                >
                  {t('clipExit')}
                </Button>
              </div>
            </div>
            <div
              className="meetings-mini-player-clip-progress"
              role="progressbar"
              aria-label={t('clipProgressLabel')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(clipProgress)}
              data-testid="mini-player-clip-progress"
            >
              <div
                className="meetings-mini-player-clip-progress-fill"
                style={{ inlineSize: `${clipProgress}%` }}
              />
            </div>
            {sanitizedCaptionText !== '' && (
              <p
                className="line-clamp-2 text-xs text-muted-foreground"
                data-testid="mini-player-clip-caption"
              >
                {sanitizedCaptionSpeaker !== '' && (
                  <span className="font-medium text-foreground">{sanitizedCaptionSpeaker}: </span>
                )}
                {sanitizedCaptionText}
              </p>
            )}
          </div>
        )}

        <div className="meetings-mini-player-scrub">
          <div className="meetings-mini-player-track">
            {activeClip && hasDuration && (
              <div className="meetings-mini-player-clip-track" aria-hidden="true">
                <div
                  className="meetings-mini-player-clip-window"
                  style={
                    {
                      '--clip-start-percent': `${clipWindowStartPercent}%`,
                      '--clip-width-percent': `${Math.max(0.5, clipWindowEndPercent - clipWindowStartPercent)}%`,
                    } as CSSProperties
                  }
                  data-testid="mini-player-clip-window"
                />
              </div>
            )}
            <input
              type="range"
              min={0}
              max={hasDuration ? durationSeconds : 0}
              step={0.1}
              value={displayCurrent}
              disabled={!hasDuration}
              aria-label={t('seekLabel')}
              aria-valuetext={t('seekValueText', { current: formattedCurrent, duration: formattedDuration })}
              style={sliderStyle}
              className="meetings-mini-player-slider"
              onChange={(e) => {
                applySeek(Number(e.target.value));
              }}
              data-testid="mini-player-seek"
            />
          </div>
          {chapterMarkers.length > 0 && (
            <div
              className="meetings-mini-player-markers"
              role="group"
              aria-label={t('chapterMarkersLabel')}
              data-testid="mini-player-chapter-markers"
            >
              {chapterMarkers.map((marker) => {
                const isMarkerActive = activeChapter?.id === marker.id;
                const markerTime = formatMiniPlayerTime(marker.startSeconds, '0:00');
                const markerLabel = t('chapterMarkerLabel', { title: marker.title, time: markerTime });
                return (
                  <button
                    key={marker.id}
                    type="button"
                    className="meetings-mini-player-chapter-marker"
                    style={{ '--marker-percent': `${marker.percent}%` } as CSSProperties}
                    aria-label={markerLabel}
                    aria-current={isMarkerActive ? 'step' : undefined}
                    data-testid="mini-player-chapter-marker"
                    data-chapter-id={marker.id}
                    data-active={isMarkerActive ? 'true' : undefined}
                    onClick={() => applySeek(marker.startSeconds)}
                  >
                    <span className="meetings-mini-player-chapter-tick" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <PlaybackSpeed rate={rate} onChange={onRateChange} />
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              ref={shortcutsToggleRef}
              type="button"
              size="sm"
              variant={shortcutsOpen ? 'secondary' : 'ghost'}
              aria-expanded={shortcutsOpen}
              aria-controls={shortcutsPanelId}
              aria-label={t('shortcutsToggleLabel')}
              className="hidden h-7 px-2 text-xs text-muted-foreground md:inline-flex"
              onClick={() => setShortcutsOpen((open) => !open)}
              data-testid="mini-player-shortcuts-toggle"
            >
              <KeyboardIcon className="size-3.5" />
              <span>{t('shortcutsButton')}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant={autoFollow ? 'secondary' : 'outline'}
              aria-pressed={autoFollow}
              aria-label={autoFollow ? t('followTranscriptOn') : t('followTranscriptOff')}
              className="max-md:min-h-11"
              onClick={() => onAutoFollowChange(!autoFollow)}
              data-testid="mini-player-follow-toggle"
            >
              <FollowTranscriptIcon className="size-3.5" />
              <span>{t('followTranscript')}</span>
            </Button>
          </div>
        </div>

        {shortcutsOpen && (
          <div
            id={shortcutsPanelId}
            className="hidden rounded-lg border border-border/80 bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground md:block"
            data-testid="mini-player-shortcuts-legend"
          >
            <p className="mb-1.5 font-medium text-foreground">{t('shortcutsTitle')}</p>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
              <div className="flex items-center justify-between gap-2">
                <dt>{t('shortcutPlayPause')}</dt>
                <dd>
                  <kbd className="meetings-mini-player-kbd">Space</kbd>
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt>{t('shortcutSeek')}</dt>
                <dd className="flex items-center gap-1">
                  <kbd className="meetings-mini-player-kbd">J</kbd>
                  <span>/</span>
                  <kbd className="meetings-mini-player-kbd">L</kbd>
                  <span aria-hidden="true">·</span>
                  <kbd className="meetings-mini-player-kbd">&larr;</kbd>
                  <kbd className="meetings-mini-player-kbd">&rarr;</kbd>
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt>{t('shortcutSpeed')}</dt>
                <dd className="flex items-center gap-1">
                  <kbd className="meetings-mini-player-kbd">[</kbd>
                  <span>/</span>
                  <kbd className="meetings-mini-player-kbd">]</kbd>
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt>{t('shortcutFollow')}</dt>
                <dd>
                  <kbd className="meetings-mini-player-kbd">F</kbd>
                </dd>
              </div>
              {playableChapters.length > 0 && (
                <div className="col-span-2 flex items-center justify-between gap-2">
                  <dt>{t('shortcutChapters')}</dt>
                  <dd className="flex items-center gap-1">
                    <kbd className="meetings-mini-player-kbd">P</kbd>
                    <span>/</span>
                    <kbd className="meetings-mini-player-kbd">N</kbd>
                  </dd>
                </div>
              )}
            </dl>
          </div>
        )}
      </div>
    </section>
  );
}
