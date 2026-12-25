// SPDX-License-Identifier: AGPL-3.0-only
// Closed Shadow-DOM Floating Capture Bar injected into permitted active call tabs (Meet/Zoom/Teams) during recording (#12817).
// Trust boundary: NEVER receives bearer tokens, API/App URLs, orgId, meetingId, or secrets.
// CSP-safe: builds all DOM nodes via document.createElement + textContent + inline element.style (with optional CSSStyleSheet
// enhancement in try/catch), zero innerHTML, zero external assets, and graceful no-op fallback when scripting/host permission is absent.
import {
  CANONICAL_LIVE_MOMENT_TAGS,
  cleanQuickNoteText,
  LIVE_NOTE_ELAPSED_MAX,
  momentTagLabel,
  type CanonicalLiveMomentTagId,
  type LiveMomentShortcutDigit,
  type LiveNoteQuickTagLang,
} from './live-notes-session.ts';
import { detectActiveMeetingTab, requiredHostOriginForDetected } from './meeting-detect.ts';
import type { LiveNoteSyncState, RecordingState } from './messages.ts';
import type { Strings } from './strings.ts';

export const FLOATING_BAR_HOST_ID = 'ludy-floating-capture-bar-host';

export interface FloatingBarMarkerSpec {
  readonly id: CanonicalLiveMomentTagId;
  readonly label: string;
  readonly shortcutDigit: LiveMomentShortcutDigit;
}

export interface FloatingBarLabels {
  readonly bar: string;
  readonly drag: string;
  readonly collapse: string;
  readonly expand: string;
  readonly notePlaceholder: string;
  readonly noteSave: string;
  readonly pause: string;
  readonly resume: string;
  readonly stop: string;
  readonly saved: string;
  readonly queuedTemplate: string;
  readonly error: string;
  readonly pausedBadge: string;
  readonly markersGroup: string;
}

export interface FloatingBarConfig {
  readonly lang: LiveNoteQuickTagLang;
  readonly paused: boolean;
  readonly elapsedMs: number;
  readonly resumedAt: number | null;
  readonly pendingCount: number;
  readonly syncState: LiveNoteSyncState;
  readonly markers: readonly FloatingBarMarkerSpec[];
  readonly labels: FloatingBarLabels;
}

export interface FloatingBarSyncMessage {
  readonly type: 'floating-bar:sync';
  readonly paused: boolean;
  readonly elapsedMs: number;
  readonly resumedAt: number | null;
  readonly pendingCount: number;
  readonly syncState: LiveNoteSyncState;
  readonly statusText?: string;
}

export type FloatingBarTabAction =
  | { readonly type: 'floating-bar:marker'; readonly tagId: CanonicalLiveMomentTagId; readonly elapsedSeconds?: number }
  | { readonly type: 'floating-bar:note'; readonly text: string; readonly elapsedSeconds?: number }
  | { readonly type: 'floating-bar:pause' }
  | { readonly type: 'floating-bar:resume' }
  | { readonly type: 'floating-bar:stop' }
  | { readonly type: 'floating-bar:sync-request' };

export interface FloatingBarHostApis {
  permissions?: Pick<typeof chrome.permissions, 'contains'>;
  scripting?: {
    executeScript: <Args extends unknown[], Result>(injection: {
      target: { tabId: number };
      func: (...args: Args) => Result;
      args?: Args;
    }) => Promise<Array<{ result?: Result }>>;
  };
  tabs?: {
    sendMessage?: (tabId: number, message: unknown) => Promise<unknown>;
  };
}

