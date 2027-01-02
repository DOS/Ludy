// SPDX-License-Identifier: AGPL-3.0-only
// Sandboxed CommonJS preload for Ludy Desktop's workspace window.
// Runs with contextIsolation: true and sandbox: true; uses only require('electron')
// and exposes a frozen IPC bridge with strict bounds, route checks, and listener caps.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const CHANNEL_SET_BADGE_COUNT = 'workspace-set-badge-count';
const CHANNEL_SHOW_NOTIFICATION = 'workspace-show-notification';
const CHANNEL_NAVIGATE_ROUTE = 'workspace-navigate-route';
const CHANNEL_NAVIGATE_LISTENER_STATE = 'workspace-navigate-listener-state';
const CHANNEL_NOTETAKER_GET_STATE = 'workspace-notetaker-get-state';
const CHANNEL_NOTETAKER_STATE = 'workspace-notetaker-state';
const CHANNEL_NOTETAKER_ACTION = 'workspace-notetaker-action';
const DESKTOP_OAUTH_REDIRECT_URI = 'vn.ludy.desktop://oauth-login/callback';
const HAS_INSET_TITLE_BAR =
  typeof process !== 'undefined' && process !== null && process.platform === 'darwin';

const MAX_BADGE_COUNT = 9999;
const MAX_RAW_NOTIFICATION_INPUT = 4096;
const MAX_NOTIFICATION_TITLE_CODE_POINTS = 256;
const MAX_NOTIFICATION_BODY_CODE_POINTS = 256;
const MAX_NOTIFICATION_TAG_CODE_POINTS = 128;
const MAX_NOTIFICATION_ROUTE_LENGTH = 256;
const MAX_NAVIGATE_LISTENERS = 16;
const MAX_NOTETAKER_LISTENERS = 16;
const MAX_NOTETAKER_ELAPSED_MS = 86_400_000;
const MAX_NOTETAKER_PENDING_RECORDINGS = 9999;

const ALLOWED_NOTETAKER_PHASES = new Set([
  'idle',
  'consent',
  'preparing',
  'recording',
  'paused',
  'uploading',
]);
const ALLOWED_NOTETAKER_ACTIONS = new Set([
  'openRecordConsent',
  'pauseRecording',
  'resumeRecording',
  'stopRecording',
  'openQuickAdd',
  'openSettings',
  'retryPendingRecordings',
]);

const UNSAFE_NOTIFICATION_TEXT_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const UNSAFE_ROUTE_CHAR_RE = /[\p{Cc}\p{Cf}\s\u2028\u2029\p{DI}\u2800]/u;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ENCODED_TRAVERSAL_OR_SEP_RE = /%(?:2f|5c|2e)/i;

const NOOP_UNSUBSCRIBE = Object.freeze(() => {});

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === null || proto === Object.prototype || Object.getPrototypeOf(proto) === null;
  } catch {
    return false;
  }
}

