// SPDX-License-Identifier: AGPL-3.0-only
// Recording indicator pill DOM controller (ludy-desktop://ui/pill.html). Always visible and unclosable while recording.

export interface PillAudioHealth {
  app: 'active' | 'silent' | 'off';
  mic: 'active' | 'silent' | 'missing' | 'off';
}

export type PillMarkerTagId = 'decision' | 'pricing' | 'action' | 'risk' | 'question' | 'note' | 'bookmark';

export interface PillRecentMarkerView {
  id: string;
  elapsedSeconds: number;
  tagId: PillMarkerTagId;
  label: string;
  preview: string;
  status: 'saved' | 'queued';
}

export interface PillViewPayload {
  meetingId: string;
  title: string;
  elapsedMs: number;
  paused?: boolean;
  warning: string | null;
  eventTitle?: string | null;
  eventDetached?: boolean;
  macAudioSettingsAvailable?: boolean;
  audioHealth?: PillAudioHealth;
  notesCount?: number;
  notesExpanded?: boolean;
  noteStatus?: string | null;
  noteStatusError?: boolean;
  recentMarkers?: readonly PillRecentMarkerView[];
  pendingNotesCount?: number;
}

export interface PillNoteResponse {
  ok: boolean;
  elapsedSeconds?: number;
  notesCount?: number;
  statusText?: string;
  code?: string;
  queued?: boolean;
  recentMarkers?: readonly PillRecentMarkerView[];
  pendingNotesCount?: number;
}

export type PillQuickTagId = 'decision' | 'pricing' | 'action' | 'risk' | 'question';

export interface PillQuickTag {
  readonly id: PillQuickTagId;
  readonly elementId: string;
  readonly label: string;
  readonly prefix: string;
  readonly shortcut: string;
  readonly digit: string;
  readonly code: string;
}

export const PILL_QUICK_TAGS: readonly PillQuickTag[] = Object.freeze([
  Object.freeze({
    id: 'decision',
    elementId: 'pill-tag-decision',
    label: 'Quyết định',
    prefix: '[Quyết định] ',
    shortcut: 'Alt+1',
    digit: '1',
    code: 'Digit1',
  }),
  Object.freeze({
    id: 'pricing',
    elementId: 'pill-tag-pricing',
    label: 'Giá/Chốt',
    prefix: '[Giá/Chốt] ',
    shortcut: 'Alt+2',
    digit: '2',
    code: 'Digit2',
  }),
  Object.freeze({
    id: 'action',
    elementId: 'pill-tag-action',
    label: 'Việc cần làm',
    prefix: '[Việc cần làm] ',
    shortcut: 'Alt+3',
    digit: '3',
    code: 'Digit3',
  }),
  Object.freeze({
    id: 'risk',
    elementId: 'pill-tag-risk',
    label: 'Rủi ro',
    prefix: '[Rủi ro] ',
    shortcut: 'Alt+4',
    digit: '4',
    code: 'Digit4',
  }),
  Object.freeze({
    id: 'question',
    elementId: 'pill-tag-question',
    label: 'Câu hỏi',
    prefix: '[Câu hỏi] ',
    shortcut: 'Alt+5',
    digit: '5',
    code: 'Digit5',
  }),
]);

export const PILL_STOP_LABEL = 'Dừng ghi';
export const PILL_STOPPING_LABEL = 'Đang dừng...';
export const PILL_PAUSE_LABEL = 'Tạm dừng';
export const PILL_PAUSING_LABEL = 'Đang tạm dừng...';
export const PILL_RESUME_LABEL = 'Tiếp tục';
export const PILL_RESUMING_LABEL = 'Đang tiếp tục...';
export const PILL_PAUSED_BADGE_TEXT = 'Tạm dừng';
export const PILL_DETACH_LABEL = 'Không phải cuộc họp này';
export const PILL_DETACHING_LABEL = 'Đang gỡ...';
export const PILL_DETACHED_TEXT = 'Đã gỡ sự kiện lịch';
export const PILL_DETACH_FAILED_TEXT = 'Chưa gỡ được, thử lại';
export const PILL_NOTE_SAVE_LABEL = 'Lưu';
export const PILL_NOTE_SAVING_LABEL = 'Đang lưu...';
export const PILL_NOTE_FAILED_TEXT = 'Chưa lưu được ghi chú, thử lại sau.';

const MAX_PILL_SECONDS = 359_999;
const MAX_PILL_ELAPSED_MS = MAX_PILL_SECONDS * 1000;
const MAX_PILL_MEETING_ID_CP = 128;
const MAX_PILL_TITLE_CP = 200;
const MAX_PILL_WARNING_CP = 240;
const MAX_PILL_EVENT_TITLE_CP = 200;
const MAX_PILL_NOTE_STATUS_CP = 200;
const MAX_PILL_NOTE_TEXT_CP = 500;
const MAX_PILL_NOTES_COUNT_DISPLAY = 999;
const MAX_PILL_RECENT_MARKERS_DISPLAY = 5;
const MAX_PILL_MARKER_LABEL_CP = 32;
const MAX_PILL_MARKER_PREVIEW_CP = 64;
const PILL_LINE_SEPARATOR_RE = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
const PILL_INVISIBLE_AND_CONTROL_RE =
  /(?:(?!\u200D)[\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}])+/gu;
const PILL_STRAY_ZWJ_RE =
  /(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}]\uFE0F?)\u200D|\u200D(?![\p{Extended_Pictographic}])/gu;
const PILL_COMBINING_OR_JOINER_RE = /\p{Mn}|\p{Mc}|\p{Me}|\p{Emoji_Modifier}|\u200D/u;
const PILL_GRAPHEME_SEGMENTER =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

const activeDisposersByWindow = new WeakMap<object, () => void>();
const activeDisposersByDocument = new WeakMap<object, () => void>();

function stripLoneSurrogates(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += raw[i]! + raw[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    out += raw[i]!;
  }
  return out;
}

function normalizePillDraft(value: unknown): string {
  if (typeof value !== 'string') return '';
  return stripLoneSurrogates(value)
    .replace(PILL_LINE_SEPARATOR_RE, ' ')
    .replace(PILL_INVISIBLE_AND_CONTROL_RE, '')
    .replace(PILL_STRAY_ZWJ_RE, '')
    .normalize('NFC');
}

function clampPillCodePoints(text: string, limit: number, trimTrailingSpace = true): string {
  if (text.length === 0 || limit <= 0) return '';
  // Fast path: UTF-16 length is always >= Unicode code-point count.
  if (text.length <= limit) return text;

  if (PILL_GRAPHEME_SEGMENTER) {
    let out = '';
    let used = 0;
    let truncated = false;
    for (const { segment } of PILL_GRAPHEME_SEGMENTER.segment(text)) {
      const segCp = Array.from(segment).length;
      if (used + segCp > limit) {
        truncated = true;
        break;
      }
      out += segment;
      used += segCp;
    }
    if (!truncated) return text;
    const cleaned = out.replace(/\u200D+$/u, '');
    return trimTrailingSpace ? cleaned.trimEnd() : cleaned;
  }

  const codePoints = Array.from(text);
  if (codePoints.length <= limit) return text;
  let end = limit;
  while (end > 0) {
    const dropped = codePoints[end];
    const prev = codePoints[end - 1];
    if ((dropped && PILL_COMBINING_OR_JOINER_RE.test(dropped)) || (prev && prev === '\u200D')) {
      end -= 1;
      continue;
    }
    break;
  }
  const cleaned = codePoints.slice(0, end).join('').replace(/\u200D+$/u, '');
  return trimTrailingSpace ? cleaned.trimEnd() : cleaned;
}