const CANONICAL_IDS: ReadonlySet<string> = new Set<CanonicalLiveMomentTagId>([
  'decision',
  'pricing',
  'action',
  'risk',
  'question',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function parseOptionalElapsedSeconds(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(LIVE_NOTE_ELAPSED_MAX, Math.floor(value));
}

/** Validates an untrusted `floating-bar:*` message from an active recording tab before acting in background.ts. */
export function parseFloatingBarMessage(raw: unknown): FloatingBarTabAction | null {
  if (!isPlainRecord(raw)) return null;
  const msgType = readOwn(raw, 'type');
  if (msgType === 'floating-bar:pause') return { type: 'floating-bar:pause' };
  if (msgType === 'floating-bar:resume') return { type: 'floating-bar:resume' };
  if (msgType === 'floating-bar:stop') return { type: 'floating-bar:stop' };
  if (msgType === 'floating-bar:sync-request') return { type: 'floating-bar:sync-request' };
  if (msgType === 'floating-bar:marker') {
    const tagId = readOwn(raw, 'tagId');
    if (typeof tagId !== 'string' || !CANONICAL_IDS.has(tagId)) return null;
    const elapsedSeconds = parseOptionalElapsedSeconds(readOwn(raw, 'elapsedSeconds'));
    return {
      type: 'floating-bar:marker',
      tagId: tagId as CanonicalLiveMomentTagId,
      ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}),
    };
  }
  if (msgType === 'floating-bar:note') {
    const rawText = readOwn(raw, 'text');
    if (typeof rawText !== 'string') return null;
    const text = cleanQuickNoteText(rawText);
    if (!text) return null;
    const elapsedSeconds = parseOptionalElapsedSeconds(readOwn(raw, 'elapsedSeconds'));
    return {
      type: 'floating-bar:note',
      text,
      ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}),
    };
  }
  return null;
}

/** Builds a strictly secret-free floating bar config payload (zero tokens, URLs, orgId, or meetingId). */
export function buildFloatingBarConfig(input: {
  recording: Pick<RecordingState, 'paused' | 'elapsedMs' | 'resumedAt' | 'startedAt'>;
  lang: LiveNoteQuickTagLang;
  strings: Strings;
  pendingCount: number;
  syncState?: LiveNoteSyncState;
}): FloatingBarConfig {
  const paused = input.recording.paused === true;
  const elapsedMs =
    typeof input.recording.elapsedMs === 'number' && Number.isFinite(input.recording.elapsedMs) && input.recording.elapsedMs >= 0
      ? Math.floor(input.recording.elapsedMs)
      : 0;
  const resumedAt = paused
    ? null
    : typeof input.recording.resumedAt === 'number' && Number.isFinite(input.recording.resumedAt) && input.recording.resumedAt >= 0
      ? Math.floor(input.recording.resumedAt)
      : typeof input.recording.startedAt === 'number' && Number.isFinite(input.recording.startedAt) && input.recording.startedAt >= 0
        ? Math.floor(input.recording.startedAt)
        : Date.now();
  const pendingCount =
    typeof input.pendingCount === 'number' && Number.isFinite(input.pendingCount) && input.pendingCount > 0
      ? Math.floor(input.pendingCount)
      : 0;
  const syncState: LiveNoteSyncState = input.syncState ?? (pendingCount > 0 ? 'queued' : 'idle');
  return {
    lang: input.lang === 'en' ? 'en' : 'vi',
    paused,
    elapsedMs,
    resumedAt,
    pendingCount,
    syncState,
    markers: CANONICAL_LIVE_MOMENT_TAGS.map((tag) => ({
      id: tag.id,
      label: momentTagLabel(tag.id, input.strings),
      shortcutDigit: tag.shortcutDigit,
    })),
    labels: {
      bar: input.strings.floatingBarLabel,
      drag: input.strings.floatingBarDragLabel,
      collapse: input.strings.floatingBarCollapse,
      expand: input.strings.floatingBarExpand,
      notePlaceholder: input.strings.floatingBarNotePlaceholder,
      noteSave: input.strings.floatingBarNoteSave,
      pause: input.strings.floatingBarPause,
      resume: input.strings.floatingBarResume,
      stop: input.strings.floatingBarStop,
      saved: input.strings.floatingBarStatusSaved,
      queuedTemplate: input.strings.floatingBarStatusQueued,
      error: input.strings.floatingBarStatusError,
      pausedBadge: input.strings.pausedBadge,
      markersGroup: input.strings.recQuickTagGroupLabel,
    },
  };
}

/**
 * Self-contained injector executed in the tab's isolated content-script world via `chrome.scripting.executeScript`.
 * MUST reference zero outer module symbols so Function.prototype.toString serialization works cleanly.
 */
