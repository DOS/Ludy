// SPDX-License-Identifier: AGPL-3.0-only
// Typed browser wrapper around window.ludyWorkspace exposed by Ludy Desktop's sandboxed preload.
// Safe no-op outside Electron; enforces strict route, count, and Notetaker state validation.

export type NotetakerPhase =
  | 'idle'
  | 'consent'
  | 'preparing'
  | 'recording'
  | 'paused'
  | 'uploading';

export interface NotetakerState {
  readonly phase: NotetakerPhase;
  readonly elapsedMs: number;
  readonly pendingRecordings: number;
  readonly meetingsEnabled: boolean;
  readonly reconnectNeeded: boolean;
  readonly canRecord: boolean;
  readonly desktopSignedIn: boolean;
  readonly quickAddAvailable: boolean;
  readonly retryingRecordings: boolean;
  readonly orgMismatch: boolean;
}

export interface DesktopNotificationOptions {
  readonly body?: string;
  readonly tag?: string;
  readonly route?: string;
}

export interface LudyWorkspaceBridge {
  readonly hasInsetTitleBar?: boolean;
  readonly oauthRedirectUri?: string;
  readonly setBadgeCount: (count: number) => void;
  readonly showNotification: (title: string, options?: DesktopNotificationOptions) => void;
  readonly onNavigateRoute: (callback: (route: string) => void) => () => void;
  readonly getNotetakerState?: () => Promise<unknown>;
  readonly onNotetakerState?: (callback: (state: unknown) => void) => () => void;
  readonly openRecordConsent?: () => Promise<boolean>;
  readonly pauseRecording?: () => Promise<boolean>;
  readonly resumeRecording?: () => Promise<boolean>;
  readonly stopRecording?: () => Promise<boolean>;
  readonly openQuickAdd?: () => Promise<boolean>;
  readonly openSettings?: () => Promise<boolean>;
  readonly retryPendingRecordings?: () => Promise<boolean>;
}

declare global {
  interface Window {
    ludyWorkspace?: LudyWorkspaceBridge;
  }
}

export const DEFAULT_NOTETAKER_STATE: NotetakerState = Object.freeze({
  phase: 'idle',
  elapsedMs: 0,
  pendingRecordings: 0,
  meetingsEnabled: false,
  reconnectNeeded: false,
  canRecord: false,
  desktopSignedIn: false,
  quickAddAvailable: false,
  retryingRecordings: false,
  orgMismatch: false,
});

const MAX_BADGE_COUNT = 9999;
const MAX_ROUTE_LENGTH = 256;
const MAX_NOTIFICATION_TEXT_LENGTH = 256;
const MAX_NOTIFICATION_TAG_LENGTH = 128;
const MAX_ELAPSED_MS = 86_400_000;
const MAX_PENDING_RECORDINGS = 9999;

const ALLOWED_PHASES = new Set<NotetakerPhase>([
  'idle',
  'consent',
  'preparing',
  'recording',
  'paused',
  'uploading',
]);

const UNSAFE_ROUTE_CHAR_RE = /[\p{Cc}\p{Cf}\s\u2028\u2029\p{DI}\u2800]/u;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ENCODED_TRAVERSAL_OR_SEP_RE = /%(?:2f|5c|2e)/i;

const NOOP_UNSUBSCRIBE = () => undefined;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === null || proto === Object.prototype;
  } catch {
    return false;
  }
}