function sanitizeElapsedMs(elapsedMs: number): number {
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  return Math.min(elapsedMs, MAX_PILL_ELAPSED_MS);
}

function sanitizeElapsedSeconds(elapsedSeconds: number): number {
  if (typeof elapsedSeconds !== 'number' || !Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) return 0;
  return Math.min(Math.floor(elapsedSeconds), MAX_PILL_SECONDS);
}

function formatPillSeconds(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/** Strips lone surrogates, control/bidi/zero-width/format/tag/invisible chars (preserving valid interior emoji ZWJ), converts line separators to spaces, normalizes to NFC, collapses whitespace, and clamps safely by grapheme/code-point budget. */
export function sanitizePillText(value: unknown, maxCodePoints = MAX_PILL_NOTE_TEXT_CP): string {
  if (typeof maxCodePoints !== 'number' || !Number.isFinite(maxCodePoints)) return '';
  const limit = Math.floor(maxCodePoints);
  if (limit <= 0) return '';
  const clean = normalizePillDraft(value).replace(/\s+/gu, ' ').trim();
  if (clean.length === 0) return '';
  return clampPillCodePoints(clean, limit, true);
}

export function formatPillClock(elapsedMs: number): string {
  return formatPillSeconds(Math.floor(sanitizeElapsedMs(elapsedMs) / 1000));
}

/** Formats a captured note anchor in seconds into a compact [mm:ss] (or [h:mm:ss]) badge string. */
export function formatPillFrozenTimestamp(elapsedSeconds: number): string {
  return `[${formatPillSeconds(sanitizeElapsedSeconds(elapsedSeconds))}]`;
}

/** Formats the accessible label for the quick-note toggle button, reflecting expanded state and capped saved note count. */
export function formatPillNoteToggleAriaLabel(expanded: boolean, count: number): string {
  const safeCount = typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  const action = expanded ? 'Đóng khung ghi chú nhanh' : 'Mở khung ghi chú nhanh';
  if (safeCount <= 0) return action;
  const countLabel =
    safeCount > MAX_PILL_NOTES_COUNT_DISPLAY ? `hơn ${MAX_PILL_NOTES_COUNT_DISPLAY}` : String(safeCount);
  return `${action} (${countLabel} ghi chú)`;
}

const LEADING_QUICK_TAG_RE = /^\s*\[(Quyết định|Giá\/Chốt|Việc cần làm|Rủi ro|Câu hỏi)\](?:\s+|$)/;

/** Matches IME-safe Alt+1..5 marker shortcuts (supporting macOS Option+Digit via event.code and rejecting Numpad keys). */
export function matchPillMarkerShortcut(ev: {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  key?: string;
  code?: string;
}): PillQuickTag | null {
  if (!ev || typeof ev !== 'object') return null;
  if (!ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.repeat) return null;
  if (ev.isComposing || ev.keyCode === 229 || ev.key === 'Process') return null;
  const code = typeof ev.code === 'string' ? ev.code : '';
  if (code.startsWith('Numpad')) return null;
  if (code) {
    const byCode = PILL_QUICK_TAGS.find((tag) => tag.code === code);
    if (byCode) return byCode;
  }
  const key = typeof ev.key === 'string' ? ev.key : '';
  if (key) {
    const byDigit = PILL_QUICK_TAGS.find((tag) => tag.digit === key);
    if (byDigit) return byDigit;
  }
  return null;
}

/** Builds the canonical 1-click marker payload: "[Tag]" when empty/tag-only, or "[Tag] <note>" when body text is present. */
export function buildPillMarkerPayload(currentValue: string, tag: PillQuickTag): string {
  if (hasPillNoteBody(currentValue)) {
    return sanitizePillText(applyPillQuickTagPrefix(currentValue, tag.prefix), MAX_PILL_NOTE_TEXT_CP);
  }
  return `[${tag.label}]`;
}

/** Returns true when the note draft has non-empty content beyond any leading quick-tag prefix. */
export function hasPillNoteBody(value: unknown): boolean {
  const text = sanitizePillText(value, MAX_PILL_NOTE_TEXT_CP);
  if (!text) return false;
  return text.replace(LEADING_QUICK_TAG_RE, '').trim().length > 0;
}

/** Detects which quick-tag prefix currently leads a note draft, if any. */
export function detectPillQuickTagId(value: string): PillQuickTagId | null {
  const normalized = normalizePillDraft(value);
  if (!normalized) return null;
  const match = LEADING_QUICK_TAG_RE.exec(normalized);
  if (!match) return null;
  const label = match[1];
  const found = PILL_QUICK_TAGS.find((tag) => tag.label === label);
  return found ? found.id : null;
}

/** Prepends a quick-tag prefix cleanly, replacing any existing leading quick-tag prefix instead of stacking duplicates. */
export function applyPillQuickTagPrefix(currentValue: string, tagPrefix: string): string {
  const safePrefix = normalizePillDraft(tagPrefix);
  const normalized = normalizePillDraft(currentValue);
  const stripped = normalized.replace(LEADING_QUICK_TAG_RE, '').replace(/^\s+/, '');
  return clampPillCodePoints(`${safePrefix}${stripped}`, MAX_PILL_NOTE_TEXT_CP, false);
}

/** Maps quantized App + Mic audio health and pause state to compact Vietnamese pill badges and accessible labels (#9839). */
export function formatPillAudioHealth(
  health: PillAudioHealth | null | undefined,
  paused = false,
): {
  visible: boolean;
  app: { visible: boolean; state: 'active' | 'silent' | 'paused' | 'off'; text: string; ariaLabel: string };
  mic: { visible: boolean; state: 'active' | 'silent' | 'missing' | 'paused' | 'off'; text: string; ariaLabel: string };
  containerAriaLabel: string;
} {
  if (typeof health !== 'object' || health === null || Array.isArray(health)) {
    return {
      visible: false,
      app: { visible: false, state: 'off', text: '', ariaLabel: '' },
      mic: { visible: false, state: 'off', text: '', ariaLabel: '' },
      containerAriaLabel: 'Trạng thái âm thanh trực tiếp',
    };
  }

  const isPausedState = paused === true;
  const appState = health.app === 'active' || health.app === 'silent' ? health.app : 'off';
  let app: { visible: boolean; state: 'active' | 'silent' | 'paused' | 'off'; text: string; ariaLabel: string };
  if (appState === 'off') {
    app = { visible: false, state: 'off', text: '', ariaLabel: '' };
  } else if (isPausedState) {
    app = { visible: true, state: 'paused', text: 'Ứng dụng: Tạm dừng', ariaLabel: 'Âm thanh ứng dụng: Đang tạm dừng' };
  } else if (appState === 'silent') {
    app = { visible: true, state: 'silent', text: 'Ứng dụng: Im lặng', ariaLabel: 'Âm thanh ứng dụng: Im lặng' };
  } else {
    app = { visible: true, state: 'active', text: 'Ứng dụng: Đang thu', ariaLabel: 'Âm thanh ứng dụng: Đang thu' };
  }

  const micState =
    health.mic === 'active' || health.mic === 'silent' || health.mic === 'missing' ? health.mic : 'off';
  let mic: { visible: boolean; state: 'active' | 'silent' | 'missing' | 'paused' | 'off'; text: string; ariaLabel: string };
  if (micState === 'off') {
    mic = { visible: false, state: 'off', text: '', ariaLabel: '' };
  } else if (micState === 'missing') {
    mic = {
      visible: true,
      state: 'missing',
      text: 'Micro: Chưa cấp quyền',
      ariaLabel: 'Micro: Chưa cấp quyền hoặc không khả dụng',
    };
  } else if (isPausedState) {
    mic = { visible: true, state: 'paused', text: 'Micro: Tạm dừng', ariaLabel: 'Micro: Đang tạm dừng' };
  } else if (micState === 'silent') {
    mic = { visible: true, state: 'silent', text: 'Micro: Im lặng', ariaLabel: 'Micro: Im lặng' };
  } else {
    mic = { visible: true, state: 'active', text: 'Micro: Đang thu', ariaLabel: 'Micro: Đang thu' };
  }

  const summaryParts = [...(app.visible ? [app.text] : []), ...(mic.visible ? [mic.text] : [])];
  const visible = app.visible || mic.visible;
  return {
    visible,
    app,
    mic,
    containerAriaLabel: visible ? `Trạng thái âm thanh: ${summaryParts.join(', ')}` : 'Trạng thái âm thanh trực tiếp',
  };
}

function isImeComposing(ev: KeyboardEvent): boolean {
  return Boolean(ev.isComposing) || ev.keyCode === 229;
}

function invokeBridge<T>(call: () => Promise<T>): Promise<Awaited<T>> {
  try {
    return Promise.resolve(call());
  } catch (err) {
    return Promise.reject(err);
  }
}

export function bootPillUi(): () => void {
  const noop = () => undefined;
  if (typeof window === 'undefined' || typeof document === 'undefined') return noop;
  const win = window;
  const doc = document;
  if (!win || typeof win !== 'object' || !doc || typeof doc !== 'object' || typeof doc.getElementById !== 'function') {
    return noop;
  }

  const bridge = (win as unknown as {
    ludyDesktopBridge?: {
      pillInit(): Promise<PillViewPayload | null>;
      pillPause?: () => Promise<{ ok: boolean }>;
      pillResume?: () => Promise<{ ok: boolean }>;
      pillStop(): Promise<void | { ok?: boolean } | boolean>;
      pillDetachEvent(): Promise<{ ok: boolean }>;
      pillBookmark?: () => Promise<PillNoteResponse>;
      pillQuickNote?: (text: string, elapsedSeconds?: number) => Promise<PillNoteResponse>;
      pillSetExpanded?: (expanded: boolean) => Promise<{ ok: boolean; expanded: boolean }>;
      openMacAudioSettings?: () => Promise<void>;
      onPillUpdate(cb: (state: PillViewPayload) => void): (() => void) | void;
      onPillFocusNote?: (cb: () => void) => (() => void) | void;
    };
  }).ludyDesktopBridge;
  if (!bridge || typeof bridge !== 'object') return noop;

  const shellEl = doc.getElementById('pill-shell');
  const pausedBadgeEl = doc.getElementById('pill-paused-badge');
  const pauseBtn = doc.getElementById('pill-pause') as HTMLButtonElement | null;
  const titleEl = doc.getElementById('pill-title');
  const clockEl = doc.getElementById('pill-clock');
  const warningEl = doc.getElementById('pill-warning');
  const macSettingsBtn = doc.getElementById('pill-mac-settings') as HTMLButtonElement | null;
  const stopBtn = doc.getElementById('pill-stop') as HTMLButtonElement | null;
  const eventRow = doc.getElementById('pill-event');
  const eventTitleEl = doc.getElementById('pill-event-title');
  const detachBtn = doc.getElementById('pill-detach') as HTMLButtonElement | null;
  const detachStatus = doc.getElementById('pill-detach-status');
  if (!titleEl || !clockEl || !warningEl || !stopBtn || !eventRow || !eventTitleEl || !detachBtn || !detachStatus) {
    return noop;
  }

  const bookmarkBtn = doc.getElementById('pill-bookmark') as HTMLButtonElement | null;
  const noteToggleBtn = doc.getElementById('pill-note-toggle') as HTMLButtonElement | null;
  const notesCountEl = doc.getElementById('pill-notes-count');
  const noteBarEl = doc.getElementById('pill-note-bar');
  const noteTimestampEl = doc.getElementById('pill-note-timestamp');
  const noteInputEl = doc.getElementById('pill-note-input') as HTMLInputElement | null;
  const noteSaveBtn = doc.getElementById('pill-note-save') as HTMLButtonElement | null;
  const noteStatusEl = doc.getElementById('pill-note-status');
  const syncBadgeEl = doc.getElementById('pill-sync-badge');
  const recentMarkersEl = doc.getElementById('pill-recent-markers');
  const recentMarkersListEl = doc.getElementById('pill-recent-markers-list');
  const audioHealthEl = doc.getElementById('pill-audio-health');
  const healthAppEl = doc.getElementById('pill-health-app');
  const healthMicEl = doc.getElementById('pill-health-mic');
  const tagButtons = PILL_QUICK_TAGS.map((tag) => ({
    tag,
    el: doc.getElementById(tag.elementId) as HTMLButtonElement | null,
  }));

  const winObj = win as unknown as object;
  const docObj = doc as unknown as object;
  const prevWinDispose = activeDisposersByWindow.get(winObj);
  if (prevWinDispose) {
    try {
      prevWinDispose();
    } catch {
      // Ignore teardown errors from any prior controller instance.
    }
  }
  const prevDocDispose = activeDisposersByDocument.get(docObj);
  if (prevDocDispose && prevDocDispose !== prevWinDispose) {
    try {
      prevDocDispose();
    } catch {
      // Ignore teardown errors from any prior controller instance.
    }
  }

  let disposed = false;
  const unsubscribers: Array<() => void> = [];
  let currentMeetingId: string | null = null;
  let meetingGen = 0;
  let hasReceivedUpdate = false;
  let stopping = false;
  let isPaused = false;
  let togglingPause = false;
  let detaching = false;
  let openingMacSettings = false;
  let bookmarking = false;
  let savingNote = false;
  let composing = false;
  let notesExpanded = false;
  let currentNotesCount = 0;
  let lastNoteToggleAriaLabel: string | null = null;
  let lastConfirmedExpanded = false;
  let lastConfirmedExpandSeq = 0;
  let pendingExpandTarget: boolean | null = null;
  let expandSeq = 0;
  let lastElapsedMs = 0;
  let capturedNoteSeconds: number | null = null;
  let localNoteStatus: { text: string; isError: boolean } | null = null;
  let serverNoteStatusGen = 0;
  let lastServerNoteStatus: { text: string; isError: boolean } | null = null;
  let lastAudioHealth: PillAudioHealth | null = null;
  let lastAudioHealthKey: string | null = null;
  let currentRecentMarkers: PillRecentMarkerView[] = [];
  let currentPendingNotesCount = 0;
  let lastRecentMarkersKey = '';
  let lastSyncBadgeKey = '';

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    composing = false;
    currentRecentMarkers = [];
    currentPendingNotesCount = 0;
    if (activeDisposersByWindow.get(winObj) === dispose) {
      activeDisposersByWindow.delete(winObj);
    }
    if (activeDisposersByDocument.get(docObj) === dispose) {
      activeDisposersByDocument.delete(docObj);
    }
    win.removeEventListener?.('pagehide', dispose);
    win.removeEventListener?.('beforeunload', dispose);
    const pending = unsubscribers.splice(0);
    for (const unsub of pending) {
      try {
        unsub();
      } catch {
        // Best-effort teardown so remaining unsubscribers still run.
      }
    }
  };

  activeDisposersByWindow.set(winObj, dispose);
  activeDisposersByDocument.set(docObj, dispose);
  win.addEventListener?.('pagehide', dispose);
  win.addEventListener?.('beforeunload', dispose);

  const onWindowBlur = () => {
    composing = false;
  };
  if (typeof win.addEventListener === 'function') {
    win.addEventListener('blur', onWindowBlur);
    unsubscribers.push(() => {
      win.removeEventListener?.('blur', onWindowBlur);
    });
  }
  const onVisibilityChange = () => {
    if (doc.hidden) composing = false;
  };
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange);
    unsubscribers.push(() => {
      doc.removeEventListener?.('visibilitychange', onVisibilityChange);
    });
  }

  const currentElapsedSeconds = (): number => Math.floor(sanitizeElapsedMs(lastElapsedMs) / 1000);

  const bindDomListener = <K extends keyof HTMLElementEventMap>(
    target: HTMLElement | null | undefined,
    type: K,
    listener: (ev: HTMLElementEventMap[K]) => void,
  ) => {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, listener);
    unsubscribers.push(() => {
      target.removeEventListener?.(type, listener);
    });
  };

  const syncControls = () => {
    stopBtn.disabled = stopping;
    stopBtn.textContent = stopping ? PILL_STOPPING_LABEL : PILL_STOP_LABEL;
    if (noteInputEl) noteInputEl.disabled = savingNote || stopping;
    if (noteSaveBtn) {
      noteSaveBtn.disabled = savingNote || stopping;
      noteSaveBtn.textContent = savingNote ? PILL_NOTE_SAVING_LABEL : PILL_NOTE_SAVE_LABEL;
    }
    if (bookmarkBtn) bookmarkBtn.disabled = bookmarking || stopping;
    if (noteToggleBtn) noteToggleBtn.disabled = stopping;
    detachBtn.disabled = detaching || stopping;
    detachBtn.textContent = detaching ? PILL_DETACHING_LABEL : PILL_DETACH_LABEL;
    if (macSettingsBtn) macSettingsBtn.disabled = openingMacSettings || stopping;
  };

  const syncNoteComposerUi = () => {
    const anchorSeconds = capturedNoteSeconds ?? currentElapsedSeconds();
    const formattedAnchor = formatPillFrozenTimestamp(anchorSeconds);
    const isFrozen = capturedNoteSeconds !== null;
    if (noteTimestampEl) {
      noteTimestampEl.textContent = formattedAnchor;
      if ('dataset' in noteTimestampEl && noteTimestampEl.dataset) {
        noteTimestampEl.dataset.frozen = isFrozen ? 'true' : 'false';
      }
      noteTimestampEl.setAttribute?.('data-frozen', isFrozen ? 'true' : 'false');
      noteTimestampEl.setAttribute?.('title', `Mốc thời gian ghi chú: ${formattedAnchor}`);
    }
    const activeTagId = noteInputEl ? detectPillQuickTagId(noteInputEl.value) : null;
    for (const { tag, el } of tagButtons) {
      if (!el) continue;
      el.disabled = savingNote || stopping;
      el.setAttribute?.('aria-pressed', activeTagId === tag.id ? 'true' : 'false');
    }
  };

  const applyHealthBadge = (
    el: HTMLElement | null,
    badge: { visible: boolean; state: string; text: string; ariaLabel: string },
  ) => {
    if (!el) return;
    if (badge.visible) {
      el.classList.remove('hidden');
      if (el.textContent !== badge.text) el.textContent = badge.text;
      if ('dataset' in el && el.dataset) el.dataset.state = badge.state;
      el.setAttribute?.('data-state', badge.state);
      el.setAttribute?.('aria-label', badge.ariaLabel);
    } else {
      el.classList.add('hidden');
      if (el.textContent !== '') el.textContent = '';
      if ('dataset' in el && el.dataset) el.dataset.state = badge.state;
      el.setAttribute?.('data-state', badge.state);
      el.removeAttribute?.('aria-label');
    }
  };

  const syncAudioHealthUi = () => {
    if (!audioHealthEl) return;
    const view = formatPillAudioHealth(lastAudioHealth, isPaused);
    const nextKey = view.visible ? `1:${view.app.state}:${view.mic.state}` : '0';
    if (nextKey === lastAudioHealthKey) return;
    lastAudioHealthKey = nextKey;
    if (!view.visible) {
      audioHealthEl.classList.add('hidden');
      applyHealthBadge(healthAppEl, view.app);
      applyHealthBadge(healthMicEl, view.mic);
      return;
    }
    audioHealthEl.classList.remove('hidden');
    audioHealthEl.setAttribute?.('aria-label', view.containerAriaLabel);
    applyHealthBadge(healthAppEl, view.app);
    applyHealthBadge(healthMicEl, view.mic);
  };

  const syncPauseUi = () => {
    if (shellEl) {
      if (isPaused) shellEl.classList.add('is-paused');
      else shellEl.classList.remove('is-paused');
    }
    if (pausedBadgeEl) {
      if (isPaused) {
        pausedBadgeEl.textContent = PILL_PAUSED_BADGE_TEXT;
        pausedBadgeEl.classList.remove('hidden');
      } else {
        pausedBadgeEl.classList.add('hidden');
      }
    }
    if (pauseBtn) {
      pauseBtn.setAttribute?.('aria-pressed', isPaused ? 'true' : 'false');
      pauseBtn.setAttribute?.('aria-label', isPaused ? 'Tiếp tục ghi âm' : 'Tạm dừng ghi âm');
      if (isPaused) pauseBtn.classList.add('is-resume');
      else pauseBtn.classList.remove('is-resume');
      if (!togglingPause) {
        pauseBtn.disabled = stopping;
        pauseBtn.textContent = isPaused ? PILL_RESUME_LABEL : PILL_PAUSE_LABEL;
      }
    }
    syncAudioHealthUi();
  };

  const syncNoteToggleAriaLabel = () => {
    if (!noteToggleBtn) return;
    const nextLabel = formatPillNoteToggleAriaLabel(notesExpanded, currentNotesCount);
    if (nextLabel !== lastNoteToggleAriaLabel) {
      lastNoteToggleAriaLabel = nextLabel;
      noteToggleBtn.setAttribute?.('aria-label', nextLabel);
    }
  };

  const renderSyncBadge = () => {
    if (!syncBadgeEl) return;
    const pending = currentPendingNotesCount > 0 ? currentPendingNotesCount : 0;
    const savedTotal = Math.max(currentNotesCount, currentRecentMarkers.filter((m) => m.status === 'saved').length);
    let nextKey = 'hidden';
    let nextText = '';
    let nextState = 'saved';
    if (pending > 0) {
      nextState = 'queued';
      nextText = `Chờ đồng bộ (${pending})`;
      nextKey = `queued:${pending}`;
    } else if (savedTotal > 0) {
      nextState = 'saved';
      const displayCount = savedTotal > MAX_PILL_NOTES_COUNT_DISPLAY ? `${MAX_PILL_NOTES_COUNT_DISPLAY}+` : String(savedTotal);
      nextText = `Đã lưu (${displayCount})`;
      nextKey = `saved:${displayCount}`;
    }
    if (nextKey === lastSyncBadgeKey) return;
    lastSyncBadgeKey = nextKey;
    if (nextKey === 'hidden') {
      syncBadgeEl.classList.add('hidden');
      syncBadgeEl.textContent = '';
      syncBadgeEl.setAttribute?.('data-state', 'saved');
      return;
    }
    syncBadgeEl.textContent = nextText;
    if ('dataset' in syncBadgeEl && syncBadgeEl.dataset) syncBadgeEl.dataset.state = nextState;
    syncBadgeEl.setAttribute?.('data-state', nextState);
    syncBadgeEl.classList.remove('hidden');
  };

  const sanitizeRecentMarkers = (raw: unknown): PillRecentMarkerView[] => {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out: PillRecentMarkerView[] = [];
    const start = Math.max(0, raw.length - MAX_PILL_RECENT_MARKERS_DISPLAY);
    for (let i = start; i < raw.length; i += 1) {
      const item = raw[i];
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<PillRecentMarkerView>;
      const id = sanitizePillText(rec.id, 32) || `m-${i}`;
      const elapsedSeconds = sanitizeElapsedSeconds(typeof rec.elapsedSeconds === 'number' ? rec.elapsedSeconds : 0);
      const label = sanitizePillText(rec.label, MAX_PILL_MARKER_LABEL_CP) || 'Ghi chú';
      const preview = sanitizePillText(rec.preview, MAX_PILL_MARKER_PREVIEW_CP);
      const status: 'saved' | 'queued' = rec.status === 'queued' ? 'queued' : 'saved';
      const tagId: PillMarkerTagId =
        rec.tagId === 'decision' ||
        rec.tagId === 'pricing' ||
        rec.tagId === 'action' ||
        rec.tagId === 'risk' ||
        rec.tagId === 'question' ||
        rec.tagId === 'bookmark'
          ? rec.tagId
          : 'note';
      out.push({ id, elapsedSeconds, tagId, label, preview, status });
    }
    return out;
  };

  const renderRecentMarkers = (rawMarkers: unknown, rawPendingCount?: unknown) => {
    if (rawMarkers !== undefined) {
      currentRecentMarkers = sanitizeRecentMarkers(rawMarkers);
    }
    if (rawPendingCount !== undefined) {
      currentPendingNotesCount =
        typeof rawPendingCount === 'number' && Number.isFinite(rawPendingCount) && rawPendingCount > 0
          ? Math.floor(rawPendingCount)
          : 0;
    }
    renderSyncBadge();
    if (!recentMarkersEl || !recentMarkersListEl) return;
    const key = currentRecentMarkers
      .map((m) => `${m.id}|${m.elapsedSeconds}|${m.tagId}|${m.label}|${m.preview}|${m.status}`)
      .join('\n');
    if (key === lastRecentMarkersKey) return;
    lastRecentMarkersKey = key;
    recentMarkersListEl.textContent = '';
    if (currentRecentMarkers.length === 0) {
      recentMarkersEl.classList.add('hidden');
      return;
    }
    if (typeof doc.createElement !== 'function') {
      recentMarkersEl.classList.remove('hidden');
      return;
    }
    recentMarkersEl.classList.remove('hidden');
    for (let i = currentRecentMarkers.length - 1; i >= 0; i -= 1) {
      const marker = currentRecentMarkers[i]!;
      const li = doc.createElement('li');
      li.className = 'pill-recent-marker-item';
      li.setAttribute?.('data-tag-id', marker.tagId);
      li.setAttribute?.('data-status', marker.status);

      const timeEl = doc.createElement('span');
      timeEl.className = 'pill-recent-marker-time';
      timeEl.textContent = formatPillFrozenTimestamp(marker.elapsedSeconds);
      li.appendChild(timeEl);

      const tagEl = doc.createElement('span');
      tagEl.className = 'pill-recent-marker-tag';
      tagEl.textContent = marker.label;
      li.appendChild(tagEl);

      if (marker.preview) {
        const previewEl = doc.createElement('span');
        previewEl.className = 'pill-recent-marker-preview';
        previewEl.textContent = marker.preview;
        previewEl.setAttribute?.('title', marker.preview);
        li.appendChild(previewEl);
      }

      const syncEl = doc.createElement('span');
      syncEl.className = 'pill-recent-marker-sync';
      syncEl.textContent = marker.status === 'queued' ? 'Chờ' : 'Đã lưu';
      li.appendChild(syncEl);

      recentMarkersListEl.appendChild(li);
    }
  };

  const renderNoteCount = (count: number) => {
    const safeCount = typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    currentNotesCount = safeCount;
    if (notesCountEl) {
      if (safeCount > 0) {
        notesCountEl.textContent =
          safeCount > MAX_PILL_NOTES_COUNT_DISPLAY ? `${MAX_PILL_NOTES_COUNT_DISPLAY}+` : String(safeCount);
        notesCountEl.classList.remove('hidden');
      } else {
        notesCountEl.textContent = '';
        notesCountEl.classList.add('hidden');
      }
    }
    syncNoteToggleAriaLabel();
    renderSyncBadge();
  };

  const renderNoteStatus = (status: string | null | undefined, isError = false) => {
    if (!noteStatusEl) return;
    if (status) {
      if (noteStatusEl.textContent !== status) noteStatusEl.textContent = status;
      noteStatusEl.classList.remove('hidden');
      if (isError) noteStatusEl.classList.add('is-error');
      else noteStatusEl.classList.remove('is-error');
    } else {
      if (noteStatusEl.textContent !== '') noteStatusEl.textContent = '';
      noteStatusEl.classList.add('hidden');
      noteStatusEl.classList.remove('is-error');
    }
  };

  const clearLocalNoteStatus = () => {
    if (localNoteStatus === null) return;
    localNoteStatus = null;
    renderNoteStatus(null, false);
  };

  const isFocusInsideNoteBar = (): boolean => {
    const active = doc.activeElement;
    if (!active) return false;
    if (noteBarEl) {
      if (active === noteBarEl) return true;
      if (typeof noteBarEl.contains === 'function') {
        try {
          if (noteBarEl.contains(active as Node)) return true;
        } catch {
          // Fall through to explicit child element checks for lightweight test doubles.
        }
      }
    }
    if (active === noteInputEl || active === noteSaveBtn) return true;
    for (const { el } of tagButtons) {
      if (el && active === el) return true;
    }
    return false;
  };

  const setExpandedUi = (expanded: boolean, focusTarget: 'input' | 'toggle' | 'none' = 'none') => {
    const hadFocusInside = !expanded && isFocusInsideNoteBar();
    notesExpanded = expanded;
    noteToggleBtn?.setAttribute?.('aria-expanded', expanded ? 'true' : 'false');
    syncNoteToggleAriaLabel();
    if (noteBarEl) {
      if (expanded) noteBarEl.classList.remove('hidden');
      else noteBarEl.classList.add('hidden');
    }
    if (expanded) {
      if (capturedNoteSeconds === null) capturedNoteSeconds = currentElapsedSeconds();
      syncNoteComposerUi();
      if (focusTarget === 'input' && !stopping) noteInputEl?.focus?.();
    } else {
      composing = false;
      const hasDraft = Boolean(noteInputEl && sanitizePillText(noteInputEl.value, MAX_PILL_NOTE_TEXT_CP).length > 0);
      if (!hasDraft) {
        capturedNoteSeconds = null;
      }
      syncNoteComposerUi();
      if ((focusTarget === 'toggle' || hadFocusInside) && !stopping) noteToggleBtn?.focus?.();
    }
  };

  const render = (state: PillViewPayload | null) => {
    if (disposed || typeof state !== 'object' || state === null) return;
    const normalizedMeetingId = sanitizePillText(state.meetingId, MAX_PILL_MEETING_ID_CP);
    const nextMeetingId = normalizedMeetingId.length > 0 ? normalizedMeetingId : currentMeetingId;
    const meetingChanged = currentMeetingId !== null && nextMeetingId !== null && nextMeetingId !== currentMeetingId;
    if (nextMeetingId !== null) currentMeetingId = nextMeetingId;
    if (meetingChanged) {
      meetingGen += 1;
      expandSeq += 1;
      stopping = false;
      isPaused = false;
      togglingPause = false;
      detaching = false;
      openingMacSettings = false;
      bookmarking = false;
      savingNote = false;
      composing = false;
      currentNotesCount = 0;
      lastNoteToggleAriaLabel = null;
      pendingExpandTarget = null;
      lastConfirmedExpanded = false;
      lastConfirmedExpandSeq = 0;
      capturedNoteSeconds = null;
      localNoteStatus = null;
      serverNoteStatusGen += 1;
      lastServerNoteStatus = null;
      lastAudioHealth = null;
      lastAudioHealthKey = null;
      currentRecentMarkers = [];
      currentPendingNotesCount = 0;
      lastRecentMarkersKey = '';
      lastSyncBadgeKey = '';
      if (recentMarkersListEl) recentMarkersListEl.textContent = '';
      recentMarkersEl?.classList.add('hidden');
      if (syncBadgeEl) {
        syncBadgeEl.textContent = '';
        syncBadgeEl.classList.add('hidden');
      }
      if (noteInputEl) noteInputEl.value = '';
      detachStatus.textContent = '';
    }
    lastElapsedMs = sanitizeElapsedMs(state.elapsedMs);
    if (!togglingPause) {
      isPaused = state.paused === true;
    }
    lastAudioHealth =
      typeof state.audioHealth === 'object' && state.audioHealth !== null && !Array.isArray(state.audioHealth)
        ? state.audioHealth
        : null;
    syncControls();
    syncPauseUi();
    const titleText = sanitizePillText(state.title, MAX_PILL_TITLE_CP) || 'Đang ghi cuộc họp';
    titleEl.textContent = titleText;
    titleEl.setAttribute?.('title', titleText);
    clockEl.textContent = formatPillClock(lastElapsedMs);
    const warningText = sanitizePillText(state.warning, MAX_PILL_WARNING_CP);
    if (warningText) {
      warningEl.textContent = warningText;
      warningEl.classList.remove('hidden');
    } else {
      warningEl.textContent = '';
      warningEl.classList.add('hidden');
    }
    if (macSettingsBtn) {
      if (warningText && state.macAudioSettingsAvailable) {
        macSettingsBtn.classList.remove('hidden');
      } else {
        macSettingsBtn.classList.add('hidden');
      }
    }
    renderNoteCount(state.notesCount ?? 0);
    renderRecentMarkers(state.recentMarkers ?? [], state.pendingNotesCount ?? 0);
    const serverExpanded = state.notesExpanded === true;
    if (pendingExpandTarget === null) {
      lastConfirmedExpanded = serverExpanded;
      lastConfirmedExpandSeq = expandSeq;
      if (serverExpanded !== notesExpanded) {
        setExpandedUi(serverExpanded, 'none');
      }
    }
    syncNoteComposerUi();
    const noteStatusText = sanitizePillText(state.noteStatus, MAX_PILL_NOTE_STATUS_CP);
    if (noteStatusText) {
      const serverIsError = state.noteStatusError === true;
      serverNoteStatusGen += 1;
      lastServerNoteStatus = { text: noteStatusText, isError: serverIsError };
      localNoteStatus = null;
      renderNoteStatus(noteStatusText, serverIsError);
    } else {
      lastServerNoteStatus = null;
      if (localNoteStatus) {
        renderNoteStatus(localNoteStatus.text, localNoteStatus.isError);
      } else {
        renderNoteStatus(null, false);
      }
    }
    const eventTitleText = sanitizePillText(state.eventTitle, MAX_PILL_EVENT_TITLE_CP);
    if (eventTitleText) {
      eventRow.classList.remove('hidden');
      eventTitleEl.textContent = eventTitleText;
      if (state.eventDetached) {
        // The old title is not shown beside "removed": it is no longer the call of this recording.
        eventTitleEl.textContent = '';
        eventRow.classList.add('detached');
        detachBtn.classList.add('hidden');
        detachBtn.textContent = PILL_DETACH_LABEL;
        detachStatus.textContent = PILL_DETACHED_TEXT;
      } else {
        eventRow.classList.remove('detached');
        detachBtn.classList.remove('hidden');
        if (!detaching) {
          detachBtn.disabled = stopping;
          detachBtn.textContent = PILL_DETACH_LABEL;
        }
        // Keep a failure message across the elapsed-time updates until the next try.
      }
    } else {
      eventRow.classList.add('hidden');
      eventRow.classList.remove('detached');
      eventTitleEl.textContent = '';
      detachStatus.textContent = '';
    }
  };

  const dispatchQuickNotePayload = (
    payloadText: string,
    clearInputOnSuccess: boolean,
    explicitElapsedSeconds?: number,
  ) => {
    const quickNote = bridge.pillQuickNote;
    if (disposed || !quickNote || savingNote || stopping) return;
    const text = sanitizePillText(payloadText, MAX_PILL_NOTE_TEXT_CP);
    if (!text) return;
    clearLocalNoteStatus();
    const elapsedSeconds = explicitElapsedSeconds ?? capturedNoteSeconds ?? currentElapsedSeconds();
    const reqGen = meetingGen;
    const reqStatusGen = serverNoteStatusGen;
    savingNote = true;
    syncControls();
    syncNoteComposerUi();
    void invokeBridge(() => quickNote.call(bridge, text, elapsedSeconds))
      .catch((): PillNoteResponse => ({ ok: false, statusText: PILL_NOTE_FAILED_TEXT }))
      .then((res) => {
        if (disposed || reqGen !== meetingGen) return;
        savingNote = false;
        const safeRes: PillNoteResponse =
          res && typeof res === 'object' ? res : { ok: false, statusText: PILL_NOTE_FAILED_TEXT };
        if (typeof safeRes.notesCount === 'number') renderNoteCount(safeRes.notesCount);
        if (safeRes.recentMarkers !== undefined || safeRes.pendingNotesCount !== undefined || safeRes.ok) {
          renderRecentMarkers(safeRes.recentMarkers, safeRes.pendingNotesCount ?? (safeRes.ok ? 0 : undefined));
        }
        const sanitizedStatus = sanitizePillText(safeRes.statusText, MAX_PILL_NOTE_STATUS_CP);
        const statusText =
          sanitizedStatus || (!safeRes.ok && !safeRes.queued && !stopping ? PILL_NOTE_FAILED_TEXT : undefined);
        if (statusText) {
          const isError = !safeRes.ok && !safeRes.queued;
          const pushedByServer =
            serverNoteStatusGen > reqStatusGen &&
            lastServerNoteStatus !== null &&
            lastServerNoteStatus.text === statusText &&
            lastServerNoteStatus.isError === isError;
          if (!pushedByServer) {
            localNoteStatus = { text: statusText, isError };
            renderNoteStatus(statusText, isError);
          }
        }
        if (clearInputOnSuccess && noteInputEl && (safeRes.ok || safeRes.queued)) {
          noteInputEl.value = '';
          capturedNoteSeconds = null;
        }
        syncControls();
        syncNoteComposerUi();
        if (notesExpanded && noteInputEl && !stopping) noteInputEl.focus?.();
      });
  };

  const submitQuickNote = () => {
    if (disposed || !noteInputEl || !bridge.pillQuickNote || savingNote || stopping) return;
    const text = sanitizePillText(noteInputEl.value, MAX_PILL_NOTE_TEXT_CP);
    if (!text || !hasPillNoteBody(text)) return;
    dispatchQuickNotePayload(text, true);
  };

  const submitMarkerTag = (tag: PillQuickTag) => {
    if (disposed || !bridge.pillQuickNote || savingNote || stopping) return;
    const rawDraft = noteInputEl ? noteInputEl.value : '';
    const hasBody = hasPillNoteBody(rawDraft);
    const elapsedSeconds = hasBody ? (capturedNoteSeconds ?? currentElapsedSeconds()) : currentElapsedSeconds();
    if (!hasBody) capturedNoteSeconds = null;
    const payload = buildPillMarkerPayload(rawDraft, tag);
    dispatchQuickNotePayload(payload, true, elapsedSeconds);
  };

  bindDomListener(bookmarkBtn, 'click', () => {
    const bookmark = bridge.pillBookmark;
    if (disposed || !bookmark || bookmarking || stopping) return;
    clearLocalNoteStatus();
    const reqGen = meetingGen;
    const reqStatusGen = serverNoteStatusGen;
    bookmarking = true;
    syncControls();
    void invokeBridge(() => bookmark.call(bridge))
      .catch((): PillNoteResponse => ({ ok: false, statusText: PILL_NOTE_FAILED_TEXT }))
      .then((res) => {
        if (disposed || reqGen !== meetingGen) return;
        bookmarking = false;
        const safeRes: PillNoteResponse =
          res && typeof res === 'object' ? res : { ok: false, statusText: PILL_NOTE_FAILED_TEXT };
        if (typeof safeRes.notesCount === 'number') renderNoteCount(safeRes.notesCount);
        if (safeRes.recentMarkers !== undefined || safeRes.pendingNotesCount !== undefined || safeRes.ok) {
          renderRecentMarkers(safeRes.recentMarkers, safeRes.pendingNotesCount ?? (safeRes.ok ? 0 : undefined));
        }
        const sanitizedStatus = sanitizePillText(safeRes.statusText, MAX_PILL_NOTE_STATUS_CP);
        const statusText =
          sanitizedStatus || (!safeRes.ok && !safeRes.queued && !stopping ? PILL_NOTE_FAILED_TEXT : undefined);
        if (statusText) {
          const isError = !safeRes.ok && !safeRes.queued;
          const pushedByServer =
            serverNoteStatusGen > reqStatusGen &&
            lastServerNoteStatus !== null &&
            lastServerNoteStatus.text === statusText &&
            lastServerNoteStatus.isError === isError;
          if (!pushedByServer) {
            localNoteStatus = { text: statusText, isError };
            renderNoteStatus(statusText, isError);
          }
        }
        syncControls();
      });
  });

  const requestExpand = (next: boolean, focusTarget: 'input' | 'toggle') => {
    if (disposed || stopping) return;
    setExpandedUi(next, focusTarget);
    const setExpanded = bridge.pillSetExpanded;
    if (!setExpanded) {
      pendingExpandTarget = null;
      return;
    }
    const reqGen = meetingGen;
    const seq = ++expandSeq;
    pendingExpandTarget = next;
    let call: Promise<{ ok: boolean; expanded: boolean }>;
    try {
      call = Promise.resolve(setExpanded.call(bridge, next));
    } catch {
      if (!disposed && reqGen === meetingGen && seq === expandSeq) {
        pendingExpandTarget = null;
        if (lastConfirmedExpanded !== notesExpanded) {
          const revertFocus = !lastConfirmedExpanded && (focusTarget === 'input' || isFocusInsideNoteBar()) ? 'toggle' : 'none';
          setExpandedUi(lastConfirmedExpanded, revertFocus);
        }
      }
      return;
    }
    void call.then(
      (res) => {
        if (disposed || reqGen !== meetingGen) return;
        const hasExpanded = Boolean(res && typeof res.expanded === 'boolean');
        if (seq >= lastConfirmedExpandSeq) {
          if (hasExpanded) {
            lastConfirmedExpanded = res.expanded;
            lastConfirmedExpandSeq = seq;
          } else if (res && res.ok) {
            lastConfirmedExpanded = next;
            lastConfirmedExpandSeq = seq;
          }
        }
        if (seq !== expandSeq) return;
        pendingExpandTarget = null;
        const reconciled = hasExpanded ? res.expanded : res && res.ok ? next : lastConfirmedExpanded;
        if (reconciled !== notesExpanded) {
          const revertFocus = !reconciled && isFocusInsideNoteBar() ? 'toggle' : 'none';
          setExpandedUi(reconciled, revertFocus);
        }
      },
      () => {
        if (disposed || reqGen !== meetingGen || seq !== expandSeq) return;
        pendingExpandTarget = null;
        if (lastConfirmedExpanded !== notesExpanded) {
          const revertFocus = !lastConfirmedExpanded && isFocusInsideNoteBar() ? 'toggle' : 'none';
          setExpandedUi(lastConfirmedExpanded, revertFocus);
        }
      },
    );
  };

  bindDomListener(noteToggleBtn, 'click', () => {
    if (disposed || stopping) return;
    const next = !notesExpanded;
    requestExpand(next, next ? 'input' : 'toggle');
  });

  bindDomListener(noteInputEl, 'input', () => {
    if (disposed || stopping || !noteInputEl) return;
    clearLocalNoteStatus();
    const hasDraft = sanitizePillText(noteInputEl.value, MAX_PILL_NOTE_TEXT_CP).length > 0;
    if (hasDraft && capturedNoteSeconds === null) {
      capturedNoteSeconds = currentElapsedSeconds();
    } else if (!hasDraft) {
      capturedNoteSeconds = null;
    }
    syncNoteComposerUi();
  });

  bindDomListener(noteInputEl, 'compositionstart', () => {
    if (disposed) return;
    composing = true;
  });

  bindDomListener(noteInputEl, 'compositionend', () => {
    composing = false;
  });

  bindDomListener(noteInputEl, 'blur', () => {
    composing = false;
  });

  for (const { tag, el } of tagButtons) {
    bindDomListener(el, 'click', () => {
      if (disposed || composing || savingNote || stopping) return;
      submitMarkerTag(tag);
    });
    bindDomListener(el, 'keydown', (ev: KeyboardEvent) => {
      if (disposed || composing || isImeComposing(ev)) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        requestExpand(false, 'toggle');
      }
    });
  }

  const onWindowKeydown = (ev: KeyboardEvent) => {
    if (disposed || composing || isImeComposing(ev) || savingNote || stopping) return;
    const matchedTag = matchPillMarkerShortcut(ev);
    if (!matchedTag) return;
    ev.preventDefault?.();
    submitMarkerTag(matchedTag);
  };
  if (typeof win.addEventListener === 'function') {
    win.addEventListener('keydown', onWindowKeydown);
    unsubscribers.push(() => {
      win.removeEventListener?.('keydown', onWindowKeydown);
    });
  }

  bindDomListener(noteInputEl, 'keydown', (ev: KeyboardEvent) => {
    if (disposed || composing || isImeComposing(ev)) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (ev.repeat) return;
      submitQuickNote();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      requestExpand(false, 'toggle');
    }
  });

  bindDomListener(noteSaveBtn, 'click', () => {
    submitQuickNote();
  });

  bindDomListener(noteSaveBtn, 'keydown', (ev: KeyboardEvent) => {
    if (disposed || composing || isImeComposing(ev)) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      requestExpand(false, 'toggle');
    }
  });

  bindDomListener(pauseBtn, 'click', () => {
    if (disposed || !pauseBtn || togglingPause || stopping) return;
    const resuming = isPaused;
    const pauseAction = resuming ? bridge.pillResume : bridge.pillPause;
    if (!pauseAction) return;
    const reqGen = meetingGen;
    togglingPause = true;
    pauseBtn.disabled = true;
    pauseBtn.textContent = resuming ? PILL_RESUMING_LABEL : PILL_PAUSING_LABEL;
    void invokeBridge(() => pauseAction.call(bridge))
      .catch(() => ({ ok: false }))
      .then((res) => {
        if (disposed || reqGen !== meetingGen) return;
        togglingPause = false;
        if (stopping) {
          syncPauseUi();
          return;
        }
        if (res && res.ok) {
          isPaused = !resuming;
        }
        syncPauseUi();
      });
  });

  bindDomListener(stopBtn, 'click', () => {
    if (disposed || stopping || typeof bridge.pillStop !== 'function') return;
    const reqGen = meetingGen;
    stopping = true;
    syncControls();
    syncPauseUi();
    syncNoteComposerUi();
    const unlockStopping = () => {
      if (disposed || reqGen !== meetingGen) return;
      stopping = false;
      syncControls();
      syncPauseUi();
      syncNoteComposerUi();
    };
    void invokeBridge(() => bridge.pillStop()).then(
      (res) => {
        if (res === false || (res !== null && typeof res === 'object' && 'ok' in res && (res as { ok?: unknown }).ok === false)) {
          unlockStopping();
        }
      },
      () => {
        unlockStopping();
      },
    );
  });

  bindDomListener(detachBtn, 'click', () => {
    if (disposed || detaching || stopping || typeof bridge.pillDetachEvent !== 'function') return;
    const reqGen = meetingGen;
    detaching = true;
    syncControls();
    detachStatus.textContent = '';
    void invokeBridge(() => bridge.pillDetachEvent())
      .catch(() => ({ ok: false }))
      .then((res) => {
        if (disposed || reqGen !== meetingGen) return;
        detaching = false;
        if (stopping) {
          syncControls();
          return;
        }
        if (res && res.ok) {
          eventTitleEl.textContent = '';
          eventRow.classList.add('detached');
          detachBtn.classList.add('hidden');
          detachStatus.textContent = PILL_DETACHED_TEXT;
        } else {
          detachStatus.textContent = PILL_DETACH_FAILED_TEXT;
        }
        syncControls();
      });
  });

  bindDomListener(macSettingsBtn, 'click', () => {
    if (disposed || openingMacSettings || stopping) return;
    const openMacAudioSettings = bridge.openMacAudioSettings;
    if (!openMacAudioSettings) return;
    const reqGen = meetingGen;
    openingMacSettings = true;
    syncControls();
    let call: Promise<void>;
    try {
      call = Promise.resolve(openMacAudioSettings.call(bridge));
    } catch {
      if (!disposed && reqGen === meetingGen) {
        openingMacSettings = false;
        syncControls();
      }
      return;
    }
    void call
      .catch(() => undefined)
      .finally(() => {
        if (disposed || reqGen !== meetingGen) return;
        openingMacSettings = false;
        syncControls();
      });
  });

  const registerUnsubscriber = (maybeUnsub: unknown) => {
    if (typeof maybeUnsub !== 'function') return;
    const unsub = maybeUnsub as () => void;
    if (disposed) {
      try {
        unsub();
      } catch {
        // Best-effort teardown if disposed mid-boot.
      }
      return;
    }
    unsubscribers.push(unsub);
  };

  syncNoteToggleAriaLabel();

  try {
    const maybeUnsubUpdate: unknown = bridge.onPillUpdate?.((state) => {
      if (disposed || typeof state !== 'object' || state === null) return;
      hasReceivedUpdate = true;
      render(state);
    });
    registerUnsubscriber(maybeUnsubUpdate);
  } catch {
    // Keep pillInit() running even if listener registration throws.
  }
  if (!disposed) {
    try {
      const maybeUnsubFocus: unknown = bridge.onPillFocusNote?.(() => {
        if (disposed || stopping) return;
        requestExpand(true, 'input');
      });
      registerUnsubscriber(maybeUnsubFocus);
    } catch {
      // Keep pillInit() running even if focus listener registration throws.
    }
  }
  if (!disposed && typeof bridge.pillInit === 'function') {
    void invokeBridge(() => bridge.pillInit())
      .catch(() => null)
      .then((state) => {
        if (disposed || hasReceivedUpdate) return;
        render(state);
      });
  }

  return dispose;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  bootPillUi();
}