export function mountFloatingBarInTab(config: FloatingBarConfig): boolean {
  if (typeof document === 'undefined' || !document.documentElement) return false;

  const HOST_ID = 'ludy-floating-capture-bar-host';
  const CONTROLLER_KEY = Symbol.for('ludy.floatingCaptureBar.v1');
  const MAX_NOTE_LEN = 500;
  const globalBag = globalThis as Record<PropertyKey, unknown>;

  const existingController = globalBag[CONTROLLER_KEY] as { unmount?: () => void } | undefined;
  if (existingController && typeof existingController.unmount === 'function') {
    try {
      existingController.unmount();
    } catch {
      // Continue cleanly to remount.
    }
  }
  const staleHost = document.getElementById(HOST_ID);
  if (staleHost && typeof staleHost.remove === 'function') {
    staleHost.remove();
  }

  let paused = config.paused === true;
  let bankedElapsedMs =
    typeof config.elapsedMs === 'number' && Number.isFinite(config.elapsedMs) && config.elapsedMs >= 0
      ? config.elapsedMs
      : 0;
  let resumedAt =
    !paused && typeof config.resumedAt === 'number' && Number.isFinite(config.resumedAt) && config.resumedAt >= 0
      ? config.resumedAt
      : !paused
        ? Date.now()
        : null;
  let pendingCount =
    typeof config.pendingCount === 'number' && Number.isFinite(config.pendingCount) && config.pendingCount > 0
      ? Math.floor(config.pendingCount)
      : 0;
  let syncState: LiveNoteSyncState = config.syncState ?? (pendingCount > 0 ? 'queued' : 'idle');
  let customStatusText = '';
  let collapsed = false;
  let unmounted = false;

  // Matches LIVE_NOTE_ELAPSED_MAX; kept inline because chrome.scripting.executeScript serializes this function with zero outer refs.
  const MAX_ELAPSED_SECONDS = 3_599_999;

  const currentElapsedMs = (): number => {
    if (paused || resumedAt === null) return bankedElapsedMs;
    return bankedElapsedMs + Math.max(0, Date.now() - resumedAt);
  };

  const currentElapsedSeconds = (): number => Math.min(MAX_ELAPSED_SECONDS, Math.max(0, Math.floor(currentElapsedMs() / 1000)));

  const formatTimer = (ms: number): string => {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n: number) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  };

  const applyStyles = (el: HTMLElement, styles: Record<string, string>): void => {
    for (const [prop, value] of Object.entries(styles)) {
      el.style.setProperty(prop, value);
    }
  };

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.setAttribute('data-ludy-floating-bar', 'true');
  applyStyles(host, {
    position: 'fixed',
    right: '20px',
    bottom: '20px',
    'z-index': '2147483647',
    'pointer-events': 'auto',
    margin: '0',
    padding: '0',
    border: '0',
    background: 'transparent',
  });

  if (typeof host.attachShadow !== 'function') return false;
  const shadow = host.attachShadow({ mode: 'closed' });

  // Optional constructable stylesheet for focus/hover states; wrapped in try/catch so strict page CSP style-src never breaks layout.
  try {
    if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in shadow) {
      const sheet = new CSSStyleSheet();
      if (typeof sheet.replaceSync === 'function') {
        sheet.replaceSync(
          'button:focus-visible,input:focus-visible{outline:2px solid #60a5fa;outline-offset:1px;}' +
            'button:hover:not(:disabled){filter:brightness(1.12);}' +
            'button:active:not(:disabled){transform:translateY(0.5px);}',
        );
        shadow.adoptedStyleSheets = [sheet];
      }
    }
  } catch {
    // Inline styles below provide complete visual styling without stylesheet dependency.
  }

  const root = document.createElement('section');
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', config.labels.bar);
  applyStyles(root, {
    'box-sizing': 'border-box',
    display: 'flex',
    'flex-direction': 'column',
    gap: '8px',
    padding: '8px 10px',
    'border-radius': '12px',
    background: 'rgba(17, 24, 39, 0.94)',
    color: '#f9fafb',
    border: '1px solid rgba(255, 255, 255, 0.14)',
    'box-shadow': '0 10px 28px rgba(0, 0, 0, 0.35)',
    'font-family': 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    'font-size': '12px',
    'line-height': '1.35',
    'max-width': '430px',
    'min-width': '210px',
    'user-select': 'none',
  });

  // Top header row: drag handle, REC/PAUSE dot + timer, sync status badge, Pause/Resume, Stop, Collapse toggle.
  const header = document.createElement('div');
  applyStyles(header, {
    display: 'flex',
    'align-items': 'center',
    gap: '6px',
    'flex-wrap': 'nowrap',
  });

  const dragHandle = document.createElement('button');
  dragHandle.type = 'button';
  dragHandle.setAttribute('data-role', 'drag');
  dragHandle.setAttribute('aria-label', config.labels.drag);
  dragHandle.title = config.labels.drag;
  dragHandle.textContent = '⋮⋮';
  applyStyles(dragHandle, {
    cursor: 'grab',
    background: 'transparent',
    border: '0',
    color: '#9ca3af',
    padding: '2px 4px',
    'font-size': '13px',
    'line-height': '1',
    'border-radius': '4px',
    'flex-shrink': '0',
  });

  const recDot = document.createElement('span');
  recDot.setAttribute('aria-hidden', 'true');
  applyStyles(recDot, {
    width: '8px',
    height: '8px',
    'border-radius': '9999px',
    background: paused ? '#f59e0b' : '#ef4444',
    'flex-shrink': '0',
  });

  const timerEl = document.createElement('span');
  timerEl.setAttribute('data-role', 'timer');
  applyStyles(timerEl, {
    'font-variant-numeric': 'tabular-nums',
    'font-weight': '700',
    'font-size': '12px',
    'letter-spacing': '0.02em',
    color: '#f9fafb',
    'white-space': 'nowrap',
  });

  const syncEl = document.createElement('span');
  syncEl.setAttribute('data-role', 'sync');
  syncEl.setAttribute('role', 'status');
  syncEl.setAttribute('aria-live', 'polite');
  applyStyles(syncEl, {
    'font-size': '11px',
    'font-weight': '600',
    padding: '2px 6px',
    'border-radius': '9999px',
    background: 'rgba(255, 255, 255, 0.08)',
    color: '#d1d5db',
    'white-space': 'nowrap',
    'margin-left': 'auto',
    'font-variant-numeric': 'tabular-nums',
  });

  const makeControlBtn = (label: string, text: string, role: string, bg: string, fg: string): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-role', role);
    btn.setAttribute('aria-label', label);
    btn.title = label;
    btn.textContent = text;
    applyStyles(btn, {
      cursor: 'pointer',
      border: '1px solid rgba(255, 255, 255, 0.16)',
      'border-radius': '6px',
      padding: '3px 7px',
      'min-height': '26px',
      'min-width': '26px',
      background: bg,
      color: fg,
      'font-size': '11.5px',
      'font-weight': '600',
      'line-height': '1.2',
      'flex-shrink': '0',
    });
    return btn;
  };

  const pauseBtn = makeControlBtn(
    paused ? config.labels.resume : config.labels.pause,
    paused ? '▶' : '⏸',
    'pause',
    'rgba(255, 255, 255, 0.12)',
    '#f9fafb',
  );
  const stopBtn = makeControlBtn(config.labels.stop, '■', 'stop', '#dc2626', '#ffffff');
  const collapseBtn = makeControlBtn(config.labels.collapse, '▾', 'collapse', 'transparent', '#d1d5db');
  collapseBtn.setAttribute('aria-expanded', 'true');

  header.append(dragHandle, recDot, timerEl, syncEl, pauseBtn, stopBtn, collapseBtn);

  // Body container (hidden when collapsed): 5 canonical markers + quick-note row.
  const body = document.createElement('div');
  body.setAttribute('data-role', 'body');
  applyStyles(body, {
    display: 'flex',
    'flex-direction': 'column',
    gap: '6px',
  });

  const markersRow = document.createElement('div');
  markersRow.setAttribute('role', 'group');
  markersRow.setAttribute('aria-label', config.labels.markersGroup);
  markersRow.setAttribute('data-role', 'markers');
  applyStyles(markersRow, {
    display: 'flex',
    'flex-wrap': 'wrap',
    gap: '5px',
  });

  const sendRuntimeMessage = (payload: Record<string, unknown>): Promise<unknown> => {
    try {
      const rt = (globalThis as { chrome?: { runtime?: { sendMessage?: (m: unknown) => Promise<unknown> } } }).chrome?.runtime;
      if (rt && typeof rt.sendMessage === 'function') {
        return Promise.resolve(rt.sendMessage(payload)).catch(() => null);
      }
    } catch {
      // Ignore disconnected runtime errors during teardown.
    }
    return Promise.resolve(null);
  };

  const applyReplySync = (rawReply: unknown): void => {
    if (!rawReply || typeof rawReply !== 'object') return;
    const reply = rawReply as Record<string, unknown>;
    if (typeof reply.pendingCount === 'number' && Number.isFinite(reply.pendingCount)) {
      pendingCount = Math.max(0, Math.floor(reply.pendingCount));
    }
    if (reply.ok === true) {
      syncState = reply.status === 'queued' || pendingCount > 0 ? 'queued' : 'saved';
      customStatusText = '';
    } else if (reply.ok === false) {
      syncState = pendingCount > 0 ? 'queued' : 'error';
      customStatusText = '';
    }
    updateSyncUi();
  };

  const triggerMarker = (tagId: CanonicalLiveMomentTagId): void => {
    if (unmounted) return;
    const elapsedSeconds = currentElapsedSeconds();
    void sendRuntimeMessage({ type: 'floating-bar:marker', tagId, elapsedSeconds }).then(applyReplySync);
  };

  const markerButtons: Array<{ id: CanonicalLiveMomentTagId; shortcutDigit: LiveMomentShortcutDigit; el: HTMLButtonElement }> = [];
  for (const marker of config.markers) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-marker', marker.id);
    btn.setAttribute('aria-keyshortcuts', `Alt+${marker.shortcutDigit}`);
    btn.title = `${marker.label} (Alt+${marker.shortcutDigit})`;
    applyStyles(btn, {
      cursor: 'pointer',
      display: 'inline-flex',
      'align-items': 'center',
      gap: '4px',
      padding: '4px 8px',
      'min-height': '28px',
      'border-radius': '9999px',
      border: '1px solid rgba(255, 255, 255, 0.16)',
      background: 'rgba(255, 255, 255, 0.09)',
      color: '#f9fafb',
      'font-size': '11.5px',
      'font-weight': '600',
      'line-height': '1.2',
    });
    const labelSpan = document.createElement('span');
    labelSpan.textContent = marker.label;
    const kbd = document.createElement('span');
    kbd.setAttribute('aria-hidden', 'true');
    kbd.textContent = `A+${marker.shortcutDigit}`;
    applyStyles(kbd, {
      'font-size': '10px',
      'font-weight': '500',
      color: '#9ca3af',
    });
    btn.append(labelSpan, kbd);
    btn.addEventListener('click', () => triggerMarker(marker.id));
    markersRow.append(btn);
    markerButtons.push({ id: marker.id, shortcutDigit: marker.shortcutDigit, el: btn });
  }

  const noteRow = document.createElement('div');
  applyStyles(noteRow, {
    display: 'flex',
    'align-items': 'center',
    gap: '5px',
  });

  const noteInput = document.createElement('input');
  noteInput.type = 'text';
  noteInput.maxLength = MAX_NOTE_LEN;
  noteInput.setAttribute('data-role', 'note-input');
  noteInput.setAttribute('aria-label', config.labels.notePlaceholder);
  noteInput.placeholder = config.labels.notePlaceholder;
  applyStyles(noteInput, {
    flex: '1 1 auto',
    'min-width': '0',
    'min-height': '28px',
    padding: '4px 8px',
    'border-radius': '6px',
    border: '1px solid rgba(255, 255, 255, 0.18)',
    background: 'rgba(255, 255, 255, 0.08)',
    color: '#f9fafb',
    'font-size': '12px',
    'user-select': 'text',
  });

  const noteSaveBtn = makeControlBtn(config.labels.noteSave, config.labels.noteSave, 'note-save', '#2563eb', '#ffffff');

  let noteSubmitting = false;

  const submitQuickNote = (): void => {
    if (unmounted || noteSubmitting) return;
    const text = noteInput.value.trim();
    if (!text) return;
    const elapsedSeconds = currentElapsedSeconds();
    noteSubmitting = true;
    noteSaveBtn.disabled = true;
    void sendRuntimeMessage({ type: 'floating-bar:note', text, elapsedSeconds })
      .then((reply) => {
        if (unmounted) return;
        applyReplySync(reply);
        if (reply && typeof reply === 'object' && (reply as { ok?: unknown }).ok === true) {
          if (noteInput.value.trim() === text) {
            noteInput.value = '';
          }
        }
      })
      .finally(() => {
        noteSubmitting = false;
        if (!unmounted) {
          noteSaveBtn.disabled = false;
        }
      });
  };

  const stopBubble = (ev: Event): void => {
    if (typeof ev.stopPropagation === 'function') {
      ev.stopPropagation();
    }
  };
  noteInput.addEventListener('keydown', (ev: KeyboardEvent) => {
    stopBubble(ev);
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submitQuickNote();
    }
  });
  noteInput.addEventListener('keyup', stopBubble);
  noteInput.addEventListener('keypress', stopBubble);
  noteInput.addEventListener('input', stopBubble);
  noteSaveBtn.addEventListener('click', submitQuickNote);
  noteRow.append(noteInput, noteSaveBtn);

  body.append(markersRow, noteRow);
  root.append(header, body);
  shadow.append(root);
  document.documentElement.append(host);

  const updateTimerUi = (): void => {
    const prefix = paused ? 'PAUSE' : 'REC';
    timerEl.textContent = `${prefix} ${formatTimer(currentElapsedMs())}`;
    recDot.style.setProperty('background', paused ? '#f59e0b' : '#ef4444');
    pauseBtn.textContent = paused ? '▶' : '⏸';
    pauseBtn.setAttribute('aria-label', paused ? config.labels.resume : config.labels.pause);
    pauseBtn.title = paused ? config.labels.resume : config.labels.pause;
  };

  const updateSyncUi = (): void => {
    if (customStatusText) {
      syncEl.textContent = customStatusText;
      syncEl.hidden = false;
      syncEl.style.setProperty('background', syncState === 'error' ? 'rgba(220, 38, 38, 0.28)' : 'rgba(22, 163, 74, 0.24)');
      syncEl.style.setProperty('color', syncState === 'error' ? '#fca5a5' : '#86efac');
      return;
    }
    if (syncState === 'queued' || pendingCount > 0) {
      syncEl.textContent = config.labels.queuedTemplate.replace('{count}', String(Math.max(1, pendingCount)));
      syncEl.hidden = false;
      syncEl.style.setProperty('background', 'rgba(245, 158, 11, 0.25)');
      syncEl.style.setProperty('color', '#fde68a');
    } else if (syncState === 'saved') {
      syncEl.textContent = config.labels.saved;
      syncEl.hidden = false;
      syncEl.style.setProperty('background', 'rgba(22, 163, 74, 0.24)');
      syncEl.style.setProperty('color', '#86efac');
    } else if (syncState === 'error') {
      syncEl.textContent = config.labels.error;
      syncEl.hidden = false;
      syncEl.style.setProperty('background', 'rgba(220, 38, 38, 0.28)');
      syncEl.style.setProperty('color', '#fca5a5');
    } else {
      syncEl.textContent = '';
      syncEl.hidden = true;
    }
  };

  updateTimerUi();
  updateSyncUi();

  pauseBtn.addEventListener('click', () => {
    if (unmounted) return;
    void sendRuntimeMessage({ type: paused ? 'floating-bar:resume' : 'floating-bar:pause' });
  });

  stopBtn.addEventListener('click', () => {
    if (unmounted) return;
    void sendRuntimeMessage({ type: 'floating-bar:stop' });
  });

  collapseBtn.addEventListener('click', () => {
    collapsed = !collapsed;
    body.style.setProperty('display', collapsed ? 'none' : 'flex');
    collapseBtn.textContent = collapsed ? '▸' : '▾';
    collapseBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    const nextLabel = collapsed ? config.labels.expand : config.labels.collapse;
    collapseBtn.setAttribute('aria-label', nextLabel);
    collapseBtn.title = nextLabel;
  });

  // Drag support via Pointer Events, clamped within viewport; cache bar dimensions on pointerdown to avoid layout thrashing.
  let dragging = false;
  let dragOffsetX = 0;
  let dragOffsetY = 0;
  let dragWidth = 320;
  let dragHeight = 80;

  const onPointerMove = (ev: PointerEvent): void => {
    if (!dragging || unmounted) return;
    const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : 720;
    const maxLeft = Math.max(8, vw - Math.max(120, dragWidth) - 8);
    const maxTop = Math.max(8, vh - Math.max(40, dragHeight) - 8);
    const nextLeft = Math.min(maxLeft, Math.max(8, Math.round(ev.clientX - dragOffsetX)));
    const nextTop = Math.min(maxTop, Math.max(8, Math.round(ev.clientY - dragOffsetY)));
    host.style.setProperty('left', `${nextLeft}px`);
    host.style.setProperty('top', `${nextTop}px`);
    host.style.setProperty('right', 'auto');
    host.style.setProperty('bottom', 'auto');
  };

  const onPointerUp = (): void => {
    if (!dragging) return;
    dragging = false;
    dragHandle.style.setProperty('cursor', 'grab');
  };

  dragHandle.addEventListener('pointerdown', (ev: PointerEvent) => {
    if (unmounted) return;
    dragging = true;
    dragHandle.style.setProperty('cursor', 'grabbing');
    const rect =
      typeof host.getBoundingClientRect === 'function'
        ? host.getBoundingClientRect()
        : { left: 0, top: 0, width: 320, height: 80 };
    dragOffsetX = ev.clientX - rect.left;
    dragOffsetY = ev.clientY - rect.top;
    dragWidth = Number.isFinite(rect.width) && rect.width > 0 ? rect.width : 320;
    dragHeight = Number.isFinite(rect.height) && rect.height > 0 ? rect.height : 80;
    if (typeof dragHandle.setPointerCapture === 'function') {
      try {
        dragHandle.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore synthetic events without active pointer ids.
      }
    }
  });

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  }

  // IME-safe Alt+1..5 shortcuts inside the active meeting tab (trusted user events only).
  const onWindowKeyDown = (ev: KeyboardEvent): void => {
    if (unmounted) return;
    if (ev.isTrusted !== true) return;
    if (ev.isComposing || ev.keyCode === 229) return;
    if (!ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    let digit: number | null = null;
    if (typeof ev.code === 'string' && /^Digit[1-5]$/.test(ev.code)) {
      digit = Number(ev.code.charAt(5));
    } else if (typeof ev.key === 'string' && /^[1-5]$/.test(ev.key)) {
      digit = Number(ev.key);
    }
    if (digit === null) return;
    const match = markerButtons.find((item) => item.shortcutDigit === digit);
    if (!match) return;
    ev.preventDefault();
    triggerMarker(match.id);
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onWindowKeyDown);
  }

  const timerInterval = setInterval(() => {
    if (unmounted || !host.isConnected) {
      unmount();
      return;
    }
    if (!paused) updateTimerUi();
  }, 1000);

  const onRuntimeMessage = (raw: unknown): undefined => {
    if (unmounted || !raw || typeof raw !== 'object') return undefined;
    const msg = raw as Record<string, unknown>;
    if (msg.type === 'floating-bar:unmount') {
      unmount();
      return undefined;
    }
    if (msg.type === 'floating-bar:sync') {
      if (typeof msg.paused === 'boolean') paused = msg.paused;
      if (typeof msg.elapsedMs === 'number' && Number.isFinite(msg.elapsedMs) && msg.elapsedMs >= 0) {
        bankedElapsedMs = msg.elapsedMs;
      }
      if (paused) {
        resumedAt = null;
      } else if (typeof msg.resumedAt === 'number' && Number.isFinite(msg.resumedAt) && msg.resumedAt >= 0) {
        resumedAt = msg.resumedAt;
      } else if (resumedAt === null) {
        resumedAt = Date.now();
      }
      if (typeof msg.pendingCount === 'number' && Number.isFinite(msg.pendingCount) && msg.pendingCount >= 0) {
        pendingCount = Math.floor(msg.pendingCount);
      }
      if (
        msg.syncState === 'idle' ||
        msg.syncState === 'saved' ||
        msg.syncState === 'queued' ||
        msg.syncState === 'error'
      ) {
        syncState = msg.syncState;
      }
      customStatusText = typeof msg.statusText === 'string' ? msg.statusText : '';
      updateTimerUi();
      updateSyncUi();
    }
    return undefined;
  };

  const runtimeOnMessage = (
    globalThis as {
      chrome?: {
        runtime?: {
          onMessage?: {
            addListener?: (cb: (msg: unknown) => undefined) => void;
            removeListener?: (cb: (msg: unknown) => undefined) => void;
          };
        };
      };
    }
  ).chrome?.runtime?.onMessage;

  if (runtimeOnMessage && typeof runtimeOnMessage.addListener === 'function') {
    runtimeOnMessage.addListener(onRuntimeMessage);
  }

  const unmount = (): void => {
    if (unmounted) return;
    unmounted = true;
    clearInterval(timerInterval);
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('keydown', onWindowKeyDown);
    }
    if (runtimeOnMessage && typeof runtimeOnMessage.removeListener === 'function') {
      try {
        runtimeOnMessage.removeListener(onRuntimeMessage);
      } catch {
        // Ignore teardown removal errors.
      }
    }
    if (typeof host.remove === 'function') {
      host.remove();
    }
    if (globalBag[CONTROLLER_KEY] === controller) {
      delete globalBag[CONTROLLER_KEY];
    }
  };

  const controller = { unmount };
  globalBag[CONTROLLER_KEY] = controller;
  return true;
}

