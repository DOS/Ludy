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

function safeClearTimers(clearActiveTimers: () => void): void {
  if (typeof clearActiveTimers !== 'function') return;
  try {
    clearActiveTimers();
  } catch {
    // Isolate timer cleanup errors so they never abort render startup or mask commit/onMount errors.
  }
}

/** Coordinates popup render passes and notice-copy operations against stale async completions. */
export function createPopupConcurrency(): PopupConcurrency {
  let renderSeq = 0;
  let commitSeq = 0;
  let noticeOpSeq = 0;

  return {
    async runRender(clearActiveTimers, build) {
      const seq = ++renderSeq;
      safeClearTimers(clearActiveTimers);
      const onMount: Array<() => void> = [];
      const isCurrent = () => seq === renderSeq;
      const commit = await build({ isCurrent, onMount });
      if (typeof commit !== 'function' || !isCurrent()) return false;
      commitSeq += 1;
      try {
        commit();
        if (!isCurrent()) return false;
        for (const run of onMount) {
          if (!isCurrent()) return false;
          if (typeof run === 'function') run();
        }
      } catch (err) {
        if (isCurrent()) safeClearTimers(clearActiveTimers);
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
        if (typeof writeClipboard === 'function') {
          await writeClipboard();
          copied = true;
        }
      } catch {
        copied = false;
      }
      if (seq !== renderSeq || committed !== commitSeq || op !== noticeOpSeq) return false;
      if (typeof onResult !== 'function') return false;
      try {
        onResult(copied);
      } catch {
        return false;
      }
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
    if (typeof removed === 'object' && removed !== null && Object.hasOwn(removed, 'permissions')) {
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
  let baselineProvisional = false;
  let justGranted = false;
  let stateSeq = 0;

  const captureBaseline = async (permissions: ActiveTabPermissionApi | null | undefined): Promise<void> => {
    if (activatedForPopup !== null && !baselineProvisional) return;
    if (!baselinePromise || baselineSeq !== stateSeq) {
      const seq = ++stateSeq;
      baselineSeq = seq;
      const pending = safeContainsActiveTab(permissions)
        .then((held) => {
          if (seq === stateSeq && (activatedForPopup === null || baselineProvisional)) {
            activatedForPopup = held;
            baselineProvisional = false;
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
      baselineProvisional = false;
      if (!activatedForPopup) justGranted = true;
    },

    onWebClipperToggled(enable, granted) {
      if (!enable || !granted) {
        justGranted = false;
        return false;
      }
      stateSeq += 1;
      if (activatedForPopup === null) activatedForPopup = false;
      baselineProvisional = false;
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
        baselineProvisional = false;
        justGranted = false;
      } else if (activatedForPopup === null) {
        // Record confirmed held state so activatedForPopup is never stranded at null after an intervening
        // removal check; keep baselineProvisional true so a later explicit captureBaseline() can still re-query.
        activatedForPopup = true;
        baselineProvisional = true;
      }
    },

    onCaptureSucceeded() {
      stateSeq += 1;
      activatedForPopup = true;
      baselineProvisional = false;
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

function readValidAccountScope(value: unknown): ActiveAccountScope | null {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    if (
      !Object.hasOwn(value, 'appAddress') ||
      !Object.hasOwn(value, 'apiAddress') ||
      !Object.hasOwn(value, 'orgId') ||
      !Object.hasOwn(value, 'tokenId')
    ) {
      return null;
    }
    const raw = value as Record<string, unknown>;
    const appAddress = raw.appAddress;
    const apiAddress = raw.apiAddress;
    const orgId = raw.orgId;
    const tokenId = raw.tokenId;
    if (typeof appAddress !== 'string' || appAddress.trim() === '') return null;
    if (typeof apiAddress !== 'string' || apiAddress.trim() === '') return null;
    if (orgId !== null && (typeof orgId !== 'string' || orgId.trim() === '')) return null;
    if (tokenId !== null && (typeof tokenId !== 'string' || tokenId.trim() === '')) return null;
    return { appAddress, apiAddress, orgId, tokenId };
  } catch {
    return null;
  }
}

/**
 * Checks strict equality across app/api origin, active org, and tokenId (#11047).
 * Fail-closed on null <-> populated tokenId transitions, non-objects, throwing getters,
 * missing own properties, or blank/whitespace-only addresses and IDs.
 */
export function sameActiveAccountScope(a: ActiveAccountScope | null, b: ActiveAccountScope | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  const scopeA = readValidAccountScope(a);
  const scopeB = readValidAccountScope(b);
  if (!scopeA || !scopeB) return false;
  return (
    scopeA.appAddress === scopeB.appAddress &&
    scopeA.apiAddress === scopeB.apiAddress &&
    scopeA.orgId === scopeB.orgId &&
    scopeA.tokenId === scopeB.tokenId
  );
}

export type TabCaptureErrorReason = 'tabActiveStream' | 'tabUnsupported' | 'reopenRequired' | 'device';

const MAX_TAB_CAPTURE_URL_LENGTH = 16_384;
const MAX_TAB_CAPTURE_ERROR_SCAN_LENGTH = 4_096;
const MAX_TAB_CAPTURE_ERROR_LENGTH = 512;

const RESTRICTED_TAB_CAPTURE_SCHEMES = new Set([
  'chrome:',
  'chrome-extension:',
  'chrome-untrusted:',
  'chrome-search:',
  'chrome-native:',
  'edge:',
  'edge-extension:',
  'edge-untrusted:',
  'brave:',
  'brave-extension:',
  'opera:',
  'vivaldi:',
  'vivaldi-extension:',
  'about:',
  'devtools:',
  'view-source:',
  'moz-extension:',
  'data:',
  'javascript:',
  'blob:',
]);

const ACTIVE_STREAM_RE = /\bactive\s+(?:media\s+)?stream\b/;
const ALREADY_CAPTURING_RE = /\balready\s+(?:being\s+)?captur(?:ed|ing)\b/;
const RESTRICTED_SCHEME_IN_MSG_RE =
  /\b(?:chrome-extension|chrome-untrusted|chrome-search|chrome-native|chrome|edge-extension|edge-untrusted|edge|brave-extension|brave|opera|vivaldi-extension|vivaldi|about|devtools|view-source|moz-extension|data|javascript|blob):/;

// Strips control, bidi override/isolate, lone-surrogate, and invisible spoofing characters before matching.
const UNTRUSTED_INVISIBLE_OR_CONTROL_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\u00AD\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\u2800\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\u034F|\u17B4|\u17B5)/u;

function isLineBreakOrTab(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0b ||
    cp === 0x0c ||
    cp === 0x0d ||
    cp === 0x85 ||
    cp === 0x2028 ||
    cp === 0x2029
  );
}

function decodePathnameSafely(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname.replace(/(?:%[0-9a-fA-F]{2})+/g, (encoded) => {
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded.replace(/%[0-7][0-9a-fA-F]/g, (asciiHex) =>
          String.fromCharCode(Number.parseInt(asciiHex.slice(1), 16)),
        );
      }
    });
  }
}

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
  const path = decodePathnameSafely(parsed.pathname).toLowerCase().replace(/\/+/g, '/');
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
  const scan = raw.length > MAX_TAB_CAPTURE_ERROR_SCAN_LENGTH ? raw.slice(0, MAX_TAB_CAPTURE_ERROR_SCAN_LENGTH) : raw;
  let scrubbed = '';
  for (const ch of scan) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (isLineBreakOrTab(cp)) {
      scrubbed += ' ';
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (UNTRUSTED_INVISIBLE_OR_CONTROL_RE.test(ch)) continue;
    scrubbed += ch;
  }
  const cleaned = scrubbed.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
  if (cleaned.length <= MAX_TAB_CAPTURE_ERROR_LENGTH) return cleaned;
  let end = MAX_TAB_CAPTURE_ERROR_LENGTH;
  const lastCode = cleaned.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return cleaned.slice(0, end);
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
