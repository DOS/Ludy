// SPDX-License-Identifier: AGPL-3.0-only
// Closed Shadow-DOM pre-record prompt injected into permitted active call tabs (Meet/Zoom/Teams)
// when not currently recording (#13814).
// Trust boundary: NEVER receives bearer tokens, API/App URLs, orgId, meetingId, or secrets.
// NEVER starts recording directly: "Start recording" only asks the background worker to open the
// extension popup so the user completes the normal consentful capture flow.
// CSP-safe: builds all DOM nodes via document.createElement + textContent + inline element.style
// (with optional CSSStyleSheet enhancement in try/catch), zero innerHTML, zero external assets.
import {
  detectActiveMeetingTab,
  meetingPlatformLabel,
  requiredHostOriginForDetected,
  type DetectedMeeting,
} from './meeting-detect.ts';
import type { Strings } from './strings.ts';

export const PRE_RECORD_PROMPT_HOST_ID = 'ludy-pre-record-prompt-host';
export const PRE_RECORD_PROMPT_ENABLED_KEY = 'ludy-extension-pre-record-prompt';
export const PRE_RECORD_DISMISSED_KEY = 'ludy-extension-pre-record-dismissed';
export const PRE_RECORD_PROMPTED_TABS_KEY = 'ludy-extension-pre-record-prompted-tabs';
const MAX_DISMISSED_ENTRIES = 64;
const MAX_PROMPTED_TABS = 64;
const MAX_CALL_KEY_LEN = 512;

export interface PreRecordPromptLabels {
  readonly promptLabel: string;
  readonly title: string;
  readonly body: string;
  readonly start: string;
  readonly dismiss: string;
  readonly close: string;
  readonly openFallback: string;
}

export interface PreRecordPromptConfig {
  readonly callKey: string;
  readonly mountId?: string;
  readonly labels: PreRecordPromptLabels;
}

export type PreRecordPromptTabAction =
  | { readonly type: 'pre-record-prompt:dismiss' }
  | { readonly type: 'pre-record-prompt:open-popup' };

export interface PreRecordPromptHostApis {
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

interface StorageGetter {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
}

interface StorageSetter {
  set(items: Record<string, unknown>): Promise<void>;
}

interface SessionLike {
  get?: (keys?: string | string[] | null) => Promise<Record<string, unknown>>;
  set?: (items: Record<string, unknown>) => Promise<void>;
}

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

/** Reads the user preference for auto-prompting on detected calls. Defaults to true unless explicitly false. */
export function readPreRecordPromptEnabled(raw: unknown): boolean {
  return raw !== false;
}

export async function loadPreRecordPromptEnabled(area: StorageGetter | null | undefined): Promise<boolean> {
  if (!area || typeof area.get !== 'function') return true;
  try {
    const stored = await area.get(PRE_RECORD_PROMPT_ENABLED_KEY);
    if (!isPlainRecord(stored)) return true;
    return readPreRecordPromptEnabled(readOwn(stored, PRE_RECORD_PROMPT_ENABLED_KEY));
  } catch {
    return true;
  }
}

export async function savePreRecordPromptEnabled(area: StorageSetter | null | undefined, enabled: boolean): Promise<void> {
  if (!area || typeof area.set !== 'function') return;
  await area.set({ [PRE_RECORD_PROMPT_ENABLED_KEY]: enabled === true });
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

const TEAMS_MEETING_THREAD_RE = /19:meeting_[a-z0-9_-]+(?:@thread\.[a-z0-9_-]+)?/i;

function extractStableTeamsThreadId(parsed: URL): string | null {
  const raw = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Keep raw URL components when percent-encoding is malformed.
  }
  const match = TEAMS_MEETING_THREAD_RE.exec(decoded);
  return match ? match[0]!.toLowerCase() : null;
}

/**
 * Builds a bounded, deterministic key identifying one call session on a tab (no raw query/hash/secrets).
 * For Teams URLs without a numeric roomCode, hashes the stable `19:meeting_...` thread ID when present
 * so pre-join -> in-call transitions keep the same dismissal key; otherwise hashes `search + hash`.
 */
export function preRecordCallSessionKey(detected: DetectedMeeting, rawUrl?: string | null): string {
  let identity = detected.roomCode ?? detected.url;
  if (detected.roomCode === null && typeof rawUrl === 'string' && rawUrl.length > 0) {
    try {
      const parsed = new URL(rawUrl);
      if (detected.platform === 'teams') {
        const threadId = extractStableTeamsThreadId(parsed);
        if (threadId) {
          identity = `thread#${fnv1aHex(threadId)}`;
        } else {
          const extra = `${parsed.search}${parsed.hash}`;
          if (extra.length > 0) {
            identity = `${detected.url}#${fnv1aHex(extra)}`;
          }
        }
      } else {
        const extra = `${parsed.search}${parsed.hash}`;
        if (extra.length > 0) {
          identity = `${detected.url}#${fnv1aHex(extra)}`;
        }
      }
    } catch {
      // Fall back to clean detected URL.
    }
  }
  const raw = `${detected.platform}:${identity}`;
  return raw.length > MAX_CALL_KEY_LEN ? raw.slice(0, MAX_CALL_KEY_LEN) : raw;
}

export function readPromptedTabIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.length > MAX_PROMPTED_TABS ? out.slice(out.length - MAX_PROMPTED_TABS) : out;
}