function readOwn(obj: Record<string, unknown>, key: string): unknown {
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function clampNonNegativeInt(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(max, Math.floor(value));
}

function hasTraversalSegment(candidate: string): boolean {
  const pathOnly = candidate.split(/[?#]/, 1)[0] ?? '';
  if (pathOnly.includes('..') || pathOnly.includes('\\') || pathOnly.includes('//')) return true;
  for (const segment of pathOnly.split('/')) {
    if (segment === '.' || segment === '..') return true;
  }
  return false;
}

/** Validates a same-origin relative route matching Ludy Desktop's preload and main-process guards. */
export function isSafeWorkspaceRoute(route: unknown): route is string {
  if (typeof route !== 'string') return false;
  if (route.length === 0 || route.length > MAX_ROUTE_LENGTH) return false;
  if (!route.startsWith('/') || route.startsWith('//')) return false;
  if (route.includes('\\') || route.includes('..') || route.includes('//')) return false;
  if (UNSAFE_ROUTE_CHAR_RE.test(route) || LONE_SURROGATE_RE.test(route)) return false;
  if (ENCODED_TRAVERSAL_OR_SEP_RE.test(route)) return false;
  if (hasTraversalSegment(route)) return false;

  let decoded = route;
  for (let pass = 0; pass < 3; pass += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return false;
    }
    if (next === decoded) break;
    decoded = next;
    if (!decoded.startsWith('/') || decoded.startsWith('//')) return false;
    if (decoded.includes('\\') || decoded.includes('..') || decoded.includes('//')) return false;
    if (UNSAFE_ROUTE_CHAR_RE.test(decoded) || LONE_SURROGATE_RE.test(decoded)) return false;
    if (ENCODED_TRAVERSAL_OR_SEP_RE.test(decoded)) return false;
    if (hasTraversalSegment(decoded)) return false;
    if (pass === 2) {
      try {
        if (decodeURIComponent(decoded) !== decoded) return false;
      } catch {
        return false;
      }
    }
  }

  try {
    const parsed = new URL(route, 'https://ludy.invalid');
    if (parsed.origin !== 'https://ludy.invalid') return false;
    if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) return false;
  } catch {
    return false;
  }

  return true;
}

export function sanitizeNotetakerState(raw: unknown): NotetakerState | null {
  if (!isPlainObject(raw)) return null;
  const rawPhase = readOwn(raw, 'phase');
  const phase: NotetakerPhase =
    typeof rawPhase === 'string' && ALLOWED_PHASES.has(rawPhase as NotetakerPhase)
      ? (rawPhase as NotetakerPhase)
      : 'idle';
  return Object.freeze({
    phase,
    elapsedMs: clampNonNegativeInt(readOwn(raw, 'elapsedMs'), MAX_ELAPSED_MS),
    pendingRecordings: clampNonNegativeInt(readOwn(raw, 'pendingRecordings'), MAX_PENDING_RECORDINGS),
    meetingsEnabled: readOwn(raw, 'meetingsEnabled') === true,
    reconnectNeeded: readOwn(raw, 'reconnectNeeded') === true,
    canRecord: readOwn(raw, 'canRecord') === true,
    desktopSignedIn: readOwn(raw, 'desktopSignedIn') === true,
    quickAddAvailable: readOwn(raw, 'quickAddAvailable') === true,
    retryingRecordings: readOwn(raw, 'retryingRecordings') === true,
    orgMismatch: readOwn(raw, 'orgMismatch') === true,
  });
}

function truncateText(value: string, max: number): string {
  return value.trim().slice(0, max);
}

/** Returns the Ludy Desktop workspace bridge when running inside Electron, else null. */
export function getLudyWorkspaceBridge(): LudyWorkspaceBridge | null {
  if (typeof window === 'undefined') return null;
  let candidate: LudyWorkspaceBridge | undefined;
  try {
    candidate = window.ludyWorkspace;
  } catch {
    return null;
  }
  if (!candidate || typeof candidate !== 'object') return null;
  if (
    typeof candidate.setBadgeCount !== 'function' ||
    typeof candidate.showNotification !== 'function' ||
    typeof candidate.onNavigateRoute !== 'function'
  ) {
    return null;
  }
  return candidate;
}

export function isLudyDesktop(): boolean {
  return getLudyWorkspaceBridge() !== null;
}

/** Returns true only on macOS Ludy Desktop where the frameless hiddenInset title bar merges into GlobalTopBar. */
export function hasDesktopInsetTitleBar(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.ludyWorkspace?.hasInsetTitleBar === true;
  } catch {
    return false;
  }
}

export function hasDesktopNotetakerBridge(): boolean {
  const bridge = getLudyWorkspaceBridge();
  return (
    bridge !== null &&
    typeof bridge.getNotetakerState === 'function' &&
    typeof bridge.onNotetakerState === 'function'
  );
}

export function setDesktopBadgeCount(count: number): void {
  const bridge = getLudyWorkspaceBridge();
  if (!bridge) return;
  if (typeof count !== 'number' || !Number.isFinite(count)) return;
  const clamped = Math.max(0, Math.min(MAX_BADGE_COUNT, Math.floor(count)));
  try {
    bridge.setBadgeCount(clamped === 0 ? 0 : clamped);
  } catch {
    // Ignore bridge failures inside sandboxed environments.
  }
}

export function showDesktopNotification(title: string, options?: DesktopNotificationOptions): void {
  const bridge = getLudyWorkspaceBridge();
  if (!bridge || typeof title !== 'string') return;
  const safeTitle = truncateText(title, MAX_NOTIFICATION_TEXT_LENGTH);
  if (safeTitle.length === 0) return;

  const safeOptions: { body?: string; tag?: string; route?: string } = {};
  if (options && typeof options === 'object') {
    if (typeof options.body === 'string') {
      const safeBody = truncateText(options.body, MAX_NOTIFICATION_TEXT_LENGTH);
      if (safeBody.length > 0) safeOptions.body = safeBody;
    }
    if (typeof options.tag === 'string') {
      const safeTag = truncateText(options.tag, MAX_NOTIFICATION_TAG_LENGTH);
      if (safeTag.length > 0) safeOptions.tag = safeTag;
    }
    if (options.route !== undefined && isSafeWorkspaceRoute(options.route)) {
      safeOptions.route = options.route;
    }
  }

  try {
    bridge.showNotification(safeTitle, safeOptions);
  } catch {
    // Ignore notification bridge errors.
  }
}