function readOwnString(obj, key) {
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    const value = obj[key];
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

function readOwnProperty(obj, key) {
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function clampNonNegativeInt(value, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(max, Math.floor(value));
}

function sanitizeNotetakerState(raw) {
  if (!isPlainObject(raw)) return null;
  const rawPhase = readOwnProperty(raw, 'phase');
  const phase = typeof rawPhase === 'string' && ALLOWED_NOTETAKER_PHASES.has(rawPhase) ? rawPhase : 'idle';
  return Object.freeze({
    phase,
    elapsedMs: clampNonNegativeInt(readOwnProperty(raw, 'elapsedMs'), MAX_NOTETAKER_ELAPSED_MS),
    pendingRecordings: clampNonNegativeInt(
      readOwnProperty(raw, 'pendingRecordings'),
      MAX_NOTETAKER_PENDING_RECORDINGS,
    ),
    meetingsEnabled: readOwnProperty(raw, 'meetingsEnabled') === true,
    reconnectNeeded: readOwnProperty(raw, 'reconnectNeeded') === true,
    canRecord: readOwnProperty(raw, 'canRecord') === true,
    desktopSignedIn: readOwnProperty(raw, 'desktopSignedIn') === true,
    quickAddAvailable: readOwnProperty(raw, 'quickAddAvailable') === true,
    retryingRecordings: readOwnProperty(raw, 'retryingRecordings') === true,
    orgMismatch: readOwnProperty(raw, 'orgMismatch') === true,
  });
}

function sanitizeNotificationText(value, maxCodePoints) {
  if (typeof value !== 'string') return '';
  const bounded =
    value.length > MAX_RAW_NOTIFICATION_INPUT ? value.slice(0, MAX_RAW_NOTIFICATION_INPUT) : value;
  const cleaned = bounded
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(UNSAFE_NOTIFICATION_TEXT_RE, '')
    .trim();
  if (cleaned.length === 0) return '';
  let result = '';
  let count = 0;
  for (const cp of cleaned) {
    if (count >= maxCodePoints) break;
    result += cp;
    count += 1;
  }
  return result.trimEnd();
}

function hasTraversalSegment(candidate) {
  const pathOnly = candidate.split(/[?#]/, 1)[0] ?? '';
  if (pathOnly.includes('..') || pathOnly.includes('\\') || pathOnly.includes('//')) return true;
  const segments = pathOnly.split('/');
  for (const segment of segments) {
    if (segment === '.' || segment === '..') return true;
  }
  return false;
}

function isSafeRoute(route) {
  if (typeof route !== 'string') return false;
  if (route.length === 0 || route.length > MAX_NOTIFICATION_ROUTE_LENGTH) return false;
  if (!route.startsWith('/') || route.startsWith('//')) return false;
  if (route.includes('\\') || route.includes('..') || route.includes('//')) return false;
  if (UNSAFE_ROUTE_CHAR_RE.test(route) || LONE_SURROGATE_RE.test(route)) return false;
  if (ENCODED_TRAVERSAL_OR_SEP_RE.test(route)) return false;
  if (hasTraversalSegment(route)) return false;

  let decoded = route;
  for (let pass = 0; pass < 3; pass += 1) {
    let next;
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

const navigateEntries = new Set();
let navigateIpcAttached = false;
const notetakerEntries = new Set();
let notetakerIpcAttached = false;

function dispatchNavigateRoute(_event, route) {
  if (!isSafeRoute(route)) return;
  const snapshot = Array.from(navigateEntries);
  for (const entry of snapshot) {
    if (entry.removed) continue;
    try {
      entry.callback(route);
    } catch {
      // Isolate throwing callbacks so remaining subscribers still receive navigation events.
    }
  }
}

function detachNavigateIpcIfEmpty() {
  if (navigateEntries.size === 0 && navigateIpcAttached) {
    navigateIpcAttached = false;
    ipcRenderer.removeListener(CHANNEL_NAVIGATE_ROUTE, dispatchNavigateRoute);
    ipcRenderer.send(CHANNEL_NAVIGATE_LISTENER_STATE, false);
  }
}

function dispatchNotetakerState(_event, rawState) {
  const safeState = sanitizeNotetakerState(rawState);
  if (!safeState) return;
  const snapshot = Array.from(notetakerEntries);
  for (const entry of snapshot) {
    if (entry.removed) continue;
    try {
      entry.callback(safeState);
    } catch {
      // Isolate throwing callbacks so remaining subscribers still receive Notetaker updates.
    }
  }
}

function detachNotetakerIpcIfEmpty() {
  if (notetakerEntries.size === 0 && notetakerIpcAttached) {
    notetakerIpcAttached = false;
    ipcRenderer.removeListener(CHANNEL_NOTETAKER_STATE, dispatchNotetakerState);
  }
}

function hasTrustedUserActivation() {
  try {
    return (
      typeof navigator !== 'undefined' &&
      navigator !== null &&
      typeof navigator.userActivation === 'object' &&
      navigator.userActivation !== null &&
      navigator.userActivation.isActive === true
    );
  } catch {
    return false;
  }
}

function invokeNotetakerAction(action) {
  if (!ALLOWED_NOTETAKER_ACTIONS.has(action)) {
    return Promise.resolve(false);
  }
  // Resuming a paused recording immediately re-opens capture devices: require real transient user activation.
  if (action === 'resumeRecording' && !hasTrustedUserActivation()) {
    return Promise.resolve(false);
  }
  return ipcRenderer.invoke(CHANNEL_NOTETAKER_ACTION, action).then(
    (result) => result === true,
    () => false,
  );
}

const workspaceApi = Object.freeze({
  hasInsetTitleBar: HAS_INSET_TITLE_BAR,
  oauthRedirectUri: DESKTOP_OAUTH_REDIRECT_URI,
  setBadgeCount: (count) => {
    if (
      typeof count === 'number' &&
      Number.isSafeInteger(count) &&
      count >= 0 &&
      count <= MAX_BADGE_COUNT
    ) {
      const normalized = count === 0 ? 0 : count;
      ipcRenderer.send(CHANNEL_SET_BADGE_COUNT, normalized);
    }
  },
  showNotification: (title, options) => {
    const safeTitle = sanitizeNotificationText(title, MAX_NOTIFICATION_TITLE_CODE_POINTS);
    if (safeTitle.length === 0) return;

    const safeOptions = {};
    if (isPlainObject(options)) {
      const rawBody = readOwnString(options, 'body');
      if (rawBody !== undefined) {
        const safeBody = sanitizeNotificationText(rawBody, MAX_NOTIFICATION_BODY_CODE_POINTS);
        if (safeBody.length > 0) safeOptions.body = safeBody;
      }

      const rawTag = readOwnString(options, 'tag');
      if (rawTag !== undefined) {
        const safeTag = sanitizeNotificationText(rawTag, MAX_NOTIFICATION_TAG_CODE_POINTS);
        if (safeTag.length > 0) safeOptions.tag = safeTag;
      }

      const rawRoute = readOwnString(options, 'route');
      if (rawRoute !== undefined && isSafeRoute(rawRoute)) {
        safeOptions.route = rawRoute;
      }
    }

    ipcRenderer.send(CHANNEL_SHOW_NOTIFICATION, safeTitle, safeOptions);
  },
  onNavigateRoute: (callback) => {
    if (typeof callback !== 'function') {
      return NOOP_UNSUBSCRIBE;
    }
    if (navigateEntries.size >= MAX_NAVIGATE_LISTENERS) {
      return NOOP_UNSUBSCRIBE;
    }

    const entry = { callback, removed: false };
    if (!navigateIpcAttached) {
      ipcRenderer.on(CHANNEL_NAVIGATE_ROUTE, dispatchNavigateRoute);
      navigateIpcAttached = true;
      ipcRenderer.send(CHANNEL_NAVIGATE_LISTENER_STATE, true);
    }
    navigateEntries.add(entry);

    return () => {
      if (entry.removed) return;
      entry.removed = true;
      navigateEntries.delete(entry);
      detachNavigateIpcIfEmpty();
    };
  },
  getNotetakerState: () =>
    ipcRenderer.invoke(CHANNEL_NOTETAKER_GET_STATE).then(
      (rawState) => sanitizeNotetakerState(rawState),
      () => null,
    ),
  onNotetakerState: (callback) => {
    if (typeof callback !== 'function') {
      return NOOP_UNSUBSCRIBE;
    }
    if (notetakerEntries.size >= MAX_NOTETAKER_LISTENERS) {
      return NOOP_UNSUBSCRIBE;
    }

    const entry = { callback, removed: false };
    if (!notetakerIpcAttached) {
      ipcRenderer.on(CHANNEL_NOTETAKER_STATE, dispatchNotetakerState);
      notetakerIpcAttached = true;
    }
    notetakerEntries.add(entry);

    return () => {
      if (entry.removed) return;
      entry.removed = true;
      notetakerEntries.delete(entry);
      detachNotetakerIpcIfEmpty();
    };
  },
  openRecordConsent: () => invokeNotetakerAction('openRecordConsent'),
  pauseRecording: () => invokeNotetakerAction('pauseRecording'),
  resumeRecording: () => invokeNotetakerAction('resumeRecording'),
  stopRecording: () => invokeNotetakerAction('stopRecording'),
  openQuickAdd: () => invokeNotetakerAction('openQuickAdd'),
  openSettings: () => invokeNotetakerAction('openSettings'),
  retryPendingRecordings: () => invokeNotetakerAction('retryPendingRecordings'),
});

contextBridge.exposeInMainWorld('ludyWorkspace', workspaceApi);