export async function loadPromptedTabIds(
  sessionArea: SessionLike | null | undefined,
  fallbackSet: Set<number>,
): Promise<number[]> {
  const merged = new Set<number>(fallbackSet);
  if (sessionArea && typeof sessionArea.get === 'function') {
    try {
      const bag = await sessionArea.get(PRE_RECORD_PROMPTED_TABS_KEY);
      if (isPlainRecord(bag)) {
        for (const id of readPromptedTabIds(readOwn(bag, PRE_RECORD_PROMPTED_TABS_KEY))) {
          merged.add(id);
        }
      }
    } catch {
      // Keep fallback IDs.
    }
  }
  return [...merged];
}

export async function persistPromptedTabIds(
  sessionArea: SessionLike | null | undefined,
  fallbackSet: Set<number>,
): Promise<void> {
  while (fallbackSet.size > MAX_PROMPTED_TABS) {
    const first = fallbackSet.values().next().value;
    if (typeof first !== 'number') break;
    fallbackSet.delete(first);
  }
  if (!sessionArea || typeof sessionArea.set !== 'function') return;
  try {
    await sessionArea.set({ [PRE_RECORD_PROMPTED_TABS_KEY]: [...fallbackSet] });
  } catch {
    // Fallback set stays authoritative for this worker lifetime.
  }
}

export async function recordPromptedTabId(
  sessionArea: SessionLike | null | undefined,
  tabId: number,
  fallbackSet: Set<number>,
): Promise<void> {
  if (sessionArea && typeof sessionArea.get === 'function') {
    try {
      const bag = await sessionArea.get(PRE_RECORD_PROMPTED_TABS_KEY);
      if (isPlainRecord(bag)) {
        for (const id of readPromptedTabIds(readOwn(bag, PRE_RECORD_PROMPTED_TABS_KEY))) {
          fallbackSet.add(id);
        }
      }
    } catch {
      // Continue with in-memory set.
    }
  }
  fallbackSet.delete(tabId);
  fallbackSet.add(tabId);
  await persistPromptedTabIds(sessionArea, fallbackSet);
}

export async function removePromptedTabIds(
  sessionArea: SessionLike | null | undefined,
  tabIds: readonly number[] | undefined,
  fallbackSet: Set<number>,
): Promise<void> {
  if (tabIds === undefined) {
    fallbackSet.clear();
    await persistPromptedTabIds(sessionArea, fallbackSet);
    return;
  }
  if (sessionArea && typeof sessionArea.get === 'function') {
    try {
      const bag = await sessionArea.get(PRE_RECORD_PROMPTED_TABS_KEY);
      if (isPlainRecord(bag)) {
        for (const id of readPromptedTabIds(readOwn(bag, PRE_RECORD_PROMPTED_TABS_KEY))) {
          fallbackSet.add(id);
        }
      }
    } catch {
      // Continue with in-memory set.
    }
  }
  for (const id of tabIds) fallbackSet.delete(id);
  await persistPromptedTabIds(sessionArea, fallbackSet);
}

