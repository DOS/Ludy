// SPDX-License-Identifier: AGPL-3.0-only
// Concurrency guards for the extension popup: keeps latest-wins async renders,
// defers mount side effects (like recording timers) until after DOM commit, and drops
// stale clipboard-copy completions across notice language toggles or re-renders.

export interface RenderPass {
  isCurrent: () => boolean;
  onMount: Array<() => void>;
}

interface PopupConcurrency {
  runRender: (
    clearActiveTimers: () => void,
    build: (pass: RenderPass) => Promise<(() => void) | null>,
  ) => Promise<boolean>;
  invalidateNoticeOp: () => void;
  runNoticeCopy: (
    writeClipboard: () => Promise<void>,
    onResult: (copied: boolean) => void,
  ) => Promise<boolean>;
}

/** Coordinates popup render passes and notice-copy operations against stale async completions. */
export function createPopupConcurrency(): PopupConcurrency {
  let renderSeq = 0;
  let commitSeq = 0;
  let noticeOpSeq = 0;

  return {
    async runRender(clearActiveTimers, build) {
      const seq = ++renderSeq;
      clearActiveTimers();
      const onMount: Array<() => void> = [];
      const isCurrent = () => seq === renderSeq;
      const commit = await build({ isCurrent, onMount });
      if (!commit || !isCurrent()) return false;
      commitSeq += 1;
      try {
        commit();
        if (!isCurrent()) return false;
        for (const run of onMount) {
          if (!isCurrent()) return false;
          run();
        }
      } catch (err) {
        if (isCurrent()) clearActiveTimers();
        throw err;
      }
      return isCurrent();
    },

    invalidateNoticeOp() {
      noticeOpSeq += 1;
    },

    async runNoticeCopy(writeClipboard, onResult) {
      const seq = renderSeq;
      const committed = commitSeq;
      const op = ++noticeOpSeq;
      let copied = false;
      try {
        await writeClipboard();
        copied = true;
      } catch {
        copied = false;
      }
      if (seq !== renderSeq || committed !== commitSeq || op !== noticeOpSeq) return false;
      onResult(copied);
      return true;
    },
  };
}

export interface ActiveTabPermissionApi {
  contains?: ((query: { permissions: string[] }) => Promise<boolean>) | undefined;
}

export type RemovedPermissionsInput =
  | readonly string[]
  | { permissions?: readonly string[] | undefined }
  | null
  | undefined;

export interface ActiveTabTracker {
  captureBaseline: (permissions: ActiveTabPermissionApi | null | undefined) => Promise<void>;
  onMeetingsEnabled: (granted: boolean) => void;
  onWebClipperToggled: (enable: boolean, granted: boolean) => boolean;
  onPermissionsRemoved: (
    removed: RemovedPermissionsInput,
    permissions: ActiveTabPermissionApi | null | undefined,
  ) => Promise<void>;
  onCaptureSucceeded: () => void;
  isJustGranted: () => boolean;
}

async function safeContainsActiveTab(
  permissions: ActiveTabPermissionApi | null | undefined,
): Promise<boolean> {
  try {
    if (!permissions || typeof permissions.contains !== 'function') return false;
    return (await permissions.contains({ permissions: ['activeTab'] })) === true;
  } catch {
    return false;
  }
}

function mayRemoveActiveTab(removed: unknown): boolean {
  try {
    if (Array.isArray(removed)) return removed.includes('activeTab');
    if (typeof removed === 'object' && removed !== null && 'permissions' in removed) {
      const perms = (removed as { permissions?: unknown }).permissions;
      if (Array.isArray(perms)) return perms.includes('activeTab');
    }
    return true;
  } catch {
    return true;
  }
}

/**
 * Tracks whether `activeTab` was already held when this popup opened (and never revoked since) vs.
 * granted or re-granted mid-popup by enabling meetings or Web Clipper before a toolbar click activated it.
 */
export function createActiveTabTracker(): ActiveTabTracker {
  let baselinePromise: Promise<void> | null = null;
  let baselineSeq = 0;
  let activatedForPopup: boolean | null = null;
  let justGranted = false;
  let stateSeq = 0;

  const captureBaseline = async (permissions: ActiveTabPermissionApi | null | undefined): Promise<void> => {
    if (activatedForPopup !== null) return;
    if (!baselinePromise || baselineSeq !== stateSeq) {
      const seq = ++stateSeq;
      baselineSeq = seq;
      const pending = safeContainsActiveTab(permissions)
        .then((held) => {
          if (seq === stateSeq && activatedForPopup === null) {
            activatedForPopup = held;
          }
        })
        .finally(() => {
          if (baselinePromise === pending) baselinePromise = null;
        });
      baselinePromise = pending;
    }
    const activePromise = baselinePromise;
    await activePromise;
  };

  return {
    captureBaseline,

    onMeetingsEnabled(granted) {
      if (!granted) return;
      stateSeq += 1;
      if (activatedForPopup === null) activatedForPopup = false;
      if (!activatedForPopup) justGranted = true;
    },

    onWebClipperToggled(enable, granted) {
      if (!enable || !granted) {
        justGranted = false;
        return false;
      }
      stateSeq += 1;
      if (activatedForPopup === null) activatedForPopup = false;
      justGranted = !activatedForPopup;
      return justGranted;
    },

    async onPermissionsRemoved(removed, permissions) {
      if (!mayRemoveActiveTab(removed)) return;
      const seq = ++stateSeq;
      const stillHeld = await safeContainsActiveTab(permissions);
      if (seq !== stateSeq) return;
      if (!stillHeld) {
        activatedForPopup = false;
        justGranted = false;
      }
    },

    onCaptureSucceeded() {
      stateSeq += 1;
      activatedForPopup = true;
      justGranted = false;
    },

    isJustGranted() {
      return justGranted;
    },
  };
}

