// SPDX-License-Identifier: AGPL-3.0-only
// Recording indicator pill DOM controller (ludy-desktop://ui/pill.html). Always visible and unclosable while recording.

export interface PillAudioHealth {
  app: 'active' | 'silent' | 'off';
  mic: 'active' | 'silent' | 'missing' | 'off';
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
}

export interface PillNoteResponse {
  ok: boolean;
  elapsedSeconds?: number;
  notesCount?: number;
  statusText?: string;
  code?: string;
  queued?: boolean;
}

export type PillQuickTagId = 'decision' | 'action' | 'question';

export interface PillQuickTag {
  readonly id: PillQuickTagId;
  readonly elementId: string;
  readonly label: string;
  readonly prefix: string;
}

export const PILL_QUICK_TAGS: readonly PillQuickTag[] = [
  { id: 'decision', elementId: 'pill-tag-decision', label: 'Quyết định', prefix: '[Quyết định] ' },
  { id: 'action', elementId: 'pill-tag-action', label: 'Việc cần làm', prefix: '[Việc cần làm] ' },
  { id: 'question', elementId: 'pill-tag-question', label: 'Câu hỏi', prefix: '[Câu hỏi] ' },
];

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

const PILL_CONTROL_AND_BIDI_RE = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu;

function sanitizeElapsedMs(elapsedMs: number): number {
  return typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
}

/** Strips ASCII/C1 control characters and Unicode bidi override/isolate controls, then trims surrounding whitespace. */
export function sanitizePillText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(PILL_CONTROL_AND_BIDI_RE, '').trim();
}