export function onDesktopNavigateRoute(callback: (route: string) => void): () => void {
  const bridge = getLudyWorkspaceBridge();
  if (!bridge) return NOOP_UNSUBSCRIBE;
  try {
    return bridge.onNavigateRoute((route) => {
      if (isSafeWorkspaceRoute(route)) {
        callback(route);
      }
    });
  } catch {
    return NOOP_UNSUBSCRIBE;
  }
}

export async function getDesktopNotetakerState(): Promise<NotetakerState | null> {
  const bridge = getLudyWorkspaceBridge();
  if (!bridge || typeof bridge.getNotetakerState !== 'function') return null;
  try {
    return sanitizeNotetakerState(await bridge.getNotetakerState());
  } catch {
    return null;
  }
}

export function onDesktopNotetakerState(callback: (state: NotetakerState) => void): () => void {
  const bridge = getLudyWorkspaceBridge();
  if (!bridge || typeof bridge.onNotetakerState !== 'function') return NOOP_UNSUBSCRIBE;
  try {
    return bridge.onNotetakerState((rawState) => {
      const safe = sanitizeNotetakerState(rawState);
      if (safe) callback(safe);
    });
  } catch {
    return NOOP_UNSUBSCRIBE;
  }
}

type NotetakerActionKey =
  | 'openRecordConsent'
  | 'pauseRecording'
  | 'resumeRecording'
  | 'stopRecording'
  | 'openQuickAdd'
  | 'openSettings'
  | 'retryPendingRecordings';

async function invokeAction(key: NotetakerActionKey): Promise<boolean> {
  const bridge = getLudyWorkspaceBridge();
  const fn = bridge?.[key];
  if (typeof fn !== 'function') return false;
  try {
    return (await fn.call(bridge)) === true;
  } catch {
    return false;
  }
}

export const desktopNotetakerActions = Object.freeze({
  openRecordConsent: (): Promise<boolean> => invokeAction('openRecordConsent'),
  pauseRecording: (): Promise<boolean> => invokeAction('pauseRecording'),
  resumeRecording: (): Promise<boolean> => invokeAction('resumeRecording'),
  stopRecording: (): Promise<boolean> => invokeAction('stopRecording'),
  openQuickAdd: (): Promise<boolean> => invokeAction('openQuickAdd'),
  openSettings: (): Promise<boolean> => invokeAction('openSettings'),
  retryPendingRecordings: (): Promise<boolean> => invokeAction('retryPendingRecordings'),
});

// Shared subscription store so multiple mounted controls share a single preload IPC listener.
let cachedState: NotetakerState | null = null;
let cachedBridgeRef: LudyWorkspaceBridge | null = null;
let unsubscribeBridge: (() => void) | null = null;
let initialFetchSeq = 0;
const stateListeners = new Set<() => void>();

function notifyStateListeners(): void {
  for (const listener of Array.from(stateListeners)) {
    try {
      listener();
    } catch {
      // Isolate throwing React subscriber callbacks.
    }
  }
}

function detachSharedBridge(): void {
  if (typeof unsubscribeBridge === 'function') {
    unsubscribeBridge();
  }
  unsubscribeBridge = null;
  cachedBridgeRef = null;
}

export function getCachedDesktopNotetakerState(): NotetakerState | null {
  const bridge = getLudyWorkspaceBridge();
  if (!bridge) return null;
  if (cachedBridgeRef !== bridge) return null;
  return cachedState;
}

export function subscribeDesktopNotetakerState(listener: () => void): () => void {
  const bridge = getLudyWorkspaceBridge();
  if (!bridge || typeof bridge.onNotetakerState !== 'function') return NOOP_UNSUBSCRIBE;

  if (cachedBridgeRef !== bridge) {
    detachSharedBridge();
    cachedBridgeRef = bridge;
    cachedState = null;
  }

  stateListeners.add(listener);

  if (!unsubscribeBridge) {
    const seq = ++initialFetchSeq;
    let receivedPush = false;
    unsubscribeBridge = onDesktopNotetakerState((next) => {
      if (getLudyWorkspaceBridge() !== bridge) return;
      receivedPush = true;
      cachedState = next;
      notifyStateListeners();
    });
    void getDesktopNotetakerState().then((initial) => {
      if (seq !== initialFetchSeq || getLudyWorkspaceBridge() !== bridge) return;
      if (initial !== null && !receivedPush) {
        cachedState = initial;
        notifyStateListeners();
      }
    });
  }

  return () => {
    stateListeners.delete(listener);
    if (stateListeners.size === 0) {
      initialFetchSeq += 1;
      detachSharedBridge();
    }
  };
}

/** Test-only helper to clear cached bridge state between test cases. */
export function __resetDesktopBridgeForTest(): void {
  initialFetchSeq += 1;
  stateListeners.clear();
  detachSharedBridge();
  cachedState = null;
}
