// SPDX-License-Identifier: AGPL-3.0-only
// Recording indicator pill DOM controller (ludy-desktop://ui/pill.html). Always visible and unclosable while recording.

export interface PillViewPayload {
  meetingId: string;
  title: string;
  elapsedMs: number;
  warning: string | null;
  eventTitle?: string | null;
  eventDetached?: boolean;
  macAudioSettingsAvailable?: boolean;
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

export const PILL_STOP_LABEL = 'Dừng ghi';
export const PILL_STOPPING_LABEL = 'Đang dừng...';
export const PILL_DETACH_LABEL = 'Không phải cuộc họp này';
export const PILL_DETACHING_LABEL = 'Đang gỡ...';
export const PILL_DETACHED_TEXT = 'Đã gỡ sự kiện lịch';
export const PILL_DETACH_FAILED_TEXT = 'Chưa gỡ được, thử lại';
export const PILL_BOOKMARK_LABEL = 'Đánh dấu';
export const PILL_NOTE_SAVE_LABEL = 'Lưu';
export const PILL_NOTE_SAVING_LABEL = 'Đang lưu...';
export const PILL_NOTE_FAILED_TEXT = 'Chưa lưu được ghi chú, thử lại sau.';

export function formatPillClock(elapsedMs: number): string {
  const total = Math.floor(Math.max(0, elapsedMs) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

export function bootPillUi(): void {
  const bridge = (window as unknown as {
    ludyDesktopBridge?: {
      pillInit(): Promise<PillViewPayload | null>;
      pillStop(): Promise<void>;
      pillDetachEvent(): Promise<{ ok: boolean }>;
      pillBookmark?: () => Promise<PillNoteResponse>;
      pillQuickNote?: (text: string, elapsedSeconds?: number) => Promise<PillNoteResponse>;
      pillSetExpanded?: (expanded: boolean) => Promise<{ ok: boolean; expanded: boolean }>;
      openMacAudioSettings?: () => Promise<void>;
      onPillUpdate(cb: (state: PillViewPayload) => void): () => void;
    };
  }).ludyDesktopBridge;
  if (!bridge) return;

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
  const noteInputEl = document.getElementById('pill-note-input') as HTMLInputElement | null;
  const noteSaveBtn = document.getElementById('pill-note-save') as HTMLButtonElement | null;
  const noteStatusEl = document.getElementById('pill-note-status');

  let stopping = false;
  let detaching = false;
  let bookmarking = false;
  let savingNote = false;
  let notesExpanded = false;
  let pendingExpandTarget: boolean | null = null;
  let lastElapsedMs = 0;
  let capturedNoteSeconds: number | null = null;

  const currentElapsedSeconds = (): number => Math.floor(Math.max(0, lastElapsedMs) / 1000);

  const renderNoteCount = (count: number) => {
    if (!notesCountEl) return;
    if (count > 0) {
      notesCountEl.textContent = String(count);
      notesCountEl.classList.remove('hidden');
    } else {
      notesCountEl.textContent = '';
      notesCountEl.classList.add('hidden');
    }
  };

  const renderNoteStatus = (status: string | null | undefined, isError = false) => {
    if (!noteStatusEl) return;
    if (status) {
      noteStatusEl.textContent = status;
      noteStatusEl.classList.remove('hidden');
      if (isError) noteStatusEl.classList.add('is-error');
      else noteStatusEl.classList.remove('is-error');
    } else {
      noteStatusEl.textContent = '';
      noteStatusEl.classList.add('hidden');
      noteStatusEl.classList.remove('is-error');
    }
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
      if (focusTarget === 'input') noteInputEl?.focus?.();
    } else {
      capturedNoteSeconds = null;
      if (focusTarget === 'toggle') noteToggleBtn?.focus?.();
    }
  };

  const render = (state: PillViewPayload | null) => {
    if (!state) return;
    lastElapsedMs = state.elapsedMs;
    const titleText = state.title || 'Đang ghi cuộc họp';
    titleEl.textContent = titleText;
    titleEl.setAttribute?.('title', titleText);
    clockEl.textContent = formatPillClock(state.elapsedMs);
    if (state.warning) {
      warningEl.textContent = state.warning;
      warningEl.classList.remove('hidden');
    } else {
      warningEl.classList.add('hidden');
    }
    if (macSettingsBtn) {
      if (state.warning && state.macAudioSettingsAvailable) {
        macSettingsBtn.classList.remove('hidden');
      } else {
        macSettingsBtn.classList.add('hidden');
      }
    }
    renderNoteCount(state.notesCount ?? 0);
    const serverExpanded = state.notesExpanded === true;
    if (pendingExpandTarget === null && serverExpanded !== notesExpanded) {
      setExpandedUi(serverExpanded, 'none');
    }
    renderNoteStatus(state.noteStatus ?? null, state.noteStatusError === true);
    if (state.eventTitle) {
      eventRow.classList.remove('hidden');
      eventTitleEl.textContent = state.eventTitle;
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
          detachBtn.disabled = false;
          detachBtn.textContent = PILL_DETACH_LABEL;
        }
        // Keep a failure message across the elapsed-time updates until the next try.
      }
    } else {
      eventRow.classList.add('hidden');
      eventRow.classList.remove('detached');
    }
  };