/** Self-contained fallback unmount injected into the tab when messaging fails. Zero outer references. */
export function unmountFloatingBarInTab(): boolean {
  const HOST_ID = 'ludy-floating-capture-bar-host';
  const CONTROLLER_KEY = Symbol.for('ludy.floatingCaptureBar.v1');
  const globalBag = globalThis as Record<PropertyKey, unknown>;
  const existing = globalBag[CONTROLLER_KEY] as { unmount?: () => void } | undefined;
  if (existing && typeof existing.unmount === 'function') {
    try {
      existing.unmount();
    } catch {
      // Fall through to host DOM removal.
    }
  }
  if (typeof document !== 'undefined') {
    const host = document.getElementById(HOST_ID);
    if (host && typeof host.remove === 'function') {
      host.remove();
    }
  }
  return true;
}

/** Checks optional `scripting` + matching pinned call-host permission before injecting the Closed Shadow-DOM bar. */
export async function mountFloatingBarIfPermitted(
  tabId: number | null | undefined,
  tabUrl: string | null | undefined,
  config: FloatingBarConfig,
  apis: FloatingBarHostApis | null | undefined,
): Promise<boolean> {
  if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 0) return false;
  if (typeof tabUrl !== 'string' || !tabUrl) return false;
  if (!apis || typeof apis !== 'object') return false;
  const detected = detectActiveMeetingTab({ url: tabUrl });
  if (!detected) return false;
  const requiredOrigin = requiredHostOriginForDetected(detected);
  if (!requiredOrigin) return false;
  const permissionsApi = apis.permissions;
  const scriptingApi = apis.scripting;
  if (
    !permissionsApi ||
    typeof permissionsApi.contains !== 'function' ||
    !scriptingApi ||
    typeof scriptingApi.executeScript !== 'function'
  ) {
    return false;
  }
  let hasScripting = false;
  let hasOrigin = false;
  try {
    [hasScripting, hasOrigin] = await Promise.all([
      Promise.resolve(permissionsApi.contains({ permissions: ['scripting'] })).catch(() => false),
      Promise.resolve(permissionsApi.contains({ origins: [requiredOrigin] })).catch(() => false),
    ]);
  } catch {
    return false;
  }
  if (hasScripting !== true || hasOrigin !== true) return false;

  try {
    const results = await scriptingApi.executeScript({
      target: { tabId },
      func: mountFloatingBarInTab,
      args: [config],
    });
    return Array.isArray(results) && results.some((entry) => entry?.result === true);
  } catch {
    return false;
  }
}