export interface ActiveAccountScope {
  appAddress: string;
  apiAddress: string;
  orgId: string | null;
  tokenId: string | null;
}

/**
 * Checks strict equality across app/api origin, active org, and tokenId (#11047).
 * Fail-closed on null <-> populated tokenId transitions: signedInView persists me.tokenId
 * before mounting controls, so any mid-flight change between null and a populated tokenId
 * indicates a cleared or re-authenticated session and must never pass as the same scope.
 */
export function sameActiveAccountScope(a: ActiveAccountScope | null, b: ActiveAccountScope | null): boolean {
  if (a === null && b === null) return true;
  if (!a || !b) return false;
  if (a.appAddress !== b.appAddress || a.apiAddress !== b.apiAddress || a.orgId !== b.orgId) return false;
  if (a.tokenId !== b.tokenId) return false;
  return true;
}

export type TabCaptureErrorReason = 'tabActiveStream' | 'tabUnsupported' | 'reopenRequired' | 'device';

const MAX_TAB_CAPTURE_URL_LENGTH = 16_384;
const MAX_TAB_CAPTURE_ERROR_LENGTH = 512;

const RESTRICTED_TAB_CAPTURE_SCHEMES = new Set([
  'chrome:',
  'chrome-extension:',
  'chrome-untrusted:',
  'chrome-search:',
  'edge:',
  'edge-extension:',
  'brave:',
  'opera:',
  'vivaldi:',
  'about:',
  'devtools:',
  'view-source:',
  'moz-extension:',
]);

const ACTIVE_STREAM_RE = /\bactive\s+(?:media\s+)?stream\b/;
const ALREADY_CAPTURING_RE = /\balready\s+(?:being\s+)?captur(?:ed|ing)\b/;
const RESTRICTED_SCHEME_IN_MSG_RE =
  /\b(?:chrome|chrome-extension|chrome-untrusted|chrome-search|edge|edge-extension|brave|opera|vivaldi|about|devtools|view-source|moz-extension):/;

/** Returns true for browser-internal or extension-store URLs that Chrome tabCapture refuses to record. */
export function isUnsupportedTabCaptureUrl(tabUrl?: string | null): boolean {
  if (typeof tabUrl !== 'string') return false;
  const trimmed = tabUrl.trim();
  if (trimmed === '') return false;
  const bounded = trimmed.length > MAX_TAB_CAPTURE_URL_LENGTH ? trimmed.slice(0, MAX_TAB_CAPTURE_URL_LENGTH) : trimmed;
  let parsed: URL;
  try {
    parsed = new URL(bounded);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (RESTRICTED_TAB_CAPTURE_SCHEMES.has(proto)) return true;
  if (proto !== 'https:' && proto !== 'http:') return false;

  let host = parsed.hostname.toLowerCase();
  let hostEnd = host.length;
  while (hostEnd > 0 && host.charCodeAt(hostEnd - 1) === 46) hostEnd -= 1;
  if (hostEnd !== host.length) host = host.slice(0, hostEnd);
  const path = parsed.pathname.toLowerCase();
  return (
    host === 'chromewebstore.google.com' ||
    (host === 'chrome.google.com' && (path === '/webstore' || path.startsWith('/webstore/'))) ||
    (host === 'microsoftedge.microsoft.com' && (path === '/addons' || path.startsWith('/addons/')))
  );
}

function readBoundedErrorMessage(err: unknown): string {
  let raw: unknown;
  if (typeof err === 'string') {
    raw = err;
  } else if (typeof err === 'object' && err !== null) {
    try {
      raw = (err as { message?: unknown }).message;
    } catch {
      return '';
    }
  } else {
    return '';
  }
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const bounded = raw.length > MAX_TAB_CAPTURE_ERROR_LENGTH ? raw.slice(0, MAX_TAB_CAPTURE_ERROR_LENGTH) : raw;
  return bounded.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Classifies `chrome.tabCapture.getMediaStreamId` failures into actionable popup notice keys
 * without throwing on hostile error getters or unbounded messages.
 */
export function classifyTabCaptureError(err: unknown, tabUrl?: string | null): TabCaptureErrorReason {
  const msg = readBoundedErrorMessage(err);

  if (
    msg.includes('cannot capture a tab with an active stream') ||
    msg.includes('tab with an active stream') ||
    ACTIVE_STREAM_RE.test(msg) ||
    ALREADY_CAPTURING_RE.test(msg)
  ) {
    return 'tabActiveStream';
  }

  if (isUnsupportedTabCaptureUrl(tabUrl)) {
    return 'tabUnsupported';
  }

  if (msg.includes('extension has not been invoked') || msg.includes('not been invoked for the current page')) {
    return 'reopenRequired';
  }

  if (
    msg.includes('chrome pages cannot be captured') ||
    msg.includes('extensions gallery') ||
    msg.includes('chrome web store') ||
    msg.includes('restricted page') ||
    msg.includes('restricted url') ||
    msg.includes('browser internal') ||
    ((msg.includes('cannot capture') || msg.includes('cannot access')) && RESTRICTED_SCHEME_IN_MSG_RE.test(msg))
  ) {
    return 'tabUnsupported';
  }

  return 'device';
}