  const submitQuickNote = () => {
    if (!noteInputEl || !bridge.pillQuickNote || savingNote || stopping) return;
    const text = noteInputEl.value.trim();
    if (!text) return;
    const elapsedSeconds = capturedNoteSeconds ?? currentElapsedSeconds();
    savingNote = true;
    if (noteSaveBtn) {
      noteSaveBtn.disabled = true;
      noteSaveBtn.textContent = PILL_NOTE_SAVING_LABEL;
    }
    noteInputEl.disabled = true;
    void bridge
      .pillQuickNote(text, elapsedSeconds)
      .catch((): PillNoteResponse => ({ ok: false, statusText: PILL_NOTE_FAILED_TEXT }))
      .then((res) => {
        savingNote = false;
        noteInputEl.disabled = false;
        if (noteSaveBtn) {
          noteSaveBtn.disabled = false;
          noteSaveBtn.textContent = PILL_NOTE_SAVE_LABEL;
        }
        if (typeof res.notesCount === 'number') renderNoteCount(res.notesCount);
        if (res.statusText) renderNoteStatus(res.statusText, !res.ok);
        if (res.ok || res.queued) {
          noteInputEl.value = '';
          capturedNoteSeconds = null;
        }
        if (notesExpanded) noteInputEl.focus?.();
      });
  };

  bookmarkBtn?.addEventListener('click', () => {
    if (!bridge.pillBookmark || bookmarking || stopping) return;
    bookmarking = true;
    bookmarkBtn.disabled = true;
    void bridge
      .pillBookmark()
      .catch((): PillNoteResponse => ({ ok: false, statusText: PILL_NOTE_FAILED_TEXT }))
      .then((res) => {
        bookmarking = false;
        bookmarkBtn.disabled = false;
        if (typeof res.notesCount === 'number') renderNoteCount(res.notesCount);
        if (res.statusText) renderNoteStatus(res.statusText, !res.ok);
      });
  });

  const requestExpand = (next: boolean, focusTarget: 'input' | 'toggle') => {
    pendingExpandTarget = next;
    setExpandedUi(next, focusTarget);
    void bridge
      .pillSetExpanded?.(next)
      .catch(() => undefined)
      .finally(() => {
        if (pendingExpandTarget === next) pendingExpandTarget = null;
      });
  };

  noteToggleBtn?.addEventListener('click', () => {
    if (stopping) return;
    const next = !notesExpanded;
    requestExpand(next, next ? 'input' : 'toggle');
  });

  noteInputEl?.addEventListener('input', () => {
    if (noteInputEl.value.trim().length > 0 && capturedNoteSeconds === null) {
      capturedNoteSeconds = currentElapsedSeconds();
    } else if (noteInputEl.value.trim().length === 0) {
      capturedNoteSeconds = null;
    }
  });

  noteInputEl?.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submitQuickNote();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      requestExpand(false, 'toggle');
    }
  });

  noteSaveBtn?.addEventListener('click', () => {
    submitQuickNote();
  });

  stopBtn.addEventListener('click', () => {
    if (stopping) return;
    stopping = true;
    stopBtn.disabled = true;
    stopBtn.textContent = PILL_STOPPING_LABEL;
    void bridge.pillStop().catch(() => {
      stopping = false;
      stopBtn.disabled = false;
      stopBtn.textContent = PILL_STOP_LABEL;
    });
  });

  detachBtn.addEventListener('click', () => {
    if (detaching) return;
    detaching = true;
    detachBtn.disabled = true;
    detachBtn.textContent = PILL_DETACHING_LABEL;
    detachStatus.textContent = '';
    void bridge
      .pillDetachEvent()
      .catch(() => ({ ok: false }))
      .then((res) => {
        detaching = false;
        if (res.ok) {
          eventTitleEl.textContent = '';
          eventRow.classList.add('detached');
          detachBtn.classList.add('hidden');
          detachBtn.textContent = PILL_DETACH_LABEL;
          detachStatus.textContent = PILL_DETACHED_TEXT;
        } else {
          detachBtn.disabled = false;
          detachBtn.textContent = PILL_DETACH_LABEL;
          detachStatus.textContent = PILL_DETACH_FAILED_TEXT;
        }
      });
  });

  macSettingsBtn?.addEventListener('click', () => {
    void bridge.openMacAudioSettings?.();
  });

  bridge.onPillUpdate(render);
  void bridge.pillInit().then(render);
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  bootPillUi();
}