/** Sends a state sync message to an active floating capture bar with zero console errors on closed tabs. */
export async function syncFloatingBarInTab(
  tabId: number | null | undefined,
  message: FloatingBarSyncMessage,
  apis: FloatingBarHostApis | null | undefined,
): Promise<boolean> {
  if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 0) return false;
  const sendMessage = apis?.tabs?.sendMessage;
  if (typeof sendMessage !== 'function') return false;
  try {
    await sendMessage(tabId, message);
    return true;
  } catch {
    return false;
  }
}

/** Unmounts the floating capture bar cleanly via tab messaging, falling back to executeScript when permitted. */
export async function unmountFloatingBarFromTab(
  tabId: number | null | undefined,
  apis: FloatingBarHostApis | null | undefined,
): Promise<void> {
  if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 0 || !apis) return;
  const sendMessage = apis.tabs?.sendMessage;
  if (typeof sendMessage === 'function') {
    const messaged = await Promise.resolve(sendMessage(tabId, { type: 'floating-bar:unmount' })).then(
      () => true,
      () => false,
    );
    if (messaged) return;
  }
  const permissionsApi = apis.permissions;
  const scriptingApi = apis.scripting;
  if (
    !permissionsApi ||
    typeof permissionsApi.contains !== 'function' ||
    !scriptingApi ||
    typeof scriptingApi.executeScript !== 'function'
  ) {
    return;
  }
  const hasScripting = await Promise.resolve(permissionsApi.contains({ permissions: ['scripting'] })).catch(() => false);
  if (hasScripting !== true) return;
  await Promise.resolve(
    scriptingApi.executeScript({
      target: { tabId },
      func: unmountFloatingBarInTab,
      args: [],
    }),
  ).catch(() => undefined);
}