export function dismissedRecordKey(tabId: number, callKey: string): string {
  return `${tabId}\u0000${callKey}`;
}

export function readDismissedEntries(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || item.length === 0 || item.length > MAX_CALL_KEY_LEN + 24) continue;
    if (!item.includes('\u0000') || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.length > MAX_DISMISSED_ENTRIES ? out.slice(out.length - MAX_DISMISSED_ENTRIES) : out;
}

function trimSet(set: Set<string>): void {
  while (set.size > MAX_DISMISSED_ENTRIES) {
    const first = set.values().next().value;
    if (typeof first !== 'string') break;
    set.delete(first);
  }
}

export async function isPreRecordPromptDismissed(
  sessionArea: SessionLike | null | undefined,
  tabId: number,
  callKey: string,
  fallbackSet: Set<string>,
): Promise<boolean> {
  const entry = dismissedRecordKey(tabId, callKey);
  if (fallbackSet.has(entry)) return true;
  if (!sessionArea || typeof sessionArea.get !== 'function') return false;
  try {
    const bag = await sessionArea.get(PRE_RECORD_DISMISSED_KEY);
    if (!isPlainRecord(bag)) return false;
    const entries = readDismissedEntries(readOwn(bag, PRE_RECORD_DISMISSED_KEY));
    return entries.includes(entry);
  } catch {
    return fallbackSet.has(entry);
  }
}

export async function markPreRecordPromptDismissed(
  sessionArea: SessionLike | null | undefined,
  tabId: number,
  callKey: string,
  fallbackSet: Set<string>,
): Promise<void> {
  const entry = dismissedRecordKey(tabId, callKey);
  fallbackSet.delete(entry);
  fallbackSet.add(entry);
  trimSet(fallbackSet);
  if (!sessionArea || typeof sessionArea.get !== 'function' || typeof sessionArea.set !== 'function') return;
  try {
    const bag = await sessionArea.get(PRE_RECORD_DISMISSED_KEY);
    const existing = isPlainRecord(bag) ? readDismissedEntries(readOwn(bag, PRE_RECORD_DISMISSED_KEY)) : [];
    const next = existing.filter((item) => item !== entry);
    next.push(entry);
    const bounded = next.length > MAX_DISMISSED_ENTRIES ? next.slice(next.length - MAX_DISMISSED_ENTRIES) : next;
    await sessionArea.set({ [PRE_RECORD_DISMISSED_KEY]: bounded });
  } catch {
    // Fallback set already holds the dismissal for this worker lifetime.
  }
}

export async function clearPreRecordPromptDismissedForTab(
  sessionArea: SessionLike | null | undefined,
  tabId: number,
  fallbackSet: Set<string>,
): Promise<void> {
  const prefix = `${tabId}\u0000`;
  for (const key of fallbackSet) {
    if (key.startsWith(prefix)) fallbackSet.delete(key);
  }
  if (!sessionArea || typeof sessionArea.get !== 'function' || typeof sessionArea.set !== 'function') return;
  try {
    const bag = await sessionArea.get(PRE_RECORD_DISMISSED_KEY);
    const existing = isPlainRecord(bag) ? readDismissedEntries(readOwn(bag, PRE_RECORD_DISMISSED_KEY)) : [];
    const next = existing.filter((item) => !item.startsWith(prefix));
    if (next.length !== existing.length) {
      await sessionArea.set({ [PRE_RECORD_DISMISSED_KEY]: next });
    }
  } catch {
    // Ignore transient storage errors during tab cleanup.
  }
}

/** Validates an untrusted `pre-record-prompt:*` message from an active call tab before acting in background.ts. */
export function parsePreRecordPromptMessage(raw: unknown): PreRecordPromptTabAction | null {
  if (!isPlainRecord(raw)) return null;
  const msgType = readOwn(raw, 'type');
  if (msgType === 'pre-record-prompt:dismiss') return { type: 'pre-record-prompt:dismiss' };
  if (msgType === 'pre-record-prompt:open-popup') return { type: 'pre-record-prompt:open-popup' };
  return null;
}