export function formatPillClock(elapsedMs: number): string {
  const total = Math.floor(sanitizeElapsedMs(elapsedMs) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

/** Formats a captured note anchor in seconds into a compact [mm:ss] (or [h:mm:ss]) badge string. */
export function formatPillFrozenTimestamp(elapsedSeconds: number): string {
  const safeSeconds = Number.isFinite(elapsedSeconds) && elapsedSeconds > 0 ? Math.floor(elapsedSeconds) : 0;
  return `[${formatPillClock(safeSeconds * 1000)}]`;
}

const LEADING_QUICK_TAG_RE = /^\s*\[(Quyết định|Việc cần làm|Câu hỏi)\](?:\s+|$)/;

/** Detects which quick-tag prefix currently leads a note draft, if any. */
export function detectPillQuickTagId(value: string): PillQuickTagId | null {
  const match = LEADING_QUICK_TAG_RE.exec(value);
  if (!match) return null;
  const label = match[1];
  const found = PILL_QUICK_TAGS.find((tag) => tag.label === label);
  return found ? found.id : null;
}

/** Prepends a quick-tag prefix cleanly, replacing any existing leading quick-tag prefix instead of stacking duplicates. */
export function applyPillQuickTagPrefix(currentValue: string, tagPrefix: string): string {
  const stripped = currentValue.replace(LEADING_QUICK_TAG_RE, '').replace(/^\s+/, '');
  return `${tagPrefix}${stripped}`;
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
  if (!health) {
    return {
      visible: false,
      app: { visible: false, state: 'off', text: '', ariaLabel: '' },
      mic: { visible: false, state: 'off', text: '', ariaLabel: '' },
      containerAriaLabel: 'Trạng thái âm thanh trực tiếp',
    };
  }

  let app: { visible: boolean; state: 'active' | 'silent' | 'paused' | 'off'; text: string; ariaLabel: string };
  if (health.app === 'off') {
    app = { visible: false, state: 'off', text: '', ariaLabel: '' };
  } else if (paused) {
    app = { visible: true, state: 'paused', text: 'Ứng dụng: Tạm dừng', ariaLabel: 'Âm thanh ứng dụng: Đang tạm dừng' };
  } else if (health.app === 'silent') {
    app = { visible: true, state: 'silent', text: 'Ứng dụng: Im lặng', ariaLabel: 'Âm thanh ứng dụng: Im lặng' };
  } else {
    app = { visible: true, state: 'active', text: 'Ứng dụng: Đang thu', ariaLabel: 'Âm thanh ứng dụng: Đang thu' };
  }

  let mic: { visible: boolean; state: 'active' | 'silent' | 'missing' | 'paused' | 'off'; text: string; ariaLabel: string };
  if (health.mic === 'off') {
    mic = { visible: false, state: 'off', text: '', ariaLabel: '' };
  } else if (health.mic === 'missing') {
    mic = {
      visible: true,
      state: 'missing',
      text: 'Micro: Chưa cấp quyền',
      ariaLabel: 'Micro: Chưa cấp quyền hoặc không khả dụng',
    };
  } else if (paused) {
    mic = { visible: true, state: 'paused', text: 'Micro: Tạm dừng', ariaLabel: 'Micro: Đang tạm dừng' };
  } else if (health.mic === 'silent') {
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

export function bootPillUi(): void {
  const bridge = (window as unknown as {
    ludyDesktopBridge?: {
      pillInit(): Promise<PillViewPayload | null>;
      pillPause?: () => Promise<{ ok: boolean }>;
      pillResume?: () => Promise<{ ok: boolean }>;
      pillStop(): Promise<void>;
      pillDetachEvent(): Promise<{ ok: boolean }>;
      pillBookmark?: () => Promise<PillNoteResponse>;
      pillQuickNote?: (text: string, elapsedSeconds?: number) => Promise<PillNoteResponse>;
      pillSetExpanded?: (expanded: boolean) => Promise<{ ok: boolean; expanded: boolean }>;
      openMacAudioSettings?: () => Promise<void>;
      onPillUpdate(cb: (state: PillViewPayload) => void): (() => void) | void;
      onPillFocusNote?: (cb: () => void) => (() => void) | void;
    };
  }).ludyDesktopBridge;
  if (!bridge) return;

  const shellEl = document.getElementById('pill-shell');
  const pausedBadgeEl = document.getElementById('pill-paused-badge');
  const pauseBtn = document.getElementById('pill-pause') as HTMLButtonElement | null;
  const titleEl = document.getElementById('pill-title')!;
  const clockEl = document.getElementById('pill-clock')!;
  const warningEl = document.getElementById('pill-warning')!;
  const macSettingsBtn = document.getElementById('pill-mac-settings') as HTMLButtonElement | null;
  const stopBtn = document.getElementById('pill-stop') as HTMLButtonElement;
  const eventRow = document.getElementById('pill-event')!;
  const eventTitleEl = document.getElementById('pill-event-title')!;
  const detachBtn = document.getElementById('pill-detach') as HTMLButtonElement;
  const detachStatus = document.getElementById('pill-detach-status')!;
  const bookmarkBtn = document.getElementById('pill-bookmark') as HTMLButtonElement | null;
  const noteToggleBtn = document.getElementById('pill-note-toggle') as HTMLButtonElement | null;
  const notesCountEl = document.getElementById('pill-notes-count');
  const noteBarEl = document.getElementById('pill-note-bar');
  const noteTimestampEl = document.getElementById('pill-note-timestamp');
  const noteInputEl = document.getElementById('pill-note-input') as HTMLInputElement | null;
  const noteSaveBtn = document.getElementById('pill-note-save') as HTMLButtonElement | null;
  const noteStatusEl = document.getElementById('pill-note-status');
  const audioHealthEl = document.getElementById('pill-audio-health');
  const healthAppEl = document.getElementById('pill-health-app');
  const healthMicEl = document.getElementById('pill-health-mic');
  const tagButtons = PILL_QUICK_TAGS.map((tag) => ({
    tag,
    el: document.getElementById(tag.elementId) as HTMLButtonElement | null,
  }));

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
  let notesExpanded = false;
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

  const currentElapsedSeconds = (): number => {
    const safeMs = Number.isFinite(lastElapsedMs) && lastElapsedMs > 0 ? lastElapsedMs : 0;
    return Math.floor(safeMs / 1000);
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

  const renderNoteCount = (count: number) => {
    if (!notesCountEl) return;
    const safeCount = typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    if (safeCount > 0) {
      notesCountEl.textContent = String(safeCount);
      notesCountEl.classList.remove('hidden');
    } else {
      notesCountEl.textContent = '';
      notesCountEl.classList.add('hidden');
    }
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

  const setExpandedUi = (expanded: boolean, focusTarget: 'input' | 'toggle' | 'none' = 'none') => {
    notesExpanded = expanded;
    noteToggleBtn?.setAttribute?.('aria-expanded', expanded ? 'true' : 'false');
    if (noteBarEl) {
      if (expanded) noteBarEl.classList.remove('hidden');
      else noteBarEl.classList.add('hidden');
    }
    if (expanded) {
      if (capturedNoteSeconds === null) capturedNoteSeconds = currentElapsedSeconds();
      syncNoteComposerUi();
      if (focusTarget === 'input' && !stopping) noteInputEl?.focus?.();
    } else {
      const hasDraft = Boolean(noteInputEl && sanitizePillText(noteInputEl.value).length > 0);
      if (!hasDraft) {
        capturedNoteSeconds = null;
      }
      syncNoteComposerUi();
      if (focusTarget === 'toggle' && !stopping) noteToggleBtn?.focus?.();
    }
  };

  const render = (state: PillViewPayload | null) => {
    if (disposed || typeof state !== 'object' || state === null) return;
    const nextMeetingId = typeof state.meetingId === 'string' ? state.meetingId : currentMeetingId;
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
      pendingExpandTarget = null;
      lastConfirmedExpanded = false;
      lastConfirmedExpandSeq = 0;
      capturedNoteSeconds = null;
      localNoteStatus = null;
      serverNoteStatusGen += 1;
      lastServerNoteStatus = null;
      lastAudioHealth = null;
      lastAudioHealthKey = null;
      if (noteInputEl) noteInputEl.value = '';
      detachStatus.textContent = '';
    }
    lastElapsedMs = sanitizeElapsedMs(state.elapsedMs);
    if (!togglingPause) {
      isPaused = state.paused === true;
    }
    lastAudioHealth = state.audioHealth ?? null;
    syncControls();
    syncPauseUi();
    const titleText = sanitizePillText(state.title) || 'Đang ghi cuộc họp';
    titleEl.textContent = titleText;
    titleEl.setAttribute?.('title', titleText);
    clockEl.textContent = formatPillClock(lastElapsedMs);
    const warningText = sanitizePillText(state.warning);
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
    const serverExpanded = state.notesExpanded === true;
    if (pendingExpandTarget === null) {
      lastConfirmedExpanded = serverExpanded;
      lastConfirmedExpandSeq = expandSeq;
      if (serverExpanded !== notesExpanded) {
        setExpandedUi(serverExpanded, 'none');
      }
    }
    syncNoteComposerUi();
    const noteStatusText = sanitizePillText(state.noteStatus);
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
    const eventTitleText = sanitizePillText(state.eventTitle);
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

  const submitQuickNote = () => {
    const quickNote = bridge.pillQuickNote;
    if (disposed || !noteInputEl || !quickNote || savingNote || stopping) return;
    const text = sanitizePillText(noteInputEl.value);
    if (!text) return;
    clearLocalNoteStatus();
    const elapsedSeconds = capturedNoteSeconds ?? currentElapsedSeconds();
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
        const sanitizedStatus = sanitizePillText(safeRes.statusText);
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
        if (safeRes.ok || safeRes.queued) {
          noteInputEl.value = '';
          capturedNoteSeconds = null;
        }
        syncControls();
        syncNoteComposerUi();
        if (notesExpanded && !stopping) noteInputEl.focus?.();
      });
  };

  bookmarkBtn?.addEventListener('click', () => {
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
        const sanitizedStatus = sanitizePillText(safeRes.statusText);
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
          const revertFocus = !lastConfirmedExpanded && focusTarget === 'input' ? 'toggle' : 'none';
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
          const revertFocus = !reconciled && noteInputEl !== null && document.activeElement === noteInputEl ? 'toggle' : 'none';
          setExpandedUi(reconciled, revertFocus);
        }
      },
      () => {
        if (disposed || reqGen !== meetingGen || seq !== expandSeq) return;
        pendingExpandTarget = null;
        if (lastConfirmedExpanded !== notesExpanded) {
          const revertFocus =
            !lastConfirmedExpanded && noteInputEl !== null && document.activeElement === noteInputEl ? 'toggle' : 'none';
          setExpandedUi(lastConfirmedExpanded, revertFocus);
        }
      },
    );
  };

  noteToggleBtn?.addEventListener('click', () => {
    if (disposed || stopping) return;
    const next = !notesExpanded;
    requestExpand(next, next ? 'input' : 'toggle');
  });

  noteInputEl?.addEventListener('input', () => {
    if (disposed || stopping) return;
    clearLocalNoteStatus();
    const hasDraft = sanitizePillText(noteInputEl.value).length > 0;
    if (hasDraft && capturedNoteSeconds === null) {
      capturedNoteSeconds = currentElapsedSeconds();
    } else if (!hasDraft) {
      capturedNoteSeconds = null;
    }
    syncNoteComposerUi();
  });

  for (const { tag, el } of tagButtons) {
    el?.addEventListener('click', () => {
      if (disposed || !noteInputEl || savingNote || stopping) return;
      clearLocalNoteStatus();
      if (capturedNoteSeconds === null) capturedNoteSeconds = currentElapsedSeconds();
      noteInputEl.value = applyPillQuickTagPrefix(noteInputEl.value, tag.prefix);
      syncNoteComposerUi();
      noteInputEl.focus?.();
      const end = noteInputEl.value.length;
      noteInputEl.setSelectionRange?.(end, end);
    });
    el?.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (disposed || isImeComposing(ev)) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        requestExpand(false, 'toggle');
      }
    });
  }

  noteInputEl?.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (disposed || isImeComposing(ev)) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (ev.repeat) return;
      submitQuickNote();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      requestExpand(false, 'toggle');
    }
  });

  noteSaveBtn?.addEventListener('click', () => {
    submitQuickNote();
  });

  pauseBtn?.addEventListener('click', () => {
    if (disposed || togglingPause || stopping) return;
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

  stopBtn.addEventListener('click', () => {
    if (disposed || stopping) return;
    const reqGen = meetingGen;
    stopping = true;
    syncControls();
    syncPauseUi();
    syncNoteComposerUi();
    void invokeBridge(() => bridge.pillStop()).catch(() => {
      if (disposed || reqGen !== meetingGen) return;
      stopping = false;
      syncControls();
      syncPauseUi();
      syncNoteComposerUi();
    });
  });

  detachBtn.addEventListener('click', () => {
    if (disposed || detaching || stopping) return;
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

  macSettingsBtn?.addEventListener('click', () => {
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

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener?.('pagehide', dispose);
    window.removeEventListener?.('beforeunload', dispose);
    const pending = unsubscribers.splice(0);
    for (const unsub of pending) {
      try {
        unsub();
      } catch {
        // Best-effort teardown so remaining unsubscribers still run.
      }
    }
  };

  window.addEventListener?.('pagehide', dispose);
  window.addEventListener?.('beforeunload', dispose);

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
  try {
    const maybeUnsubFocus: unknown = bridge.onPillFocusNote?.(() => {
      if (disposed || stopping) return;
      requestExpand(true, 'input');
    });
    registerUnsubscriber(maybeUnsubFocus);
  } catch {
    // Keep pillInit() running even if focus listener registration throws.
  }
  void invokeBridge(() => bridge.pillInit())
    .catch(() => null)
    .then((state) => {
      if (disposed || hasReceivedUpdate) return;
      render(state);
    });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  bootPillUi();
}