/** Builds a strictly secret-free pre-record prompt payload (zero tokens, API/App URLs, orgId, or meetingId). */
export function buildPreRecordPromptConfig(input: {
  detected: DetectedMeeting;
  strings: Strings;
  rawUrl?: string | null;
  mountId?: string;
}): PreRecordPromptConfig {
  const platformLabel = meetingPlatformLabel(input.detected.platform);
  return {
    callKey: preRecordCallSessionKey(input.detected, input.rawUrl),
    ...(typeof input.mountId === 'string' && input.mountId.length > 0 ? { mountId: input.mountId } : {}),
    labels: {
      promptLabel: input.strings.preRecordPromptLabel,
      title: input.strings.preRecordPromptTitle.replace('{platform}', platformLabel),
      body: input.strings.preRecordPromptBody,
      start: input.strings.preRecordPromptStart,
      dismiss: input.strings.preRecordPromptDismiss,
      close: input.strings.preRecordPromptClose,
      openFallback: input.strings.preRecordPromptOpenFallback,
    },
  };
}

/**
 * Self-contained injector executed in the tab's isolated content-script world via `chrome.scripting.executeScript`.
 * MUST reference zero outer module symbols so Function.prototype.toString serialization works cleanly.
 */
export function mountPreRecordPromptInTab(config: PreRecordPromptConfig): boolean {
  if (typeof document === 'undefined' || !document.documentElement) return false;

  const HOST_ID = 'ludy-pre-record-prompt-host';
  const CONTROLLER_KEY = Symbol.for('ludy.preRecordPrompt.v1');
  const globalBag = globalThis as Record<PropertyKey, unknown>;

  const existingHost = document.getElementById(HOST_ID);
  const existingController = globalBag[CONTROLLER_KEY] as
    | { callKey?: string; mountId?: string; unmount?: () => void }
    | undefined;
  if (existingController && existingController.callKey === config.callKey && existingHost?.isConnected) {
    return true;
  }
  if (existingController && typeof existingController.unmount === 'function') {
    try {
      existingController.unmount();
    } catch {
      // Continue cleanly to remount.
    }
  }
  if (existingHost && typeof existingHost.remove === 'function') {
    existingHost.remove();
  }

  let unmounted = false;
  let busy = false;

  const applyStyles = (el: HTMLElement, styles: Record<string, string>): void => {
    for (const [prop, value] of Object.entries(styles)) {
      el.style.setProperty(prop, value);
    }
  };

  const sendRuntimeMessage = (payload: unknown): Promise<unknown> => {
    const runtimeSend = (
      globalThis as {
        chrome?: { runtime?: { sendMessage?: (msg: unknown) => Promise<unknown> } };
      }
    ).chrome?.runtime?.sendMessage;
    if (typeof runtimeSend !== 'function') return Promise.resolve(undefined);
    try {
      return Promise.resolve(runtimeSend(payload)).catch(() => undefined);
    } catch {
      return Promise.resolve(undefined);
    }
  };

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.setAttribute('data-ludy-pre-record-prompt', 'true');
  applyStyles(host, {
    position: 'fixed',
    top: '16px',
    right: '16px',
    'z-index': '2147483646',
    'pointer-events': 'auto',
    margin: '0',
    padding: '0',
    border: '0',
    background: 'transparent',
  });

  if (typeof host.attachShadow !== 'function') return false;
  const shadow = host.attachShadow({ mode: 'closed' });

  // Optional constructable stylesheet for focus/hover states; wrapped in try/catch for strict CSP resilience.
  try {
    if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in shadow) {
      const sheet = new CSSStyleSheet();
      if (typeof sheet.replaceSync === 'function') {
        sheet.replaceSync(
          'button:focus-visible{outline:2px solid #a78bfa;outline-offset:2px;}' +
            'button:hover:not(:disabled){filter:brightness(1.08);}' +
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
  root.setAttribute('aria-label', config.labels.promptLabel);
  applyStyles(root, {
    'box-sizing': 'border-box',
    display: 'flex',
    'flex-direction': 'column',
    gap: '8px',
    padding: '12px 14px',
    'border-radius': '12px',
    background: 'rgba(17, 24, 39, 0.96)',
    color: '#f9fafb',
    border: '1px solid rgba(255, 255, 255, 0.14)',
    'box-shadow': '0 12px 32px rgba(0, 0, 0, 0.36)',
    'font-family': 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    'font-size': '13px',
    'line-height': '1.4',
    width: '300px',
    'max-width': 'calc(100vw - 32px)',
  });

  const header = document.createElement('div');
  applyStyles(header, {
    display: 'flex',
    'align-items': 'flex-start',
    gap: '8px',
  });

  const dot = document.createElement('span');
  dot.setAttribute('aria-hidden', 'true');
  applyStyles(dot, {
    width: '8px',
    height: '8px',
    'margin-top': '5px',
    'border-radius': '9999px',
    background: '#22c55e',
    'flex-shrink': '0',
  });

  const titleEl = document.createElement('strong');
  titleEl.setAttribute('data-role', 'title');
  titleEl.textContent = config.labels.title;
  applyStyles(titleEl, {
    'font-size': '13px',
    'font-weight': '600',
    color: '#f9fafb',
    flex: '1',
    margin: '0',
  });

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.setAttribute('data-role', 'close');
  closeBtn.setAttribute('aria-label', config.labels.close);
  closeBtn.title = config.labels.close;
  closeBtn.textContent = '×';
  applyStyles(closeBtn, {
    cursor: 'pointer',
    background: 'transparent',
    border: '0',
    color: '#9ca3af',
    'font-size': '16px',
    'line-height': '1',
    padding: '0 4px',
    'min-width': '24px',
    'min-height': '24px',
    'border-radius': '4px',
    'flex-shrink': '0',
  });

  header.append(dot, titleEl, closeBtn);

  const bodyEl = document.createElement('p');
  bodyEl.setAttribute('data-role', 'body');
  bodyEl.textContent = config.labels.body;
  applyStyles(bodyEl, {
    margin: '0',
    'font-size': '12px',
    color: '#d1d5db',
    'line-height': '1.4',
  });

  const statusEl = document.createElement('p');
  statusEl.setAttribute('data-role', 'status');
  statusEl.setAttribute('role', 'status');
  statusEl.setAttribute('aria-live', 'polite');
  statusEl.hidden = true;
  applyStyles(statusEl, {
    margin: '0',
    'font-size': '11.5px',
    color: '#fde68a',
    'line-height': '1.35',
  });

  const actions = document.createElement('div');
  applyStyles(actions, {
    display: 'flex',
    'align-items': 'center',
    gap: '8px',
    'flex-wrap': 'wrap',
  });

  const startBtn = document.createElement('button');
  startBtn.type = 'button';
  startBtn.setAttribute('data-role', 'start');
  startBtn.textContent = config.labels.start;
  applyStyles(startBtn, {
    cursor: 'pointer',
    background: '#7c3aed',
    color: '#ffffff',
    border: '1px solid #8b5cf6',
    'border-radius': '8px',
    padding: '6px 12px',
    'min-height': '32px',
    'font-size': '12px',
    'font-weight': '600',
    'line-height': '1.2',
  });

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.setAttribute('data-role', 'dismiss');
  dismissBtn.textContent = config.labels.dismiss;
  applyStyles(dismissBtn, {
    cursor: 'pointer',
    background: 'rgba(255, 255, 255, 0.08)',
    color: '#e5e7eb',
    border: '1px solid rgba(255, 255, 255, 0.16)',
    'border-radius': '8px',
    padding: '6px 10px',
    'min-height': '32px',
    'font-size': '12px',
    'font-weight': '500',
    'line-height': '1.2',
  });

  actions.append(startBtn, dismissBtn);
  root.append(header, bodyEl, statusEl, actions);
  shadow.append(root);
  document.documentElement.append(host);

  const onDismiss = (): void => {
    if (unmounted) return;
    unmount();
    void sendRuntimeMessage({ type: 'pre-record-prompt:dismiss' });
  };

  const onStart = (): void => {
    if (unmounted || busy) return;
    busy = true;
    startBtn.disabled = true;
    void sendRuntimeMessage({ type: 'pre-record-prompt:open-popup' }).then((reply) => {
      if (unmounted) return;
      busy = false;
      startBtn.disabled = false;
      const replyObj = typeof reply === 'object' && reply !== null ? (reply as { opened?: unknown; code?: unknown }) : null;
      if (replyObj?.opened === true || replyObj?.code === 'UNAUTHORIZED') {
        unmount();
        return;
      }
      statusEl.textContent = config.labels.openFallback;
      statusEl.hidden = false;
    });
  };

  const onRootKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      onDismiss();
    }
  };

  closeBtn.addEventListener('click', onDismiss);
  dismissBtn.addEventListener('click', onDismiss);
  startBtn.addEventListener('click', onStart);
  root.addEventListener('keydown', onRootKeyDown);

  const mountId = typeof config.mountId === 'string' ? config.mountId : '';
  const onRuntimeMessage = (raw: unknown): undefined => {
    if (unmounted || !raw || typeof raw !== 'object') return undefined;
    const msg = raw as Record<string, unknown>;
    if (msg.type === 'pre-record-prompt:unmount') {
      if (typeof msg.callKey === 'string' && msg.callKey !== config.callKey) return undefined;
      if (typeof msg.mountId === 'string' && msg.mountId !== mountId) return undefined;
      unmount();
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

  const controller = { callKey: config.callKey, mountId, unmount };
  globalBag[CONTROLLER_KEY] = controller;
  return true;
}

/** Self-contained fallback unmount injected into the tab when messaging fails. Zero outer references. */
export function unmountPreRecordPromptInTab(expectedCallKey?: string, expectedMountId?: string): boolean {
  const HOST_ID = 'ludy-pre-record-prompt-host';
  const CONTROLLER_KEY = Symbol.for('ludy.preRecordPrompt.v1');
  const globalBag = globalThis as Record<PropertyKey, unknown>;
  const existing = globalBag[CONTROLLER_KEY] as { callKey?: string; mountId?: string; unmount?: () => void } | undefined;
  if (typeof expectedCallKey === 'string' && existing && existing.callKey !== expectedCallKey) {
    return true;
  }
  if (typeof expectedMountId === 'string' && existing && existing.mountId !== expectedMountId) {
    return true;
  }
  if (existing && typeof existing.unmount === 'function') {
    try {
      existing.unmount();
    } catch {
      // Fall through to host DOM removal.
    }
  }
  if (typeof expectedCallKey !== 'string' && typeof expectedMountId !== 'string' && typeof document !== 'undefined') {
    const host = document.getElementById(HOST_ID);
    if (host && typeof host.remove === 'function') {
      host.remove();
    }
  }
  return true;
}

/** Checks optional `scripting` + matching pinned call-host permission before injecting the Closed Shadow-DOM prompt. */
export async function mountPreRecordPromptIfPermitted(
  tabId: number | null | undefined,
  tabUrl: string | null | undefined,
  config: PreRecordPromptConfig,
  apis: PreRecordPromptHostApis | null | undefined,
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
      func: mountPreRecordPromptInTab,
      args: [config],
    });
    return Array.isArray(results) && results.some((entry) => entry?.result === true);
  } catch {
    return false;
  }
}

/** Unmounts the pre-record prompt cleanly via tab messaging, falling back to executeScript when permitted. */
export async function unmountPreRecordPromptFromTab(
  tabId: number | null | undefined,
  apis: PreRecordPromptHostApis | null | undefined,
  expectedCallKey?: string,
  expectedMountId?: string,
): Promise<void> {
  if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 0 || !apis) return;
  const sendMessage = apis.tabs?.sendMessage;
  if (typeof sendMessage === 'function') {
    const payload = {
      type: 'pre-record-prompt:unmount',
      ...(typeof expectedCallKey === 'string' ? { callKey: expectedCallKey } : {}),
      ...(typeof expectedMountId === 'string' ? { mountId: expectedMountId } : {}),
    };
    const messaged = await Promise.resolve(sendMessage(tabId, payload)).then(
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
  const args: [expectedCallKey?: string, expectedMountId?: string] =
    typeof expectedMountId === 'string'
      ? [expectedCallKey, expectedMountId]
      : typeof expectedCallKey === 'string'
        ? [expectedCallKey]
        : [];
  await Promise.resolve(
    scriptingApi.executeScript({
      target: { tabId },
      func: unmountPreRecordPromptInTab,
      args,
    }),
  ).catch(() => undefined);
}
