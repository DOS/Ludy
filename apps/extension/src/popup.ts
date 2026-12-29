// SPDX-License-Identifier: AGPL-3.0-only
// The popup: the shell (Ludy Cloud sign-in, org picker, feature tabs) and the Meetings & Notes features.
// Every string is set as text, never as markup. Nothing here reads a page in the background: tab audio or active page
// capture runs only after explicit opt-in and click.
import { ENGLISH, T } from './strings.ts';
import { activeAccount, createCaptureDraftStore, loadState, saveState, scopeAddressMatches, withAccount, withFeature, withoutAccount, type State } from './state.ts';
import { MEETINGS_CORE_PERMISSIONS, originsToRemove, permissionsToRemove, visibleFeatures, FEATURES, type Me } from './features.ts';
import { MEETINGS_OPTIONAL_HOST_PERMISSIONS, MEETINGS_OPTIONAL_PERMISSIONS } from './manifest-policy.ts';
import { cleanExtractedRoomTitle, detectActiveMeetingTab, diagnoseActiveTabCapture, extractLiveMeetingTitle, meetingPlatformLabel, type DetectedMeeting } from './meeting-detect.ts';
import {
  AGENDA_SCOPE,
  agendaLine,
  agendaPrepUrl,
  formatAgendaCountdown,
  formatAgendaPrepCounts,
  formatAgendaPrepForCopy,
  formatPrepShortDate,
  formatRecordingOptionsSummary,
  isPrepActionOverdue,
  vietnamTodayIso,
  type AgendaNext,
  type AgendaPrep,
  type AgendaPrepItem,
} from './agenda.ts';
import {
  connectUrl,
  deviceName,
  LEGACY_CONNECT_PATH,
  newPkce,
  parseConnectResult,
  probeUnifiedConnect,
  resolveSignInScopes,
  sanitizeOrgName,
  UNIFIED_CONNECT_PATH,
} from './auth.ts';
import { createClient, LudyError, type MeetingLinkTargets } from './api.ts';
import { LIVE_NOTE_QUEUE_SESSION_KEY, readPersistedLiveNoteQueue } from './live-note-queue.ts';
import {
  appendSessionLiveNote,
  cleanQuickNoteText,
  clearSessionLiveNotes,
  detectLiveNoteQuickTagId,
  formatElapsedStamp,
  formatMomentBookmarkPayload,
  formatSessionLiveNotesForCopy,
  LIVE_NOTE_QUICK_TAGS,
  LIVE_NOTE_TEXT_MAX,
  LIVE_NOTES_SESSION_KEY,
  loadSessionLiveNotes,
  momentTagLabel,
  resolveMomentShortcutTag,
  type LiveNoteQuickTagId,
  type LiveNoteSessionEntry,
} from './live-notes-session.ts';
import {
  BUILT_IN_SUMMARY_TEMPLATES,
  consentBlocker,
  DEFAULT_MEETING_LANGUAGE,
  DEFAULT_MEETING_VISIBILITY,
  DEFAULT_SUMMARY_TEMPLATE,
  isWrittenConsentMethod,
  MEETING_LANGUAGES,
  MEETING_VISIBILITIES,
  normalizeMeetingLanguage,
  normalizeMeetingVisibility,
  normalizeSummaryTemplate,
  resolveStartConsent,
  startFormBlocker,
  WRITTEN_CONSENT_METHODS,
  type BuiltInSummaryTemplate,
  type MeetingLanguage,
  type MeetingVisibility,
} from './consent.ts';
import {
  clearLastConsentMethod,
  clearLastSummaryTemplate,
  loadLastConsentMethod,
  loadLastSummaryTemplate,
  quickMeetingTitle,
  resolveLiveBannerDetail,
  resolveRedetectTitle,
  saveLastConsentMethod,
  saveLastSummaryTemplate,
  suggestMeetingTitle,
} from './meeting-prefill.ts';
import {
  loadPreRecordPromptEnabled,
  savePreRecordPromptEnabled,
} from './pre-record-prompt.ts';
import {
  LOST_KEY,
  PENDING_UPLOAD_STATUS_SESSION_KEY,
  pendingScopeKey,
  readLost,
  readPendingScope,
  readPendingUploadQueueSnapshot,
  RECORDING_KEY,
  recordingElapsedMs,
  tabAddress,
  type LiveNoteEnqueueReply,
  type LostState,
  type PauseReply,
  type PendingUploadItemStatus,
  type PendingUploadQueueSnapshot,
  type RecordingScope,
  type RecordingState,
  type StartReply,
  type StopReply,
} from './messages.ts';
import { captureActiveTab, CLIP_BODY_MAX, CLIP_TITLE_MAX, NOTES_SCOPE, parseTagsInput, WEB_CLIPPER_PERMISSIONS } from './page-capture.ts';
import { formatClock, createIndexedDbChunkStore, noticeToCopy, otherNoticeLanguage, RECORDING_NOTICE, type RecordingMeta, type RecordingNoticeLanguage } from '@ludy/meeting-recorder';
import { reportEnded, uploadSaved } from './capture-run.ts';
import {
  classifyTabCaptureError,
  createActiveTabTracker,
  createPopupConcurrency,
  isUnsupportedTabCaptureUrl,
  sameActiveAccountScope,
  type ActiveAccountScope,
} from './popup-guards.ts';
import { createPopupDisclosureController } from './popup-disclosure.ts';
import { CONNECTED_PAGE, isExtensionPageAddress, loadNotesExcluded, PENDING_KEY, rememberNotesExcluded, tabSignInCovers, type PendingSignIn } from './signin.ts';
import {
  applyRecentMeetingServerStatus,
  clearRecentMeetingsForOrg,
  countRecentMeetings,
  filterRecentMeetings,
  loadRecentMeetings,
  meetingWebUrl,
  RECENT_MEETING_FILTER_IDS,
  recentMeetingsAccountKey,
  recentMeetingsToCheck,
  recordRecentMeeting,
  type RecentMeetingEntry,
  type RecentMeetingFilterId,
} from './recent-meetings.ts';

const root = document.getElementById('root') as HTMLElement;
const area = chrome.storage.local;
const store = createIndexedDbChunkStore();

type Child = Node | string | null | false | undefined;
type Props = Record<string, string | boolean | (() => unknown) | undefined>;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (typeof v === 'boolean') (el as unknown as Record<string, unknown>)[k] = v;
    else if (v !== undefined) el.setAttribute(k, v);
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

let notice = '';
let draft = {
  title: '',
  consentMethod: '',
  consentAgreed: false,
  keepVideo: false,
  liveNotes: false,
  summaryTemplate: DEFAULT_SUMMARY_TEMPLATE as BuiltInSummaryTemplate,
  language: DEFAULT_MEETING_LANGUAGE as MeetingLanguage,
  visibility: DEFAULT_MEETING_VISIBILITY as MeetingVisibility,
  projectId: '',
  partyId: '',
};
let titleAutoFilled = false;
let titleEditedByUser = false;
let titleAutoFilledFallback = false;
let cachedRoomTitle: { key: string; title: string | null } | null = null;
let redetectBusy = false;
let redetectStatus = '';
let redetectStatusTone: 'ok' | 'info' | 'warn' = 'info';
let redetectOpSeq = 0;
let consentMethodLoaded = false;
let consentMethodRemembered = false;
let summaryTemplateLoaded = false;
let summaryTemplatePicked = false;
const popupLang = (): 'vi' | 'en' => (T === ENGLISH ? 'en' : 'vi');
let ticker: ReturnType<typeof setInterval> | undefined;
let starting = false;
let startOpSeq = 0;
let stopping = false;
let pauseBusy = false;
let activePauseButtonPaused = false;
let signInBusy = false;
let permissionActionBusy = false;
let dismissLostBusy = false;
let accountOpBusy = false;
let accountOpPending = 0;
let accountOpChain: Promise<void> = Promise.resolve();

const SIGN_IN_BUTTON_IDS = ['sign-in', 'add-org', 'reauth-sign-in', 'notes-reconnect', 'agenda-on'] as const;
const PERMISSION_ACTION_BUTTON_IDS = ['meetings-on', 'meetings-off', 'enable-auto-detect'] as const;

function syncSignInButtonsDisabled(busy: boolean): void {
  for (const id of SIGN_IN_BUTTON_IDS) {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (!btn) continue;
    btn.disabled = busy;
    if (busy) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute?.('aria-busy');
  }
}

function syncPermissionActionButtonsDisabled(busy: boolean): void {
  for (const id of PERMISSION_ACTION_BUTTON_IDS) {
    const btn = document.getElementById(id) as HTMLButtonElement | null;
    if (!btn) continue;
    btn.disabled = busy || (starting && id !== 'meetings-off');
    if (busy) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute?.('aria-busy');
  }
  const clipperToggle = document.getElementById('clipper-toggle') as HTMLInputElement | null;
  if (clipperToggle) {
    const activeScopeKey = captureDrafts.activeKey();
    const sep = activeScopeKey ? activeScopeKey.indexOf('\u0000') : -1;
    const activeNotesBusy =
      activeScopeKey && sep > 0
        ? captureDrafts.get(activeScopeKey.slice(0, sep), activeScopeKey.slice(sep + 1)).busy
        : false;
    clipperToggle.disabled = busy || starting || activeNotesBusy;
    if (busy) clipperToggle.setAttribute('aria-busy', 'true');
    else clipperToggle.removeAttribute?.('aria-busy');
  }
}

function syncAccountControlsDisabled(busy: boolean): void {
  const orgSelect = document.getElementById('org') as HTMLSelectElement | null;
  if (orgSelect) orgSelect.disabled = busy;
  const signOutBtn = document.getElementById('sign-out') as HTMLButtonElement | null;
  if (signOutBtn) {
    signOutBtn.disabled = busy;
    if (busy) signOutBtn.setAttribute('aria-busy', 'true');
    else signOutBtn.removeAttribute?.('aria-busy');
  }
}

function runAccountOp(op: () => Promise<void>): Promise<void> {
  accountOpPending += 1;
  accountOpBusy = true;
  syncAccountControlsDisabled(true);
  let shouldRender = false;
  const run = async (): Promise<void> => {
    syncAccountControlsDisabled(true);
    try {
      await op();
    } catch {
      // Keep account controls recoverable if storage access fails transiently.
    } finally {
      accountOpPending -= 1;
      if (accountOpPending === 0) {
        accountOpBusy = false;
        syncAccountControlsDisabled(false);
        shouldRender = true;
      }
    }
  };
  const next = accountOpChain.then(run, run);
  accountOpChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next.then(() => (shouldRender ? render().catch(() => undefined) : undefined));
}

function resetStartInFlight(): void {
  starting = false;
  startOpSeq += 1;
}
let activePanelTab: 'meetings' | 'notes' = 'meetings';
let confirmDiscardId: string | null = null;
let discardOpSeq = 0;
const inFlightDiscardIds = new Set<string>();
let retryBusyId: string | null = null;
let retryOpSeq = 0;
const inFlightRetryIds = new Set<string>();
let noticeExpanded = false;
let optionsExpanded = false;
let agendaExpanded = true;
let recentExpanded = true;
let meetingsPermExpanded = false;
let clipperPermExpanded = false;
// The recording notice shown in the consent step (A1, #3159): the popup's language first, the other one a click away. The
// extension knows no meeting language before the meeting exists, so the browser's language is the default.
let noticeLang: RecordingNoticeLanguage = T === ENGLISH ? 'en' : 'vi';
let copyNote = '';
// Shown under the "Sắp họp" cards after a title was filled in from one.
let agendaNote = '';
let agendaRead: { key: string; promise: Promise<AgendaNext | null> } | null = null;
let agendaPrepRead: { key: string; promise: Promise<AgendaPrep | null> } | null = null;
let agendaRefreshing = false;
let agendaRefreshSeq = 0;
let activeAgendaScopeKey = '';
const COLLAPSED_PREP_IDS_MAX = 64;
const collapsedPrepIds = new Set<string>();
const inFlightPrepCopyKeys = new Map<string, number>();
let prepCopyLockSeq = 0;

function recordCollapsedPrepId(agendaId: string): void {
  if (collapsedPrepIds.has(agendaId)) {
    collapsedPrepIds.delete(agendaId);
  } else if (collapsedPrepIds.size >= COLLAPSED_PREP_IDS_MAX) {
    const oldest = collapsedPrepIds.values().next().value;
    if (oldest !== undefined) collapsedPrepIds.delete(oldest);
  }
  collapsedPrepIds.add(agendaId);
}
let linkTargetsRead: { key: string; promise: Promise<MeetingLinkTargets | null> } | null = null;
let serverModules: { apiAddress: string; promise: Promise<readonly string[] | null> } | null = null;
// Set when the org refused the standard 1-click consent method (A2 #3160, #9906): reveals the written-consent box for
// this org until org switch or sign-out.
let strictOrg = false;
const CONFIG_DISCOVERY_TIMEOUT_MS = 3_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const MAX_CLOCK_MS = 86_400 * 1000;
const TITLE_MAX_CODE_POINTS = 200;
const NOTICE_ERROR_MAX_CODE_POINTS = 240;
const ISO_YMD_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_DATE_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):?(\d{2}))?$/i;
// Strips control, bidi override/isolate, lone-surrogate, and invisible spoofing characters (including \p{Cf} ZWJ/ZWNJ)
// before untrusted strings reach DOM text or aria-label attributes.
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

function sanitizeDisplayTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let out = '';
  for (const ch of raw) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (isLineBreakOrTab(cp)) {
      out += ' ';
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (UNTRUSTED_INVISIBLE_OR_CONTROL_RE.test(ch)) continue;
    out += ch;
  }
  return out.normalize('NFC').replace(/\s+/g, ' ').trim();
}

export function sanitizeFillTitle(raw: string): string {
  const normalized = sanitizeDisplayTitle(raw);
  const codePoints = Array.from(normalized);
  if (codePoints.length <= TITLE_MAX_CODE_POINTS) return normalized;
  return codePoints.slice(0, TITLE_MAX_CODE_POINTS).join('').trimEnd();
}

function sanitizeNoticeErrorMessage(raw: unknown, fallback: string): string {
  const normalized = sanitizeDisplayTitle(raw);
  if (!normalized) return fallback;
  const codePoints = Array.from(normalized);
  if (codePoints.length <= NOTICE_ERROR_MAX_CODE_POINTS) return normalized;
  return codePoints.slice(0, NOTICE_ERROR_MAX_CODE_POINTS).join('').trimEnd() || fallback;
}

function parseValidDueOn(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = ISO_YMD_DATE_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return trimmed;
}

function isValidPrepDueDate(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (parseValidDueOn(trimmed) !== null) return true;
  const match = ISO_TIMESTAMP_DATE_RE.exec(trimmed);
  if (!match?.[1] || parseValidDueOn(match[1]) === null) return false;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = match[4] === undefined ? 0 : Number(match[4]);
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (match[5] !== undefined && match[6] !== undefined) {
    const offsetHour = Number(match[5]);
    const offsetMinute = Number(match[6]);
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs) && vietnamTodayIso(parsedMs) !== '';
}

function openExtensionTab(url: string): void {
  try {
    const created = chrome.tabs?.create?.({ url });
    if (created && typeof (created as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(created).catch(() => undefined);
    }
  } catch {
    // Ignore synchronous tab-open errors (restricted window, missing tabs API, or transient browser failure).
  }
}

function formatSafeClock(elapsedMs: number): string {
  if (typeof elapsedMs !== 'number' || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return '00:00';
  return formatClock(Math.min(MAX_CLOCK_MS, elapsedMs));
}
const STOP_NOTICES = new Set<string>([T.uploaded, T.uploadFailed, T.stopFailed, T.recordingIdle]);
// Cache definitive non-owned checks per popup open so secondary re-renders never re-query the same meetingId (#4725, #10009).
const VERIFIED_LEGACY_CHECKED_MAX = 500;
const VERIFY_LEGACY_MAX_PER_PASS = 50;
const verifiedLegacyChecked = new Set<string>();
const verifiedLegacyInFlight = new Set<string>();

function recordVerifiedLegacyChecked(key: string): void {
  if (verifiedLegacyChecked.has(key)) {
    verifiedLegacyChecked.delete(key);
  } else if (verifiedLegacyChecked.size >= VERIFIED_LEGACY_CHECKED_MAX) {
    const oldest = verifiedLegacyChecked.values().next().value;
    if (oldest !== undefined) verifiedLegacyChecked.delete(oldest);
  }
  verifiedLegacyChecked.add(key);
}
const recentCheckedKeys = new Set<string>();
const recentRefreshingAccounts = new Set<string>();
const recentManualRefreshingAccounts = new Set<string>();
const pendingForceRecentRefresh = new Set<string>();
let recentRefreshSeq = 0;
let recentCopyOpSeq = 0;
let recentCopyInFlightToken: number | null = null;
let activeRecentAccountKey: string | null = null;
let recentFilter: RecentMeetingFilterId = 'all';
let liveNotesMeetingId: string | null = null;
let liveNotesEntries: LiveNoteSessionEntry[] = [];
let liveNoteDraftText = '';
let liveNoteDraftSeconds: number | null = null;
let liveNoteStatus = '';
let liveNoteStatusError = false;
let liveNoteBusy = false;
let liveNotePendingCount = 0;
let liveNoteOpSeq = 0;
let liveNotesCopyOpSeq = 0;
let liveNoteShortcutCleanup: (() => void) | null = null;
const captureDrafts = createCaptureDraftStore();

function resetLiveNoteState(): void {
  liveNotesMeetingId = null;
  liveNotesEntries = [];
  liveNoteDraftText = '';
  liveNoteDraftSeconds = null;
  liveNoteStatus = '';
  liveNoteStatusError = false;
  liveNoteBusy = false;
  liveNotePendingCount = 0;
  liveNoteOpSeq += 1;
  liveNotesCopyOpSeq += 1;
}

function resetAgendaState(): void {
  agendaRead = null;
  agendaPrepRead = null;
  collapsedPrepIds.clear();
  inFlightPrepCopyKeys.clear();
  activeAgendaScopeKey = '';
  agendaRefreshing = false;
  agendaRefreshSeq += 1;
}

function resetRecentRefreshState(): void {
  recentCheckedKeys.clear();
  recentRefreshingAccounts.clear();
  recentManualRefreshingAccounts.clear();
  pendingForceRecentRefresh.clear();
  recentRefreshSeq += 1;
  recentCopyOpSeq += 1;
  recentCopyInFlightToken = null;
  activeRecentAccountKey = null;
  recentFilter = 'all';
}

function resetLinkTargetsState(clearDraft = false): void {
  linkTargetsRead = null;
  if (clearDraft) {
    draft.projectId = '';
    draft.partyId = '';
  }
}

function resetMeetingFormPreferences(): void {
  titleAutoFilled = false;
  titleEditedByUser = false;
  titleAutoFilledFallback = false;
  consentMethodLoaded = false;
  consentMethodRemembered = false;
  summaryTemplateLoaded = false;
  summaryTemplatePicked = false;
  draft.summaryTemplate = DEFAULT_SUMMARY_TEMPLATE;
  draft.language = DEFAULT_MEETING_LANGUAGE;
  draft.visibility = DEFAULT_MEETING_VISIBILITY;
}

function resetRedetectState(): void {
  redetectBusy = false;
  redetectStatus = '';
  redetectStatusTone = 'info';
  redetectOpSeq += 1;
}

type MicReadiness = 'granted' | 'prompt' | 'denied' | 'unknown';

async function queryMicReadiness(): Promise<MicReadiness> {
  try {
    const permissions = typeof navigator === 'undefined' ? undefined : navigator.permissions;
    if (typeof permissions?.query !== 'function') return 'unknown';
    const status = await permissions.query({ name: 'microphone' as PermissionName });
    if (status?.state === 'granted' || status?.state === 'prompt' || status?.state === 'denied') {
      return status.state;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

function resetMeetingDraftIsolation(): void {
  strictOrg = false;
  noticeExpanded = false;
  copyNote = '';
  concurrency.invalidateNoticeOp();
  draft.title = '';
  draft.consentMethod = '';
  draft.consentAgreed = false;
  agendaNote = '';
  cachedRoomTitle = null;
  resetRedetectState();
  resetMeetingFormPreferences();
}
const activeTab = createActiveTabTracker();
const concurrency = createPopupConcurrency();

let pendingAutoStatus: PendingUploadQueueSnapshot | null = null;
let pendingAutoStatusKey = '';
let pendingTriggeredKey: string | null = null;
let pendingUploadHandledByBackground = false;

function serializePendingSnapshotKey(snapshot: PendingUploadQueueSnapshot | null): string {
  if (!snapshot) return '';
  const entries = Object.values(snapshot.items)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((item) => `${item.id}:${item.phase}:${item.attempts}:${item.nextRetryAt ?? ''}`);
  return `${snapshot.orgId ?? ''}\0${snapshot.address ?? ''}\0${snapshot.tokenId ?? ''}\0${snapshot.activeId ?? ''}\0${entries.join('|')}`;
}

function applyPendingAutoSnapshot(raw: unknown): boolean {
  const parsed = readPendingUploadQueueSnapshot(raw);
  const nextKey = serializePendingSnapshotKey(parsed);
  if (nextKey === pendingAutoStatusKey) return false;
  pendingAutoStatus = parsed;
  pendingAutoStatusKey = nextKey;
  return true;
}

function isHandledPendingUploadReply(raw: unknown): raw is { ok: boolean; handled: true; snapshot: PendingUploadQueueSnapshot } {
  return (
    typeof raw === 'object' &&
    raw !== null &&
    Object.hasOwn(raw, 'handled') &&
    (raw as { handled?: unknown }).handled === true &&
    Object.hasOwn(raw, 'snapshot')
  );
}

function matchingPendingAutoStatus(
  id: string,
  state: State,
  me: Me,
): PendingUploadItemStatus | null {
  if (!pendingAutoStatus) return null;
  if (
    pendingAutoStatus.orgId !== me.orgId ||
    pendingAutoStatus.address !== state.apiAddress ||
    pendingAutoStatus.tokenId !== me.tokenId
  ) {
    return null;
  }
  return Object.hasOwn(pendingAutoStatus.items, id) ? pendingAutoStatus.items[id]! : null;
}

function resetDiscardState(): void {
  confirmDiscardId = null;
  inFlightDiscardIds.clear();
  discardOpSeq += 1;
  retryBusyId = null;
  retryOpSeq += 1;
  pendingAutoStatus = null;
  pendingAutoStatusKey = '';
  pendingTriggeredKey = null;
}

function clearTicker(): void {
  clearInterval(ticker);
  ticker = undefined;
  if (liveNoteShortcutCleanup) {
    liveNoteShortcutCleanup();
    liveNoteShortcutCleanup = null;
  }
}

async function copyNotice(): Promise<void> {
  let needsRender = false;
  await concurrency.runNoticeCopy(
    () => navigator.clipboard.writeText(noticeToCopy(noticeLang).text),
    (copied) => {
      copyNote = copied ? T.noticeCopied : T.noticeCopyFailed;
      const existing = document.getElementById('copy-note');
      if (existing) {
        existing.textContent = copyNote;
        return;
      }
      const row = document.getElementById('copy-notice')?.parentElement;
      if (row) {
        row.after(h('p', { class: 'note', id: 'copy-note', role: 'status' }, copyNote));
        return;
      }
      needsRender = true;
    },
  );
  if (needsRender) await render();
}

function toggleNoticeLanguage(): void {
  concurrency.invalidateNoticeOp();
  noticeLang = otherNoticeLanguage(noticeLang);
  copyNote = '';
  const textEl = document.getElementById('notice-text');
  const langBtn = document.getElementById('notice-lang');
  if (textEl && langBtn) {
    textEl.lang = noticeLang;
    textEl.textContent = RECORDING_NOTICE.text[noticeLang];
    langBtn.textContent = otherNoticeLanguage(noticeLang) === 'en' ? T.noticeShowEn : T.noticeShowVi;
    document.getElementById('copy-note')?.remove();
    return;
  }
  void render();
}

type ScopeMatch = 'same' | 'other' | 'unverified';

function recordingScopeMatch(
  item: { orgId?: string; address?: string; tokenId?: string },
  state: State,
  me: Me | null,
): ScopeMatch {
  const account = activeAccount(state);
  const verifiedOrgId = me?.orgId ?? account?.orgId;
  const verifiedTokenId = me?.tokenId ?? account?.tokenId;
  if (!verifiedOrgId || !account) return 'other';
  if (item.orgId && item.orgId !== verifiedOrgId) return 'other';
  if (item.address && !scopeAddressMatches(item.address, state)) return 'other';
  if (!item.orgId || !item.address || !item.tokenId) return 'unverified';
  if (!verifiedTokenId) return 'unverified';
  return item.tokenId === verifiedTokenId ? 'same' : 'other';
}

interface LiveNoteContext {
  apiAddress: string;
  token: string;
}

function mapLiveNoteError(error: unknown): string {
  if (error instanceof LudyError) {
    if (error.code === 'NOTES_TOO_LONG') return T.recNoteTooLong;
    if (error.code === 'MEETING_CAPTURE_ENDED') return T.recNoteEnded;
  }
  return T.recNoteFailed;
}

function mapLiveNoteReplyError(code: string): string {
  if (code === 'NOTES_TOO_LONG') return T.recNoteTooLong;
  if (code === 'MEETING_CAPTURE_ENDED') return T.recNoteEnded;
  if (code === 'QUEUE_FULL') return T.recQueueFull;
  return T.recNoteFailed;
}

function isHandledLiveNoteReply(raw: unknown): raw is LiveNoteEnqueueReply {
  return (
    typeof raw === 'object' &&
    raw !== null &&
    Object.hasOwn(raw, 'handled') &&
    (raw as { handled?: unknown }).handled === true &&
    typeof (raw as { ok?: unknown }).ok === 'boolean'
  );
}

function renderLiveNoteList(listEl: HTMLElement, entries: readonly LiveNoteSessionEntry[]): void {
  const items = [...entries]
    .reverse()
    .map((entry) =>
      h(
        'li',
        { class: 'rec-note-item' },
        h('span', { class: 'rec-note-stamp' }, entry.stamp),
        h('span', { class: 'rec-note-text' }, entry.isBookmark ? '★' : entry.text),
      ),
    );
  listEl.replaceChildren(...items);
  listEl.hidden = items.length === 0;
}

function recordingBanner(
  recording: RecordingState,
  scopeMatch: ScopeMatch,
  onMount: Array<() => void>,
  liveContext: LiveNoteContext | null = null,
): Node[] {
  const isPaused = recording.paused === true;
  const elapsedMsNow = (): number => recordingElapsedMs(recording, Date.now());
  const elapsedSecondsNow = (): number => {
    const ms = elapsedMsNow();
    return Number.isFinite(ms) && ms > 0 ? Math.min(86_400, Math.floor(ms / 1000)) : 0;
  };
  const clock = h('span', { class: isPaused ? 'rec rec-paused' : 'rec' });
  let bookmarkBtn: HTMLButtonElement | null = null;
  let syncComposerTimestamp: (() => void) | null = null;
  const updateClock = () => {
    const elapsedMs = elapsedMsNow();
    const safeElapsedMs = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
    clock.textContent = `${isPaused ? 'PAUSE' : 'REC'} ${formatSafeClock(safeElapsedMs)}`;
    if (bookmarkBtn) {
      bookmarkBtn.textContent = T.recBookmark.replace('{time}', formatElapsedStamp(Math.floor(safeElapsedMs / 1000)));
    }
    syncComposerTimestamp?.();
  };

  const liveNotesNodes: Node[] = [];
  if (scopeMatch === 'same' && liveContext !== null) {
    if (liveNotesMeetingId !== recording.meetingId) {
      liveNotesMeetingId = recording.meetingId;
      liveNotesEntries = [];
      liveNoteDraftText = '';
      liveNoteDraftSeconds = null;
      liveNoteStatus = '';
      liveNoteStatusError = false;
      liveNoteBusy = false;
      liveNoteOpSeq += 1;
      liveNotesCopyOpSeq += 1;
    }

    const lang = popupLang();
    const initialDisabled = liveNoteBusy || stopping || pauseBusy;

    const statusEl = h(
      'p',
      {
        id: 'rec-note-status',
        class: liveNoteStatusError ? 'note rec-note-status is-error' : 'note rec-note-status',
        role: 'status',
        'aria-live': 'polite',
        hidden: !liveNoteStatus,
      },
      liveNoteStatus,
    );
    const notesCountEl = h('span', { id: 'rec-notes-count', class: 'rec-notes-count' });
    const copyNotesBtn = h(
      'button',
      {
        id: 'rec-notes-copy',
        type: 'button',
        class: 'btn-ghost btn-xs',
        'aria-label': T.recNotesCopyLabel,
      },
      T.recNotesCopy,
    ) as HTMLButtonElement;
    const notesHeaderEl = h(
      'div',
      {
        id: 'rec-notes-header',
        class: 'rec-notes-header',
        hidden: liveNotesEntries.length === 0,
      },
      notesCountEl,
      copyNotesBtn,
    );
    const syncNotesHeader = (entries: readonly LiveNoteSessionEntry[]) => {
      notesHeaderEl.hidden = entries.length === 0;
      notesCountEl.textContent = T.recNotesCount.replace('{count}', String(entries.length));
    };
    syncNotesHeader(liveNotesEntries);

    const listEl = h('ul', {
      id: 'rec-notes-list',
      class: 'rec-notes-list',
      'aria-label': T.recNotesListLabel,
      hidden: liveNotesEntries.length === 0,
    });
    renderLiveNoteList(listEl, liveNotesEntries);

    const timestampEl = h('span', {
      id: 'rec-note-timestamp',
      class: 'rec-note-timestamp',
      'data-frozen': liveNoteDraftSeconds !== null ? 'true' : 'false',
    });
    const syncBadgeEl = h(
      'span',
      {
        id: 'rec-sync-badge',
        class: 'rec-sync-badge',
        role: 'status',
        'aria-live': 'polite',
        hidden: liveNotePendingCount === 0,
      },
      liveNotePendingCount > 0 ? T.recSyncQueued.replace('{count}', String(liveNotePendingCount)) : '',
    );
    const syncQueueBadge = (count: number) => {
      liveNotePendingCount = Math.max(0, Math.floor(count));
      syncBadgeEl.hidden = liveNotePendingCount === 0;
      syncBadgeEl.textContent =
        liveNotePendingCount > 0 ? T.recSyncQueued.replace('{count}', String(liveNotePendingCount)) : '';
    };
    const tagButtons = LIVE_NOTE_QUICK_TAGS.map((tag) => {
      const label = momentTagLabel(tag.id, T);
      const shortcut = tag.shortcutDigit ? `Alt+${tag.shortcutDigit}` : undefined;
      const btn = h(
        'button',
        {
          id: tag.elementId,
          type: 'button',
          class: 'rec-tag-chip rec-moment-pill',
          'aria-pressed': 'false',
          ...(shortcut
            ? {
                'data-shortcut': shortcut,
                'aria-keyshortcuts': shortcut,
                title: `${label} (${shortcut})`,
              }
            : {}),
          disabled: initialDisabled,
        },
        label,
      ) as HTMLButtonElement;
      return { tag, el: btn };
    });

    const noteInput = h('input', {
      id: 'rec-note-input',
      type: 'text',
      maxlength: String(LIVE_NOTE_TEXT_MAX),
      value: liveNoteDraftText,
      disabled: initialDisabled,
      'aria-label': T.recQuickNoteLabel,
      'aria-describedby': 'rec-note-timestamp',
      placeholder: T.recQuickNotePlaceholder,
    }) as HTMLInputElement;
    const saveBtn = h(
      'button',
      {
        id: 'rec-note-save',
        type: 'button',
        class: 'btn-secondary btn-sm',
        disabled: initialDisabled,
      },
      T.recQuickNoteSave,
    ) as HTMLButtonElement;
    bookmarkBtn = h(
      'button',
      {
        id: 'rec-bookmark',
        type: 'button',
        class: 'btn-outline btn-sm btn-block rec-bookmark-btn',
        disabled: initialDisabled,
      },
      T.recBookmark.replace('{time}', formatElapsedStamp(elapsedSecondsNow())),
    ) as HTMLButtonElement;

    const syncTimestampBadge = () => {
      const isFrozen = liveNoteDraftSeconds !== null;
      const anchorSeconds = liveNoteDraftSeconds ?? elapsedSecondsNow();
      const stamp = formatElapsedStamp(anchorSeconds);
      timestampEl.textContent = stamp;
      timestampEl.setAttribute('data-frozen', isFrozen ? 'true' : 'false');
      timestampEl.setAttribute(
        'title',
        (isFrozen ? T.recNoteTimestampFrozenTitle : T.recNoteTimestampTitle).replace('{time}', stamp),
      );
    };
    syncComposerTimestamp = syncTimestampBadge;

    const syncNoteComposerUi = () => {
      syncTimestampBadge();
      const activeTagId = detectLiveNoteQuickTagId(noteInput.value, lang);
      for (const { tag, el } of tagButtons) {
        el.setAttribute('aria-pressed', activeTagId === tag.id ? 'true' : 'false');
      }
    };

    const syncControlsDisabled = (busy: boolean) => {
      const disabled = busy || stopping || pauseBusy;
      if (bookmarkBtn) bookmarkBtn.disabled = disabled;
      noteInput.disabled = disabled;
      saveBtn.disabled = disabled;
      for (const { el } of tagButtons) {
        el.disabled = disabled;
      }
    };

    const setStatus = (msg: string, isError: boolean) => {
      liveNoteStatus = msg;
      liveNoteStatusError = isError;
      statusEl.textContent = msg;
      statusEl.className = isError ? 'note rec-note-status is-error' : 'note rec-note-status';
      statusEl.hidden = !msg;
    };

    const copySessionNotes = async () => {
      const payload = formatSessionLiveNotesForCopy(liveNotesEntries, T.recBookmarkLabel);
      if (!payload) return;
      const opSeq = ++liveNotesCopyOpSeq;
      const targetMeetingId = recording.meetingId;
      let copied = false;
      try {
        await navigator.clipboard.writeText(payload);
        copied = true;
      } catch {
        copied = false;
      }
      if (opSeq !== liveNotesCopyOpSeq || liveNotesMeetingId !== targetMeetingId || !statusEl.isConnected) return;
      setStatus(copied ? T.recNotesCopied : T.recNotesCopyFailed, !copied);
    };

    const submitAppend = async (
      mode: { kind: 'bookmark' } | { kind: 'note' } | { kind: 'moment'; tagId: LiveNoteQuickTagId },
    ) => {
      if (liveNoteBusy || stopping || pauseBusy) return;
      const isBookmark = mode.kind === 'bookmark';
      const isMoment = mode.kind === 'moment';
      const cleanText = isBookmark
        ? ''
        : isMoment
          ? formatMomentBookmarkPayload(mode.tagId, lang)
          : cleanQuickNoteText(noteInput.value);
      if (!isBookmark && !cleanText) return;
      const elapsedSeconds =
        isBookmark || isMoment ? elapsedSecondsNow() : (liveNoteDraftSeconds ?? elapsedSecondsNow());
      const stamp = formatElapsedStamp(elapsedSeconds);
      const opSeq = ++liveNoteOpSeq;
      liveNoteBusy = true;
      syncControlsDisabled(true);
      try {
        const queueReply = await chrome.runtime
          ?.sendMessage?.({
            type: 'live-note:enqueue',
            meetingId: recording.meetingId,
            elapsedSeconds,
            isBookmark,
            ...(isBookmark ? {} : { text: cleanText }),
          })
          .catch(() => null);
        if (opSeq !== liveNoteOpSeq || liveNotesMeetingId !== recording.meetingId) return;

        if (isHandledLiveNoteReply(queueReply)) {
          syncQueueBadge(queueReply.pendingCount);
          if (!queueReply.ok) {
            setStatus(mapLiveNoteReplyError(queueReply.code), true);
            return;
          }
          if (queueReply.status === 'saved') {
            const loaded = await loadSessionLiveNotes(chrome.storage.session, recording.meetingId).catch(
              () => [] as LiveNoteSessionEntry[],
            );
            const hasEntry = loaded.some(
              (item) =>
                item.elapsedSeconds === elapsedSeconds &&
                item.savedAt === queueReply.savedAt &&
                item.isBookmark === isBookmark,
            );
            const nextEntries = hasEntry
              ? loaded
              : await appendSessionLiveNote(chrome.storage.session, recording.meetingId, {
                  elapsedSeconds,
                  stamp,
                  text: isBookmark ? '★' : cleanText,
                  isBookmark,
                  savedAt: queueReply.savedAt,
                });
            if (opSeq !== liveNoteOpSeq || liveNotesMeetingId !== recording.meetingId) {
              if (liveNotesMeetingId === null) await clearSessionLiveNotes(chrome.storage.session).catch(() => undefined);
              return;
            }
            liveNotesEntries = nextEntries;
            renderLiveNoteList(listEl, liveNotesEntries);
            syncNotesHeader(liveNotesEntries);
          }
          if (mode.kind === 'note' || (isMoment && cleanQuickNoteText(noteInput.value) === '')) {
            liveNoteDraftText = '';
            liveNoteDraftSeconds = null;
            noteInput.value = '';
            syncNoteComposerUi();
          }
          const pendingText = String(Math.max(1, queueReply.pendingCount));
          const statusMsg =
            queueReply.status === 'queued'
              ? isMoment
                ? T.recMomentQueued
                    .replace('{time}', stamp)
                    .replace('{tag}', () => momentTagLabel(mode.tagId, T))
                    .replace('{count}', pendingText)
                : T.recNoteQueued.replace('{time}', stamp).replace('{count}', pendingText)
              : isBookmark
                ? T.recBookmarkSaved.replace('{time}', stamp)
                : isMoment
                  ? T.recMomentSaved.replace('{time}', stamp).replace('{tag}', () => momentTagLabel(mode.tagId, T))
                  : T.recNoteSaved.replace('{time}', stamp);
          setStatus(statusMsg, false);
          return;
        }

        const res = await createClient(liveContext.apiAddress, liveContext.token).appendMeetingNote({
          meetingId: recording.meetingId,
          elapsedSeconds,
          ...(isBookmark ? {} : { text: cleanText }),
        });
        if (opSeq !== liveNoteOpSeq || liveNotesMeetingId !== recording.meetingId) return;
        const entry: LiveNoteSessionEntry = {
          elapsedSeconds,
          stamp,
          text: isBookmark ? '★' : cleanText,
          isBookmark,
          savedAt: res.updatedAt,
        };
        const nextEntries = await appendSessionLiveNote(chrome.storage.session, recording.meetingId, entry);
        if (opSeq !== liveNoteOpSeq || liveNotesMeetingId !== recording.meetingId) {
          if (liveNotesMeetingId === null) await clearSessionLiveNotes(chrome.storage.session).catch(() => undefined);
          return;
        }
        liveNotesEntries = nextEntries;
        renderLiveNoteList(listEl, liveNotesEntries);
        syncNotesHeader(liveNotesEntries);
        if (mode.kind === 'note' || (isMoment && cleanQuickNoteText(noteInput.value) === '')) {
          liveNoteDraftText = '';
          liveNoteDraftSeconds = null;
          noteInput.value = '';
          syncNoteComposerUi();
        }
        const statusMsg = isBookmark
          ? T.recBookmarkSaved.replace('{time}', stamp)
          : isMoment
            ? T.recMomentSaved.replace('{time}', stamp).replace('{tag}', () => momentTagLabel(mode.tagId, T))
            : T.recNoteSaved.replace('{time}', stamp);
        setStatus(statusMsg, false);
      } catch (error) {
        if (opSeq === liveNoteOpSeq && liveNotesMeetingId === recording.meetingId) {
          setStatus(mapLiveNoteError(error), true);
        }
      } finally {
        if (opSeq === liveNoteOpSeq) {
          liveNoteBusy = false;
          if (noteInput.isConnected) {
            syncControlsDisabled(false);
            syncNoteComposerUi();
            if (mode.kind === 'note' && !noteInput.disabled) {
              noteInput.focus();
            } else if (mode.kind === 'moment') {
              const targetBtn = tagButtons.find((item) => item.tag.id === mode.tagId)?.el;
              if (targetBtn && targetBtn.isConnected && !targetBtn.disabled) targetBtn.focus();
            }
          } else if (liveNotesMeetingId === recording.meetingId) {
            void render().catch(() => undefined);
          }
        }
      }
    };

    const activateTag = (tagId: LiveNoteQuickTagId) => {
      if (liveNoteBusy || stopping || pauseBusy) return;
      if (cleanQuickNoteText(noteInput.value) === '') {
        void submitAppend({ kind: 'moment', tagId });
        return;
      }
      if (liveNoteDraftSeconds === null) {
        liveNoteDraftSeconds = elapsedSecondsNow();
      }
      const nextValue = formatMomentBookmarkPayload(tagId, lang, noteInput.value);
      noteInput.value = nextValue;
      liveNoteDraftText = nextValue;
      if (cleanQuickNoteText(nextValue) === '') {
        liveNoteDraftSeconds = null;
      }
      syncNoteComposerUi();
      noteInput.focus();
      const end = noteInput.value.length;
      noteInput.setSelectionRange?.(end, end);
    };

    for (const { tag, el } of tagButtons) {
      el.addEventListener('click', () => activateTag(tag.id));
    }

    onMount.push(() => {
      if (liveNoteShortcutCleanup) {
        liveNoteShortcutCleanup();
        liveNoteShortcutCleanup = null;
      }
      const cleanups: Array<() => void> = [];
      if (typeof document?.addEventListener === 'function') {
        const onPopupKeyDown = (ev: KeyboardEvent) => {
          if (!noteInput.isConnected || liveNoteBusy || stopping || pauseBusy) return;
          const matched = resolveMomentShortcutTag(ev);
          if (!matched) return;
          ev.preventDefault();
          activateTag(matched.id);
        };
        document.addEventListener('keydown', onPopupKeyDown);
        cleanups.push(() => {
          document.removeEventListener?.('keydown', onPopupKeyDown);
        });
      }
      const sessionArea = chrome.storage?.session;
      const syncFromSessionQueue = (raw: unknown): void => {
        if (!noteInput.isConnected || liveNotesMeetingId !== recording.meetingId) return;
        const persisted = readPersistedLiveNoteQueue(raw);
        if (persisted && persisted.meetingId.toLowerCase() === recording.meetingId.toLowerCase()) {
          syncQueueBadge(persisted.items.length);
        } else {
          syncQueueBadge(0);
        }
      };
      if (sessionArea && typeof sessionArea.get === 'function') {
        void Promise.resolve(sessionArea.get(LIVE_NOTE_QUEUE_SESSION_KEY))
          .then((bag) => {
            const raw = bag && typeof bag === 'object' ? (bag as Record<string, unknown>)[LIVE_NOTE_QUEUE_SESSION_KEY] : undefined;
            if (raw !== undefined) syncFromSessionQueue(raw);
          })
          .catch(() => undefined);
      }
      const storageOnChanged = chrome.storage?.onChanged;
      if (storageOnChanged && typeof storageOnChanged.addListener === 'function') {
        const onSessionChanged = (
          changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
          areaName: string,
        ) => {
          if (areaName !== 'session' || !noteInput.isConnected || liveNotesMeetingId !== recording.meetingId) return;
          if (Object.hasOwn(changes, LIVE_NOTE_QUEUE_SESSION_KEY)) {
            syncFromSessionQueue(changes[LIVE_NOTE_QUEUE_SESSION_KEY]?.newValue);
          }
          if (Object.hasOwn(changes, LIVE_NOTES_SESSION_KEY) && sessionArea) {
            void loadSessionLiveNotes(sessionArea, recording.meetingId)
              .then((entries) => {
                if (!noteInput.isConnected || liveNotesMeetingId !== recording.meetingId) return;
                liveNotesEntries = entries;
                renderLiveNoteList(listEl, liveNotesEntries);
                syncNotesHeader(liveNotesEntries);
              })
              .catch(() => undefined);
          }
        };
        storageOnChanged.addListener(onSessionChanged);
        cleanups.push(() => {
          storageOnChanged.removeListener?.(onSessionChanged);
        });
      }
      if (cleanups.length > 0) {
        liveNoteShortcutCleanup = () => {
          for (const fn of cleanups) fn();
        };
      }
    });

    noteInput.addEventListener('input', () => {
      liveNoteDraftText = noteInput.value;
      if (noteInput.value.trim().length > 0 && liveNoteDraftSeconds === null) {
        liveNoteDraftSeconds = elapsedSecondsNow();
      } else if (noteInput.value.trim().length === 0) {
        liveNoteDraftSeconds = null;
      }
      syncNoteComposerUi();
    });
    noteInput.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void submitAppend({ kind: 'note' });
      }
    });
    saveBtn.addEventListener('click', () => void submitAppend({ kind: 'note' }));
    bookmarkBtn.addEventListener('click', () => void submitAppend({ kind: 'bookmark' }));
    copyNotesBtn.addEventListener('click', () => void copySessionNotes());

    syncNoteComposerUi();

    liveNotesNodes.push(
      h(
        'div',
        { class: 'rec-notes', id: 'rec-notes' },
        h(
          'div',
          { class: 'rec-moment-header' },
          h('span', { class: 'rec-moment-label' }, T.recQuickTagGroupLabel),
          h('div', { class: 'rec-moment-badges' }, syncBadgeEl, timestampEl),
        ),
        h(
          'div',
          { class: 'rec-tag-grid', id: 'rec-tag-grid', role: 'group', 'aria-label': T.recQuickTagGroupLabel },
          ...tagButtons.map(({ el }) => el),
        ),
        h('div', { class: 'rec-note-row' }, noteInput, saveBtn),
        bookmarkBtn,
        statusEl,
        notesHeaderEl,
        listEl,
      ),
    );
  }

  updateClock();
  onMount.push(() => {
    activePauseButtonPaused = isPaused;
    clearInterval(ticker);
    ticker = undefined;
    if (isPaused) return;
    ticker = setInterval(() => {
      if (!clock.isConnected) {
        clearInterval(ticker);
        ticker = undefined;
      } else {
        updateClock();
      }
    }, 1000);
  });
  const label =
    scopeMatch === 'same'
      ? sanitizeDisplayTitle(recording.title) || T.agendaUntitled
      : scopeMatch === 'unverified'
        ? T.recordingVerifying
        : T.recordingOtherOrg;
  const hasActiveVideo = recording.keepVideo && recording.videoMissing !== true;
  const captureModePills: Node[] =
    scopeMatch === 'same'
      ? [
          h(
            'div',
            { class: 'rec-mode-pills', id: 'rec-mode-pills', role: 'group', 'aria-label': T.recModeGroupLabel },
            h(
              'span',
              {
                class: recording.micMissing ? 'rec-mode-pill rec-mode-pill--warn' : 'rec-mode-pill rec-mode-pill--ok',
                id: 'rec-mode-audio',
              },
              recording.micMissing ? T.recModeTabOnly : T.recModeTabAndMic,
            ),
            h(
              'span',
              {
                class: hasActiveVideo ? 'rec-mode-pill rec-mode-pill--info' : 'rec-mode-pill rec-mode-pill--neutral',
                id: 'rec-mode-media',
              },
              hasActiveVideo ? T.recModeWithVideo : T.recModeAudioOnly,
            ),
          ),
        ]
      : [];
  return [
    h(
      'div',
      { class: isPaused ? 'rec-card is-paused' : 'rec-card' },
      h(
        'div',
        { class: 'rec-header' },
        h('span', { class: isPaused ? 'rec-dot is-paused' : 'rec-dot', 'aria-hidden': 'true' }),
        clock,
        ...(isPaused ? [h('span', { class: 'badge badge-warn rec-paused-badge', id: 'rec-paused-badge' }, T.pausedBadge)] : []),
        h('span', { class: 'rec-title' }, label),
      ),
      ...captureModePills,
      ...(scopeMatch === 'same' && recording.micMissing ? [h('p', { class: 'error' }, T.micMissing)] : []),
      ...(scopeMatch === 'same' && recording.videoMissing ? [h('p', { class: 'error', id: 'rec-video-missing' }, T.videoMissing)] : []),
      ...liveNotesNodes,
      h(
        'div',
        { class: 'rec-controls' },
        h(
          'button',
          {
            class: isPaused ? 'primary btn-block' : 'btn-secondary btn-block',
            id: 'pause-recording',
            type: 'button',
            'aria-pressed': isPaused ? 'true' : 'false',
            ...(stopping || pauseBusy ? { disabled: true } : {}),
            onclick: () => void togglePauseRecording(!activePauseButtonPaused),
          },
          pauseBusy ? (isPaused ? T.resuming : T.pausing) : isPaused ? T.resume : T.pause,
        ),
        h('button', { class: 'danger btn-block', id: 'stop-recording', ...(stopping || pauseBusy ? { disabled: true } : {}), onclick: () => void stopRecording() }, T.stop),
      ),
    ),
  ];
}

function noticeBanner(): Node | null {
  if (!notice) return null;
  return h('p', { class: 'alert-banner', id: 'popup-notice', role: 'alert' }, notice);
}

async function mountShellAfterStorageRead(): Promise<void> {
  const [state, rawRecording, rawLost] = await Promise.all([
    loadState(area),
    area.get(RECORDING_KEY),
    area.get(LOST_KEY),
  ]);
  const onMount: Array<() => void> = [];
  const recovery = buildRecoveryBanners(rawRecording, rawLost, state, null, onMount);
  const shell = h('div', { class: 'shell' });
  shell.append(
    h('div', { class: 'topbar' }, h('img', { class: 'topbar-logo', src: 'icons/icon-32.png', alt: '', width: '24', height: '24' }), h('h1', {}, T.title)),
    ...recovery.nodes,
  );
  const banner = noticeBanner();
  if (banner) shell.append(banner);
  clearTicker();
  root.replaceChildren(shell);
  for (const run of onMount) run();
}

async function syncSessionLiveNotes(
  recording: RecordingState | undefined,
  scopeMatch: ScopeMatch,
): Promise<void> {
  if (!recording) {
    resetLiveNoteState();
    await clearSessionLiveNotes(chrome.storage.session).catch(() => undefined);
    return;
  }
  if (scopeMatch !== 'same') return;
  const loaded = await loadSessionLiveNotes(chrome.storage.session, recording.meetingId).catch(
    () => [] as LiveNoteSessionEntry[],
  );
  if (liveNotesMeetingId !== recording.meetingId) {
    liveNotesMeetingId = recording.meetingId;
    liveNoteDraftText = '';
    liveNoteDraftSeconds = null;
    liveNoteStatus = '';
    liveNoteStatusError = false;
    liveNoteBusy = false;
    liveNoteOpSeq += 1;
    liveNotesCopyOpSeq += 1;
  }
  liveNotesEntries = loaded;
}

function buildRecoveryBanners(
  rawRecording: Record<string, unknown>,
  rawLost: Record<string, unknown>,
  state: State,
  me: Me | null,
  onMount: Array<() => void>,
): { nodes: Node[]; hasRecording: boolean } {
  const recording = rawRecording[RECORDING_KEY] as RecordingState | undefined;
  if (recording) {
    const scopeMatch = recordingScopeMatch(recording, state, me);
    const account = activeAccount(state);
    const canAppend =
      scopeMatch === 'same' && account !== null && (me === null || me.scopes.includes('meetings'));
    return {
      nodes: recordingBanner(
        recording,
        scopeMatch,
        onMount,
        canAppend ? { apiAddress: state.apiAddress, token: account.token } : null,
      ),
      hasRecording: true,
    };
  }
  const lost = readLost(rawLost[LOST_KEY]);
  if (lost) {
    const account = activeAccount(state);
    const expectedScope: ActiveAccountScope = {
      appAddress: state.appAddress,
      apiAddress: state.apiAddress,
      orgId: me?.orgId ?? account?.orgId ?? null,
      tokenId: me?.tokenId || account?.tokenId || null,
    };
    return {
      nodes: lostView(lost, recordingScopeMatch(lost, state, me), expectedScope),
      hasRecording: false,
    };
  }
  return { nodes: [], hasRecording: false };
}

async function renderRecoveryBanners(
  state: State,
  me: Me | null,
  onMount: Array<() => void>,
  token?: string,
): Promise<{ nodes: Node[]; hasRecording: boolean }> {
  const [rawRecording, rawLost] = await Promise.all([
    area.get(RECORDING_KEY),
    area.get(LOST_KEY),
  ]);
  const recording = rawRecording[RECORDING_KEY] as RecordingState | undefined;
  await syncSessionLiveNotes(recording, recording ? recordingScopeMatch(recording, state, me) : 'other');
  const lost = recording ? null : readLost(rawLost[LOST_KEY]);
  if (lost && !lost.tokenId && me) {
    const scopeKey = pendingScopeKey(lost.meetingId);
    const pendingScope = readPendingScope((await area.get(scopeKey))[scopeKey]);
    const wrongOrigin =
      (pendingScope && !scopeAddressMatches(pendingScope.address, state)) ||
      (lost.address && !scopeAddressMatches(lost.address, state)) ||
      (lost.orgId && lost.orgId !== me.orgId);
    if (!wrongOrigin && token && me.scopes.includes('meetings')) {
      const owned = await createClient(state.apiAddress, token).extensionMeetingOwned(lost.meetingId, {
        signal: AbortSignal.timeout(CONFIG_DISCOVERY_TIMEOUT_MS),
      });
      if (owned === 'owned') {
        const [latestLostRaw, latestState] = await Promise.all([area.get(LOST_KEY), loadState(area)]);
        const latestLost = readLost(latestLostRaw[LOST_KEY]);
        const latestAccount = activeAccount(latestState);
        // Never resurrect a dismissed lost notice or overwrite a newer meeting (#4725).
        if (!latestLost || latestLost.meetingId !== lost.meetingId) {
          return buildRecoveryBanners(rawRecording, latestLostRaw, latestState, me, onMount);
        }
        if (
          !latestLost.tokenId &&
          latestState.apiAddress === state.apiAddress &&
          latestAccount?.orgId === me.orgId &&
          latestAccount.token === token
        ) {
          const scopedLost: LostState = { ...latestLost, orgId: me.orgId, address: state.apiAddress, tokenId: me.tokenId };
          await area.set({ [LOST_KEY]: scopedLost }).catch(() => undefined);
          const expectedScope: ActiveAccountScope = {
            appAddress: latestState.appAddress,
            apiAddress: latestState.apiAddress,
            orgId: me.orgId,
            tokenId: me.tokenId || null,
          };
          return { nodes: lostView(scopedLost, 'same', expectedScope), hasRecording: false };
        }
      }
    }
    const expectedScope: ActiveAccountScope = {
      appAddress: state.appAddress,
      apiAddress: state.apiAddress,
      orgId: me.orgId,
      tokenId: me.tokenId || null,
    };
    return { nodes: lostView(lost, 'other', expectedScope), hasRecording: false };
  }
  return buildRecoveryBanners(rawRecording, rawLost, state, me, onMount);
}

async function render(): Promise<void> {
  await concurrency.runRender(clearTicker, async (pass) => {
    const [state, rawRecording, rawLost, tabs] = await Promise.all([
      loadState(area),
      area.get(RECORDING_KEY),
      area.get(LOST_KEY),
      chrome.tabs?.query?.({ active: true, currentWindow: true }).catch(() => []) ?? Promise.resolve([]),
      activeTab.captureBaseline(chrome.permissions),
    ]).then(([s, r, l, t]) => [s, r, l, t] as const);
    if (!pass.isCurrent()) return null;
    const initRec = rawRecording[RECORDING_KEY] as RecordingState | undefined;
    const initRecScope = initRec ? recordingScopeMatch(initRec, state, null) : 'other';
    const { changed } = captureDrafts.syncState(state);
    if (changed) {
      strictOrg = false;
      noticeExpanded = false;
      copyNote = '';
      concurrency.invalidateNoticeOp();
      draft.consentMethod = '';
      draft.consentAgreed = false;
      resetStartInFlight();
      resetDiscardState();
      resetAgendaState();
      resetRecentRefreshState();
      resetLinkTargetsState(true);
      resetLiveNoteState();
      resetRedetectState();
      resetMeetingFormPreferences();
      if (initRecScope !== 'same') {
        await clearSessionLiveNotes(chrome.storage.session).catch(() => undefined);
      }
      if (notice !== T.signingIn) notice = '';
    }
    await syncSessionLiveNotes(initRec, initRecScope);
    if (!pass.isCurrent()) return null;
    let bannerPlaced = false;
    const takeNoticeBanner = (): Node | null => {
      if (bannerPlaced || !notice) return null;
      bannerPlaced = true;
      return noticeBanner();
    };
    const view = h('div', { class: 'shell' });
    const account = activeAccount(state);
    if (!account) {
      const recovery = buildRecoveryBanners(rawRecording, rawLost, state, null, pass.onMount);
      const banner = takeNoticeBanner();
      view.append(...recovery.nodes, ...(banner ? [banner] : []), ...signInView(state));
    } else {
      const preliminary = buildRecoveryBanners(rawRecording, rawLost, state, null, pass.onMount);
      if (preliminary.nodes.length > 0 && pass.isCurrent()) {
        const shell = h('div', { class: 'shell' });
        shell.append(
          h('div', { class: 'topbar' }, h('img', { class: 'topbar-logo', src: 'icons/icon-32.png', alt: '', width: '24', height: '24' }), h('h1', {}, T.title)),
          ...preliminary.nodes,
        );
        const banner = noticeBanner();
        if (banner) shell.append(banner);
        root.replaceChildren(shell);
        for (const run of pass.onMount.splice(0)) run();
      }
      view.append(...(await signedInView(state, pass.onMount, tabs[0], Boolean(initRec), takeNoticeBanner, pass.isCurrent)));
    }
    if (!pass.isCurrent()) return null;
    return () => {
      clearTicker();
      const leftoverBanner = takeNoticeBanner();
      if (leftoverBanner) view.append(leftoverBanner);
      root.replaceChildren(view);
      if (notice) {
        const bannerEl = document.getElementById('popup-notice') as
          | (HTMLElement & { scrollIntoView?: (options?: ScrollIntoViewOptions) => void })
          | null;
        bannerEl?.scrollIntoView?.({ block: 'nearest' });
      }
    };
  });
}

function signInView(state: State): Node[] {
  return [
    h(
      'div',
      { class: 'signin-card' },
      h(
        'div',
        { class: 'signin-header' },
        h('img', { class: 'signin-logo', src: 'icons/icon-32.png', alt: '', width: '28', height: '28' }),
        h('h1', { class: 'signin-title' }, T.title),
      ),
      h('p', { class: 'signin-subtitle' }, T.signInSubtitle),
      h(
        'button',
        {
          class: 'primary btn-block btn-lg',
          id: 'sign-in',
          disabled: signInBusy,
          'aria-busy': signInBusy ? 'true' : undefined,
          onclick: () => void signIn(state),
        },
        T.signIn,
      ),
    ),
  ];
}

async function signIn(state: State, withAgenda = false): Promise<void> {
  if (signInBusy) return;
  signInBusy = true;
  syncSignInButtonsDisabled(true);
  notice = T.signingIn;
  try {
    await render();
    const [config, unifiedConnect] = await Promise.all([
      createClient(state.apiAddress, null)
        .config({ signal: AbortSignal.timeout(CONFIG_DISCOVERY_TIMEOUT_MS) })
        .catch(() => null),
      probeUnifiedConnect(state.appAddress),
    ]);
    const connectPath = unifiedConnect ? UNIFIED_CONNECT_PATH : LEGACY_CONNECT_PATH;
    const scopesToAsk = resolveSignInScopes(config?.modules);
    const askAgenda = withAgenda && scopesToAsk.includes('meetings');
    const pkce = await newPkce();
    // Open /connect (or legacy /-/extension/connect on older servers) on the App origin in a normal tab when covered
    // by web_accessible_resources (#4662, #8624), falling back to chrome.identity.launchWebAuthFlow otherwise; exchange
    // the code strictly at state.apiAddress.
    const tabRedirect = chrome.runtime.getURL(CONNECTED_PAGE);
    if (tabSignInCovers(chrome.runtime.getManifest(), state.appAddress) && isExtensionPageAddress(tabRedirect)) {
      const pending: PendingSignIn = {
        verifier: pkce.verifier,
        state: pkce.state,
        appAddress: state.appAddress,
        apiAddress: state.apiAddress,
        redirect: tabRedirect,
        notesAsked: scopesToAsk.includes(NOTES_SCOPE),
        ...(unifiedConnect ? { unifiedDone: true } : {}),
        startedAt: Date.now(),
      };
      await chrome.storage.session.set({ [PENDING_KEY]: pending });
      try {
        await chrome.tabs.create({ url: connectUrl(state.appAddress, pkce, tabRedirect, deviceName(navigator.userAgent), askAgenda, scopesToAsk, connectPath) });
        notice = '';
        return;
      } catch {
        await chrome.storage.session.remove(PENDING_KEY).catch(() => undefined);
      }
    }
    const redirect = chrome.identity.getRedirectURL('connect');
    const returned = await chrome.identity.launchWebAuthFlow({
      url: connectUrl(state.appAddress, pkce, redirect, deviceName(navigator.userAgent), askAgenda, scopesToAsk, connectPath),
      interactive: true,
    });
    const result = returned ? parseConnectResult(returned, pkce, redirect) : { error: 'invalid' };
    if ('error' in result) {
      notice = result.error === 'access_denied' ? T.signInDenied : T.signInFailed;
    } else {
      const done = await createClient(state.apiAddress, null).exchangeCode(result.code, pkce.verifier);
      await rememberNotesExcluded(
        chrome.storage.session,
        done.orgId,
        scopesToAsk.includes(NOTES_SCOPE) && !done.scopes.includes(NOTES_SCOPE),
      ).catch(() => undefined);
      const next = withAccount(await loadState(area), {
        orgId: done.orgId,
        orgSlug: result.org,
        ...(result.orgName ? { orgName: result.orgName } : {}),
        token: done.token,
        expiresAt: done.expiresAt,
        ...(done.tokenId ? { tokenId: done.tokenId } : {}),
      });
      captureDrafts.syncState(next);
      resetStartInFlight();
      resetAgendaState();
      resetRecentRefreshState();
      resetLinkTargetsState(true);
      resetDiscardState();
      resetLiveNoteState();
      await clearSessionLiveNotes(chrome.storage.session).catch(() => undefined);
      resetMeetingDraftIsolation();
      await saveState(area, next);
      notice = '';
    }
  } catch {
    notice = T.signInFailed;
  } finally {
    signInBusy = false;
    syncSignInButtonsDisabled(false);
    await render().catch(() => undefined);
  }
}

async function signedInView(
  state: State,
  onMount: Array<() => void>,
  currentTab?: chrome.tabs.Tab | undefined,
  hasInitRecording = false,
  takeNoticeBanner: () => Node | null = () => null,
  isCurrent: () => boolean = () => true,
): Promise<Node[]> {
  const account = activeAccount(state);
  if (!account) return [];
  const out: Node[] = [];
  const detectedTab = state.enabled.meetings === true && !hasInitRecording ? detectActiveMeetingTab(currentTab) : null;
  const roomCacheKey = detectedTab && currentTab?.id !== undefined && currentTab.url ? `${currentTab.id}\0${currentTab.url}` : null;
  const roomTitlePromise =
    detectedTab && currentTab?.id !== undefined
      ? roomCacheKey && cachedRoomTitle?.key === roomCacheKey
        ? Promise.resolve(cachedRoomTitle.title)
        : extractLiveMeetingTitle(currentTab, {
            permissions: chrome.permissions,
            scripting: chrome.scripting,
          }).then((title) => {
            if (title && roomCacheKey) cachedRoomTitle = { key: roomCacheKey, title };
            return title;
          })
      : Promise.resolve(null);
  const orgs = Object.values(state.accounts);
  const picker = h('select', {
    id: 'org',
    class: 'org-select',
    'aria-label': T.org,
    disabled: accountOpBusy,
    onchange: () => {
      const targetOrgId = picker.value;
      void runAccountOp(async () => {
        const current = await loadState(area);
        if (!Object.hasOwn(current.accounts, targetOrgId)) return;
        if (targetOrgId !== current.activeOrg) {
          notice = '';
          resetStartInFlight();
          resetAgendaState();
          resetRecentRefreshState();
          resetLinkTargetsState(true);
          resetDiscardState();
          resetLiveNoteState();
          await clearSessionLiveNotes(chrome.storage.session).catch(() => undefined);
          resetMeetingDraftIsolation();
        }
        const latest = await loadState(area);
        if (!Object.hasOwn(latest.accounts, targetOrgId)) return;
        const next = { ...latest, activeOrg: targetOrgId };
        captureDrafts.syncState(next);
        await saveState(area, next);
      });
    },
  }, ...orgs.map((a) => h('option', { value: a.orgId, selected: a.orgId === account.orgId }, a.orgName?.trim() || a.orgSlug)));

  const topbar = h(
    'div',
    { class: 'topbar' },
    h('img', { class: 'topbar-logo', src: 'icons/icon-32.png', alt: '', width: '24', height: '24' }),
    picker,
    h(
      'div',
      { class: 'topbar-actions' },
      h(
        'button',
        {
          class: 'btn-icon',
          id: 'add-org',
          title: T.addOrg,
          'aria-label': T.addOrg,
          disabled: signInBusy,
          'aria-busy': signInBusy ? 'true' : undefined,
          onclick: () => void signIn(state),
        },
        '+',
      ),
      h(
        'button',
        {
          class: 'btn-icon',
          id: 'sign-out',
          title: T.signOut,
          'aria-label': T.signOut,
          disabled: accountOpBusy,
          'aria-busy': accountOpBusy ? 'true' : undefined,
          onclick: () => {
            const targetOrgId = account.orgId;
            void runAccountOp(async () => {
              const current = await loadState(area);
              if (!Object.hasOwn(current.accounts, targetOrgId)) return;
              resetStartInFlight();
              resetAgendaState();
              resetRecentRefreshState();
              resetLinkTargetsState(true);
              captureDrafts.clearScope(current.apiAddress, targetOrgId);
              await clearRecentMeetingsForOrg(area, {
                appAddress: current.appAddress,
                apiAddress: current.apiAddress,
                orgId: targetOrgId,
              }).catch(() => undefined);
              resetDiscardState();
              resetLiveNoteState();
              await clearSessionLiveNotes(chrome.storage.session).catch(() => undefined);
              notice = '';
              const latest = await loadState(area);
              const next = withoutAccount(latest, targetOrgId);
              captureDrafts.syncState(next);
              resetMeetingDraftIsolation();
              await saveState(area, next);
              if (!activeAccount(next)) {
                await clearLastConsentMethod(area).catch(() => undefined);
                await clearLastSummaryTemplate(area).catch(() => undefined);
              }
            });
          },
        },
        h('span', { class: 'icon-signout', 'aria-hidden': 'true' }),
      ),
    ),
  );
  out.push(topbar);
  onMount.push(() => {
    if (accountOpBusy) syncAccountControlsDisabled(true);
    if (signInBusy) syncSignInButtonsDisabled(true);
    if (permissionActionBusy) syncPermissionActionButtonsDisabled(true);
  });

  let me: Me | null = null;
  let meTransientError = false;
  try {
    me = await createClient(state.apiAddress, account.token).me();
    if (notice === T.loadFailed || notice === T.loadFailedTransient) notice = '';
    const nextOrgName = sanitizeOrgName(me.orgName);
    const tokenChanged = Boolean(me.tokenId && account.tokenId !== me.tokenId);
    const orgNameChanged = Boolean(nextOrgName && account.orgName !== nextOrgName);
    if (me.orgId === account.orgId && (tokenChanged || orgNameChanged)) {
      if (orgNameChanged) {
        for (const child of Array.from(picker.children)) {
          if ((child as HTMLOptionElement).value === account.orgId) {
            child.textContent = nextOrgName;
            break;
          }
        }
      }
      const current = await loadState(area);
      const currentAccount = Object.hasOwn(current.accounts, account.orgId) ? current.accounts[account.orgId] : undefined;
      if (current.apiAddress === state.apiAddress && currentAccount?.token === account.token) {
        const nextTokenId = me.tokenId && currentAccount.tokenId !== me.tokenId ? me.tokenId : currentAccount.tokenId;
        const nextSavedOrgName = nextOrgName && currentAccount.orgName !== nextOrgName ? nextOrgName : currentAccount.orgName;
        if (nextTokenId !== currentAccount.tokenId || nextSavedOrgName !== currentAccount.orgName) {
          await saveState(area, {
            ...current,
            accounts: {
              ...current.accounts,
              [account.orgId]: {
                ...currentAccount,
                ...(nextTokenId ? { tokenId: nextTokenId } : {}),
                ...(nextSavedOrgName ? { orgName: nextSavedOrgName } : {}),
              },
            },
          }).catch(() => undefined);
        }
      }
    }
  } catch (error) {
    // A token the server no longer accepts is dropped here, so the member signs in again; rebuild from the signed-out state immediately so stale tokenId cannot leak banners (#4725).
    if (error instanceof LudyError && error.status === 401) {
      resetStartInFlight();
      resetAgendaState();
      resetRecentRefreshState();
      resetLinkTargetsState(true);
      captureDrafts.clearScope(state.apiAddress, account.orgId);
      await clearRecentMeetingsForOrg(area, {
        appAddress: state.appAddress,
        apiAddress: state.apiAddress,
        orgId: account.orgId,
      }).catch(() => undefined);
      resetDiscardState();
      resetLiveNoteState();
      await clearSessionLiveNotes(chrome.storage.session).catch(() => undefined);
      const next = withoutAccount(await loadState(area), account.orgId);
      captureDrafts.syncState(next);
      resetAgendaState();
      resetRecentRefreshState();
      resetLinkTargetsState(true);
      resetDiscardState();
      resetMeetingDraftIsolation();
      if (!activeAccount(next)) {
        await clearLastConsentMethod(area).catch(() => undefined);
        await clearLastSummaryTemplate(area).catch(() => undefined);
      }
      await saveState(area, next);
      if (!STOP_NOTICES.has(notice)) notice = T.loadFailed;
      if (activeAccount(next)) return await signedInView(next, onMount, currentTab, hasInitRecording, takeNoticeBanner, isCurrent);
      const recovery = await renderRecoveryBanners(next, null, onMount);
      const banner = takeNoticeBanner();
      return [...recovery.nodes, ...(banner ? [banner] : []), ...signInView(next)];
    }
    meTransientError = true;
    if (!STOP_NOTICES.has(notice) && notice !== T.signingIn) notice = T.loadFailedTransient;
  }
  const [recovery, extractedRoomTitle] = await Promise.all([
    renderRecoveryBanners(state, me, onMount, account.token),
    roomTitlePromise,
  ]);
  out.push(...recovery.nodes);
  if (!me) {
    const banner = takeNoticeBanner();
    if (banner) out.push(banner);
    if (meTransientError) {
      const retryBtn = h(
        'button',
        {
          class: 'primary btn-sm',
          id: 'retry-load',
          onclick: () => {
            (retryBtn as HTMLButtonElement).disabled = true;
            if (!STOP_NOTICES.has(notice)) notice = '';
            void render();
          },
        },
        T.retryLoad,
      );
      out.push(
        h(
          'div',
          { class: 'card', id: 'me-load-error' },
          h('p', { class: 'note' }, T.loadFailedTransientHint),
          h(
            'div',
            { class: 'row' },
            retryBtn,
            h(
              'button',
              {
                class: 'btn-secondary btn-sm',
                id: 'reauth-sign-in',
                disabled: signInBusy,
                'aria-busy': signInBusy ? 'true' : undefined,
                onclick: () => void signIn(state),
              },
              T.signInAgain,
            ),
          ),
        ),
      );
    }
    return out;
  }
  if (recovery.hasRecording) {
    const banner = takeNoticeBanner();
    if (banner) out.push(banner);
  }
  const features = visibleFeatures(me);
  let showNotesAsk = false;
  if (
    !me.scopes.includes(NOTES_SCOPE) &&
    !(await loadNotesExcluded(chrome.storage.session).catch(() => new Set<string>())).has(account.orgId)
  ) {
    if (serverModules?.apiAddress !== state.apiAddress) {
      serverModules = {
        apiAddress: state.apiAddress,
        promise: createClient(state.apiAddress, null)
          .config({ signal: AbortSignal.timeout(CONFIG_DISCOVERY_TIMEOUT_MS) })
          .then((c) => c.modules ?? null)
          .catch(() => {
            if (serverModules?.apiAddress === state.apiAddress) serverModules = null;
            return null;
          }),
      };
    }
    const installed = await serverModules.promise;
    showNotesAsk = Boolean(installed?.includes(NOTES_SCOPE));
  }
  const hasMeetings = features.some((f) => f.id === 'meetings');
  const hasNotes = features.some((f) => f.id === 'notes');
  if (!recovery.hasRecording && !hasMeetings && !hasNotes) {
    const banner = takeNoticeBanner();
    if (banner) out.push(banner);
  }
  if (features.length === 0 && !showNotesAsk) out.push(h('div', { class: 'card' }, h('p', { class: 'note' }, T.noFeatures)));
  if (showNotesAsk) {
    out.push(
      h(
        'div',
        { class: 'card', id: 'notes-ask' },
        h('p', { class: 'note' }, T.notesAskNote),
        h(
          'button',
          {
            class: 'btn-secondary btn-sm',
            id: 'notes-reconnect',
            disabled: signInBusy,
            'aria-busy': signInBusy ? 'true' : undefined,
            onclick: () => void signIn(state, me.scopes.includes(AGENDA_SCOPE)),
          },
          T.notesReconnect,
        ),
      ),
    );
  }

  const useMeetingsBanner = hasMeetings && !recovery.hasRecording && (!hasNotes || activePanelTab === 'meetings');
  const useNotesBanner = hasNotes && !recovery.hasRecording && (!hasMeetings || activePanelTab === 'notes');
  const meetingsNodes = hasMeetings
    ? await meetingsView(
        state,
        me,
        account.token,
        recovery.hasRecording,
        onMount,
        hasNotes && !recovery.hasRecording,
        { ...(currentTab ? { currentTab } : {}), detectedTab, extractedRoomTitle },
        useMeetingsBanner ? takeNoticeBanner : undefined,
        isCurrent,
      )
    : [];
  const notesNodes = hasNotes
    ? await notesView(state, account.orgId, account.token, meetingsNodes.length > 0, useNotesBanner ? takeNoticeBanner : undefined)
    : [];

  if (meetingsNodes.length > 0 && notesNodes.length > 0) {
    const meetingsPanel = h('div', { class: 'stack-sm', id: 'panel-meetings', role: 'tabpanel', 'aria-labelledby': 'tab-meetings', hidden: activePanelTab !== 'meetings' }, ...meetingsNodes);
    const notesPanel = h('div', { class: 'stack-sm', id: 'panel-notes', role: 'tabpanel', 'aria-labelledby': 'tab-notes', hidden: activePanelTab !== 'notes' }, ...notesNodes);
    const tabMeetings = h('button', {
      id: 'tab-meetings',
      type: 'button',
      role: 'tab',
      tabindex: activePanelTab === 'meetings' ? '0' : '-1',
      class: activePanelTab === 'meetings' ? 'active-tab' : undefined,
      'aria-selected': activePanelTab === 'meetings' ? 'true' : 'false',
      'aria-controls': 'panel-meetings',
    }, T.meetingsTab);
    const tabNotes = h('button', {
      id: 'tab-notes',
      type: 'button',
      role: 'tab',
      tabindex: activePanelTab === 'notes' ? '0' : '-1',
      class: activePanelTab === 'notes' ? 'active-tab' : undefined,
      'aria-selected': activePanelTab === 'notes' ? 'true' : 'false',
      'aria-controls': 'panel-notes',
    }, T.notesTab);

    const selectTab = (nextTab: 'meetings' | 'notes', focusTab = false) => {
      if (nextTab !== activePanelTab && notice && notice !== T.uploading && notice !== T.signingIn) {
        notice = '';
        document.getElementById('popup-notice')?.remove();
      }
      activePanelTab = nextTab;
      const isMeetings = nextTab === 'meetings';
      tabMeetings.className = isMeetings ? 'active-tab' : '';
      tabMeetings.setAttribute('aria-selected', isMeetings ? 'true' : 'false');
      tabMeetings.setAttribute('tabindex', isMeetings ? '0' : '-1');
      tabNotes.className = isMeetings ? '' : 'active-tab';
      tabNotes.setAttribute('aria-selected', isMeetings ? 'false' : 'true');
      tabNotes.setAttribute('tabindex', isMeetings ? '-1' : '0');
      meetingsPanel.hidden = !isMeetings;
      notesPanel.hidden = isMeetings;
      if (focusTab) (isMeetings ? tabMeetings : tabNotes).focus();
    };
    const handleTabKey = (current: 'meetings' | 'notes', event: KeyboardEvent) => {
      let nextTab: 'meetings' | 'notes' | null = null;
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        nextTab = current === 'meetings' ? 'notes' : 'meetings';
      } else if (event.key === 'Home') {
        nextTab = 'meetings';
      } else if (event.key === 'End') {
        nextTab = 'notes';
      }
      if (!nextTab) return;
      event.preventDefault();
      selectTab(nextTab, true);
    };
    tabMeetings.addEventListener('click', () => selectTab('meetings'));
    tabNotes.addEventListener('click', () => selectTab('notes'));
    tabMeetings.addEventListener('keydown', (e) => handleTabKey('meetings', e));
    tabNotes.addEventListener('keydown', (e) => handleTabKey('notes', e));

    out.push(
      h('div', { class: 'segmented', role: 'tablist' }, tabMeetings, tabNotes),
      meetingsPanel,
      notesPanel,
    );
  } else {
    out.push(...meetingsNodes, ...notesNodes);
  }

  out.push(...(await pendingView(state, me, account.token)));
  return out;
}

async function notesView(
  state: State,
  orgId: string,
  token: string,
  hideHeading = false,
  takeNoticeBanner: () => Node | null = () => null,
): Promise<Node[]> {
  const clipperGranted = await chrome.permissions.contains({ permissions: [...WEB_CLIPPER_PERMISSIONS] }).catch(() => false);
  const clipperOn = clipperGranted && state.enabled.clipper === true;
  const scopeState = captureDrafts.get(state.apiAddress, orgId);
  const captureDraft = scopeState.draft;
  const notesStatus = scopeState.status;
  const notesBusy = scopeState.busy;
  const isNote = captureDraft.kind === 'note';

  const modeNoteBtn = h('button', {
    type: 'button',
    id: 'mode-note',
    class: isNote ? 'active-tab' : undefined,
    'aria-pressed': isNote ? 'true' : 'false',
    disabled: notesBusy,
    onclick: () => void ((captureDraft.kind = 'note'), (scopeState.status = ''), (notice = ''), render()),
  }, T.captureModeNote);
  const modeTodoBtn = h('button', {
    type: 'button',
    id: 'mode-todo',
    class: !isNote ? 'active-tab' : undefined,
    'aria-pressed': !isNote ? 'true' : 'false',
    disabled: notesBusy,
    onclick: () => void ((captureDraft.kind = 'todo'), (scopeState.status = ''), (notice = ''), render()),
  }, T.captureModeTodo);

  const titleInput = h('input', {
    type: 'text',
    id: 'capture-title',
    value: captureDraft.title,
    maxlength: isNote ? String(CLIP_TITLE_MAX) : '300',
    disabled: notesBusy,
    placeholder: isNote ? T.captureTitleNotePlaceholder : T.captureTitleTodoPlaceholder,
  });
  titleInput.addEventListener('input', () => void (captureDraft.title = titleInput.value));

  const bodyFields: Node[] = [];
  if (isNote) {
    const bodyInput = h('textarea', {
      id: 'capture-body',
      maxlength: String(CLIP_BODY_MAX),
      disabled: notesBusy,
      placeholder: T.captureBodyPlaceholder,
    }, captureDraft.body);
    bodyInput.addEventListener('input', () => void (captureDraft.body = bodyInput.value));
    const tagsInput = h('input', {
      type: 'text',
      id: 'capture-tags',
      value: captureDraft.tags,
      disabled: notesBusy,
      placeholder: T.captureTagsPlaceholder,
    });
    tagsInput.addEventListener('input', () => void (captureDraft.tags = tagsInput.value));
    bodyFields.push(
      h('div', {}, h('label', { class: 'block', for: 'capture-body' }, T.captureBody), bodyInput),
      h('div', {}, h('label', { class: 'block', for: 'capture-tags' }, T.captureTags), tagsInput),
    );
  } else {
    const detailsInput = h('textarea', {
      id: 'capture-details',
      maxlength: '10000',
      disabled: notesBusy,
      placeholder: T.captureDetailsPlaceholder,
    }, captureDraft.details);
    detailsInput.addEventListener('input', () => void (captureDraft.details = detailsInput.value));
    const dueInput = h('input', {
      type: 'date',
      id: 'capture-due',
      min: '0001-01-01',
      max: '9999-12-31',
      value: captureDraft.dueOn,
      disabled: notesBusy,
    });
    dueInput.addEventListener('input', () => void (captureDraft.dueOn = dueInput.value));
    bodyFields.push(
      h('div', {}, h('label', { class: 'block', for: 'capture-details' }, T.captureDetails), detailsInput),
      h('div', {}, h('label', { class: 'block', for: 'capture-due' }, T.captureDueOn), dueInput),
    );
  }

  const safeSourceUrl = captureDraft.sourceUrl ? sanitizeDisplayTitle(captureDraft.sourceUrl) : '';
  const sourceChip = safeSourceUrl
    ? h(
        'div',
        { class: 'source-chip', id: 'capture-source' },
        h('span', {}, T.captureSourceLabel.replace('{url}', () => safeSourceUrl)),
        h(
          'button',
          {
            type: 'button',
            id: 'capture-source-clear',
            class: 'btn-ghost btn-sm',
            disabled: notesBusy,
            'aria-label': T.captureSourceClear,
            onclick: () => void ((captureDraft.sourceUrl = null), render()),
          },
          'x',
        ),
      )
    : null;

  const clipperToggle = h('input', {
    type: 'checkbox',
    id: 'clipper-toggle',
    checked: clipperOn,
    disabled: notesBusy || permissionActionBusy || starting,
    'aria-busy': permissionActionBusy ? 'true' : undefined,
  });
  clipperToggle.addEventListener('change', () => void toggleWebClipper(clipperToggle.checked, state.apiAddress, orgId));

  const clipperPermDetails = h(
    'details',
    { class: 'perm-disclosure', ...(clipperPermExpanded ? { open: true } : {}) },
    h('summary', { class: 'disclosure-summary' }, T.clipperPermSummary),
    h('p', { class: 'note perm-disclosure-body' }, T.clipperPermDetail),
  );
  clipperPermDetails.addEventListener('toggle', () => {
    clipperPermExpanded = (clipperPermDetails as HTMLDetailsElement).open;
  });

  const clipperControls: Node[] = [
    h(
      'div',
      { class: 'clipper-box', id: 'clipper-box' },
      h('div', { class: 'check-row' }, clipperToggle, h('label', { for: 'clipper-toggle' }, T.clipperToggle)),
      h('p', { class: 'note' }, T.clipperHint),
      clipperPermDetails,
      ...(clipperOn
        ? [
            h(
              'div',
              { class: 'clipper-actions' },
              h('button', {
                type: 'button',
                class: 'primary btn-sm',
                id: 'clip-now',
                disabled: notesBusy,
                onclick: () => void clipCurrentPage(state, orgId, token, 'save'),
              }, T.clipNowButton),
              h('button', {
                type: 'button',
                class: 'btn-secondary btn-sm',
                id: 'clip-fill',
                disabled: notesBusy,
                onclick: () => void clipCurrentPage(state, orgId, token, 'fill'),
              }, T.clipFillButton),
            ),
          ]
        : []),
    ),
  ];

  return [
    h('h2', { class: hideHeading ? 'sr-only' : undefined }, T.notesTitle),
    h(
      'div',
      { class: 'capture-box', id: 'notes-capture' },
      h('div', { class: 'tabs' }, modeNoteBtn, modeTodoBtn),
      h('p', { class: 'note', id: 'notes-privacy-hint' }, T.notesPrivacyHint),
      h('div', {}, h('label', { class: 'block', for: 'capture-title' }, isNote ? T.captureTitleNote : T.captureTitleTodo), titleInput),
      ...bodyFields,
      sourceChip,
      takeNoticeBanner(),
      h('button', {
        type: 'button',
        class: 'primary btn-block',
        id: 'capture-save',
        disabled: notesBusy,
        onclick: () => void saveQuickCapture(state, orgId, token),
      }, isNote ? T.captureSaveNote : T.captureSaveTodo),
      ...clipperControls,
      notesStatus ? h('p', { class: 'note', id: 'notes-status', role: 'status' }, notesStatus) : null,
    ),
  ];
}

async function toggleWebClipper(enable: boolean, apiAddress: string, orgId: string): Promise<void> {
  if (permissionActionBusy || starting) {
    const toggleEl = document.getElementById('clipper-toggle') as HTMLInputElement | null;
    if (toggleEl) toggleEl.checked = !enable;
    return;
  }
  permissionActionBusy = true;
  syncPermissionActionButtonsDisabled(true);
  const expectedKey = `${apiAddress}\u0000${orgId}`;
  let beforeScope: ActiveAccountScope | null = null;
  const isStillActiveOrg = (after: ActiveAccountScope | null): boolean =>
    after !== null
      ? after.apiAddress === apiAddress &&
        after.orgId === orgId &&
        (beforeScope === null || sameActiveAccountScope(beforeScope, after))
      : captureDrafts.activeKey() === expectedKey;
  try {
    beforeScope = await readActiveAccountScope();
    if (beforeScope !== null && (beforeScope.apiAddress !== apiAddress || beforeScope.orgId !== orgId)) {
      return;
    }
    notice = '';
    await activeTab.captureBaseline(chrome.permissions);
    const scopeState = captureDrafts.get(apiAddress, orgId);
    scopeState.status = '';
    if (enable) {
      // Only asks Chrome for activeTab + scripting on this explicit toggle click.
      const granted = await chrome.permissions.request({ permissions: [...WEB_CLIPPER_PERMISSIONS] }).catch(() => false);
      activeTab.onWebClipperToggled(true, granted);
      const latest = await loadState(area);
      await saveState(area, withFeature(latest, 'clipper', granted));
      const afterScope = await readActiveAccountScope();
      if (!granted && isStillActiveOrg(afterScope)) notice = T.clipperPermissionDenied;
    } else {
      const current = await loadState(area);
      const remove = permissionsToRemove('clipper', current.enabled);
      if (remove.length > 0) await chrome.permissions.remove({ permissions: remove }).catch(() => false);
      await activeTab.onPermissionsRemoved(remove, chrome.permissions);
      activeTab.onWebClipperToggled(false, false);
      const latest = await loadState(area);
      const latestAcc = activeAccount(latest);
      const afterScope: ActiveAccountScope = {
        appAddress: latest.appAddress,
        apiAddress: latest.apiAddress,
        orgId: latestAcc?.orgId ?? null,
        tokenId: latestAcc?.tokenId ?? null,
      };
      if (isStillActiveOrg(afterScope)) {
        scopeState.draft.sourceUrl = null;
      }
      await saveState(area, withFeature(latest, 'clipper', false));
    }
  } catch {
    const afterScope = await readActiveAccountScope();
    if (isStillActiveOrg(afterScope)) {
      notice = enable ? T.clipperPermissionDenied : T.clipFailed;
    }
  } finally {
    permissionActionBusy = false;
    syncPermissionActionButtonsDisabled(false);
    await render().catch(() => undefined);
  }
}

function matchesCaptureAccountScope(
  current: ActiveAccountScope | null,
  state: State,
  orgId: string,
): boolean {
  if (
    current === null ||
    current.appAddress !== state.appAddress ||
    current.apiAddress !== state.apiAddress ||
    current.orgId !== orgId
  ) {
    return false;
  }
  const expectedAcc = Object.hasOwn(state.accounts, orgId) ? state.accounts[orgId] : undefined;
  if (!expectedAcc) return false;
  if (expectedAcc.tokenId !== undefined && current.tokenId !== expectedAcc.tokenId) {
    return false;
  }
  return true;
}

async function clipCurrentPage(state: State, orgId: string, token: string, action: 'save' | 'fill'): Promise<void> {
  const started = captureDrafts.beginOp(state.apiAddress, orgId);
  if (!started) return;
  const { scope, op } = started;
  if (op.isActive()) notice = '';
  scope.status = T.clipping;
  try {
    await render();
    const captured = await captureActiveTab({
      permissions: chrome.permissions,
      tabs: chrome.tabs,
      scripting: chrome.scripting,
      clicked: true,
      activeTabJustGranted: activeTab.isJustGranted(),
    });
    if (!op.isLive()) return;
    if (!captured.ok) {
      scope.status = '';
      if (op.isActive()) {
        notice =
          captured.reason === 'permission'
            ? T.clipperPermissionDenied
            : captured.reason === 'reopenNeeded'
              ? T.clipReopenRequired
              : captured.reason === 'unsupportedUrl'
                ? T.clipUnsupportedUrl
                : T.clipFailed;
      }
      return;
    }
    activeTab.onCaptureSucceeded();
    if (action === 'fill') {
      scope.draft.kind = 'note';
      scope.draft.title = captured.clip.title;
      scope.draft.body = captured.clip.body;
      scope.draft.sourceUrl = captured.clip.sourceUrl;
      scope.status = T.clipFilled;
      return;
    }
    const currentScope = await readActiveAccountScope();
    if (!op.isLive()) return;
    if (!matchesCaptureAccountScope(currentScope, state, orgId)) {
      scope.status = '';
      if (currentScope === null && op.isActive()) {
        notice = T.captureSaveFailed;
      }
      return;
    }
    const client = createClient(state.apiAddress, token);
    await client.clipNote({
      title: captured.clip.title,
      body: captured.clip.body,
      sourceUrl: captured.clip.sourceUrl,
    });
    if (!op.isLive()) return;
    scope.status = T.captureSavedNote;
  } catch (error) {
    if (!op.isLive()) return;
    scope.status = '';
    const currentScope = await readActiveAccountScope();
    if (op.isActive() && (currentScope === null || matchesCaptureAccountScope(currentScope, state, orgId))) {
      notice =
        error instanceof LudyError
          ? sanitizeNoticeErrorMessage(error.message, T.captureSaveFailed)
          : T.captureSaveFailed;
    }
  } finally {
    op.end();
    await render().catch(() => undefined);
  }
}

async function saveQuickCapture(state: State, orgId: string, token: string): Promise<void> {
  const scopeState = captureDrafts.get(state.apiAddress, orgId);
  if (scopeState.busy) return;
  const sent = { ...scopeState.draft };
  const title = sanitizeDisplayTitle(sent.title);
  if (!title) {
    scopeState.status = '';
    notice = T.captureTitleRequired;
    await render().catch(() => undefined);
    return;
  }
  const rawDueOn = sent.kind === 'todo' ? sent.dueOn.trim() : '';
  const validDueOn = rawDueOn === '' ? null : parseValidDueOn(rawDueOn);
  if (sent.kind === 'todo' && rawDueOn !== '' && validDueOn === null) {
    scopeState.status = '';
    notice = T.blockers.invalid;
    await render().catch(() => undefined);
    return;
  }
  const started = captureDrafts.beginOp(state.apiAddress, orgId);
  if (!started) return;
  const { scope, op } = started;
  if (op.isActive()) notice = '';
  scope.status = T.captureSaving;
  try {
    await render();
    const currentScope = await readActiveAccountScope();
    if (!op.isLive()) return;
    if (!matchesCaptureAccountScope(currentScope, state, orgId)) {
      scope.status = '';
      if (currentScope === null && op.isActive()) {
        notice = T.captureSaveFailed;
      }
      return;
    }
    const client = createClient(state.apiAddress, token);
    if (sent.kind === 'note') {
      await client.clipNote({
        title,
        body: sent.body,
        tags: parseTagsInput(sent.tags),
        sourceUrl: sent.sourceUrl,
      });
      if (!op.isLive()) return;
      if (scope.draft.title === sent.title) scope.draft.title = '';
      if (scope.draft.body === sent.body) scope.draft.body = '';
      if (scope.draft.tags === sent.tags) scope.draft.tags = '';
      if (scope.draft.sourceUrl === sent.sourceUrl) scope.draft.sourceUrl = null;
      scope.status = T.captureSavedNote;
    } else {
      await client.quickCaptureTodo({
        title,
        details: sent.details,
        dueOn: validDueOn,
        sourceUrl: sent.sourceUrl,
      });
      if (!op.isLive()) return;
      if (scope.draft.title === sent.title) scope.draft.title = '';
      if (scope.draft.details === sent.details) scope.draft.details = '';
      if (scope.draft.dueOn === sent.dueOn) scope.draft.dueOn = '';
      if (scope.draft.sourceUrl === sent.sourceUrl) scope.draft.sourceUrl = null;
      scope.status = T.captureSavedTodo;
    }
  } catch (error) {
    if (!op.isLive()) return;
    scope.status = '';
    const currentScope = await readActiveAccountScope();
    if (op.isActive() && (currentScope === null || matchesCaptureAccountScope(currentScope, state, orgId))) {
      notice =
        error instanceof LudyError
          ? sanitizeNoticeErrorMessage(error.message, T.captureSaveFailed)
          : T.captureSaveFailed;
    }
  } finally {
    op.end();
    await render().catch(() => undefined);
  }
}

interface LiveCallProbe {
  currentTab?: chrome.tabs.Tab | undefined;
  detectedTab: DetectedMeeting | null;
  extractedRoomTitle: string | null;
}

async function meetingsView(
  state: State,
  me: Me,
  token: string,
  hasActiveRecording: boolean,
  onMount: Array<() => void>,
  hideHeading = false,
  liveCall: LiveCallProbe = { detectedTab: null, extractedRoomTitle: null },
  takeNoticeBanner: () => Node | null = () => null,
  isCurrent: () => boolean = () => true,
): Promise<Node[]> {
  if (hasActiveRecording) return [];
  const out: Node[] = [h('h2', { class: hideHeading ? 'sr-only' : undefined }, T.meetings)];
  const coreGranted = await chrome.permissions.contains({ permissions: [...MEETINGS_CORE_PERMISSIONS] }).catch(() => false);
  if (!coreGranted || state.enabled.meetings !== true) {
    const meetingsPermDetails = h(
      'details',
      { class: 'perm-disclosure', ...(meetingsPermExpanded ? { open: true } : {}) },
      h('summary', { class: 'disclosure-summary' }, T.meetingsPermSummary),
      h('p', { class: 'note perm-disclosure-body' }, T.meetingsPermDetail),
    );
    meetingsPermDetails.addEventListener('toggle', () => {
      meetingsPermExpanded = (meetingsPermDetails as HTMLDetailsElement).open;
    });
    out.push(
      h(
        'div',
        { class: 'card' },
        h('p', { class: 'note' }, T.meetingsNote),
        meetingsPermDetails,
        takeNoticeBanner(),
        h(
          'button',
          {
            class: 'primary btn-block btn-lg',
            id: 'meetings-on',
            disabled: permissionActionBusy || starting,
            'aria-busy': permissionActionBusy ? 'true' : undefined,
            onclick: () => void turnOn(),
          },
          T.meetingsOn,
        ),
      ),
    );
    out.push(...(await recentMeetingsView(state, me, token, onMount)));
    return out;
  }

  const [autoDetectGranted, micReadiness, preRecordPromptEnabled] = await Promise.all([
    chrome.permissions
      .contains({
        permissions: [...MEETINGS_OPTIONAL_PERMISSIONS],
        origins: [...MEETINGS_OPTIONAL_HOST_PERMISSIONS],
      })
      .catch(() => false),
    queryMicReadiness(),
    loadPreRecordPromptEnabled(area),
  ]);
  if (!isCurrent()) return out;

  const { currentTab, detectedTab, extractedRoomTitle } = liveCall;
  const tabCaptureStatus = diagnoseActiveTabCapture(currentTab);
  if (detectedTab) {
    const detail = resolveLiveBannerDetail(detectedTab, currentTab?.title, extractedRoomTitle);
    const platformName = meetingPlatformLabel(detectedTab.platform);
    const bannerBase = T.liveCallBanner.replace('{platform}', platformName);
    const bannerText = detail ? `${bannerBase} · ${detail}` : bannerBase;
    const statusClass =
      redetectStatusTone === 'ok'
        ? 'note live-redetect-status is-ok'
        : redetectStatusTone === 'warn'
          ? 'note live-redetect-status is-warn'
          : 'note live-redetect-status';
    out.push(
      h(
        'div',
        { class: 'live-call-stack' },
        h(
          'div',
          { class: 'live-call-banner', id: 'live-call-banner' },
          h('span', { class: 'live-call-dot', 'aria-hidden': 'true' }),
          h('span', { class: 'live-call-text', id: 'live-call-text', title: bannerText }, bannerText),
          h(
            'button',
            {
              type: 'button',
              class: 'live-call-redetect',
              id: 'live-redetect',
              'aria-label': T.liveRedetectLabel,
              ...(redetectBusy || starting ? { disabled: true } : {}),
              ...(redetectBusy ? { 'aria-busy': 'true' } : {}),
              onclick: () => void redetectMeetingTitle(),
            },
            redetectBusy ? T.liveRedetecting : T.liveRedetect,
          ),
        ),
        h(
          'p',
          {
            id: 'live-redetect-status',
            class: statusClass,
            role: 'status',
            'aria-live': 'polite',
            hidden: !redetectStatus,
          },
          redetectStatus,
        ),
      ),
    );
  }
  if (!autoDetectGranted) {
    out.push(
      h(
        'div',
        { class: 'auto-detect-bar', id: 'auto-detect-bar' },
        h(
          'button',
          {
            type: 'button',
            class: 'btn-secondary btn-sm btn-block',
            id: 'enable-auto-detect',
            disabled: permissionActionBusy || starting,
            'aria-busy': permissionActionBusy ? 'true' : undefined,
            onclick: () => void enableAutoDetect(),
          },
          T.enableAutoDetect,
        ),
      ),
    );
  }

  const agenda = await agendaView(state, me, token, onMount, detectedTab !== null);
  out.push(...agenda.beforeCard);

  if (strictOrg) {
    if (!consentMethodLoaded) {
      if (draft.consentMethod === '') {
        const remembered = await loadLastConsentMethod(area, true);
        if (!isCurrent()) return out;
        if (draft.consentMethod === '' && remembered !== '') {
          draft.consentMethod = remembered;
          consentMethodRemembered = true;
        }
      }
      consentMethodLoaded = true;
    }
    if (!isWrittenConsentMethod(draft.consentMethod)) {
      draft.consentMethod = '';
      consentMethodRemembered = false;
    }
  }
  if (!summaryTemplateLoaded) {
    const rememberedTemplate = await loadLastSummaryTemplate(area);
    if (!summaryTemplatePicked) draft.summaryTemplate = rememberedTemplate;
    summaryTemplateLoaded = true;
  }

  // Never latch titleAutoFilled when tab.url was unavailable (for instance before activeTab takes effect).
  const hasReadableTabUrl = typeof currentTab?.url === 'string' && currentTab.url.length > 0;
  if (!titleEditedByUser && hasReadableTabUrl) {
    const suggested = suggestMeetingTitle(currentTab, new Date(), popupLang(), extractedRoomTitle);
    if (suggested && (draft.title === '' || !titleAutoFilled || (titleAutoFilledFallback && extractedRoomTitle !== null))) {
      draft.title = suggested;
      titleAutoFilled = true;
      titleAutoFilledFallback =
        extractedRoomTitle === null &&
        detectedTab !== null &&
        cleanExtractedRoomTitle(detectedTab.platform, currentTab?.title) === null;
    } else if (!titleAutoFilled) {
      titleAutoFilled = true;
      titleAutoFilledFallback = false;
    }
  }

  const initialBlocker = startFormBlocker(draft, strictOrg);
  const startHint = h(
    'p',
    {
      class: 'start-hint',
      id: 'start-hint',
      role: 'status',
      'aria-live': 'polite',
      hidden: initialBlocker === null,
    },
    initialBlocker ? T.blockers[initialBlocker] : '',
  );
  const startBtn = h('button', {
    class: 'primary btn-block btn-lg',
    id: 'start',
    disabled: starting || initialBlocker !== null,
    'aria-busy': starting ? 'true' : undefined,
    'aria-describedby': initialBlocker !== null ? 'start-hint' : undefined,
    onclick: () => void startRecording(),
  }, starting ? T.starting : T.start);
  const syncStartDisabled = () => {
    const blocker = startFormBlocker(draft, strictOrg);
    const blocked = blocker !== null;
    (startBtn as HTMLButtonElement).disabled = starting || blocked;
    if (blocked) {
      startBtn.setAttribute('aria-describedby', 'start-hint');
      startHint.textContent = T.blockers[blocker];
      startHint.hidden = false;
    } else {
      startBtn.removeAttribute?.('aria-describedby');
      startHint.textContent = '';
      startHint.hidden = true;
    }
  };

  const cancelInlineRedetect = () => {
    const wasBusy = redetectBusy;
    const hadStatus = Boolean(redetectStatus);
    resetRedetectState();
    if (wasBusy) {
      const redetectBtn = document.getElementById('live-redetect') as HTMLButtonElement | null;
      if (redetectBtn) {
        redetectBtn.disabled = starting;
        redetectBtn.textContent = T.liveRedetect;
        redetectBtn.removeAttribute?.('aria-busy');
      }
    }
    if (hadStatus) {
      const statusEl = document.getElementById('live-redetect-status');
      if (statusEl) {
        statusEl.textContent = '';
        statusEl.hidden = true;
      }
    }
  };
  const title = h('input', { type: 'text', id: 'title', value: draft.title, maxlength: '200', placeholder: T.meetingTitlePlaceholder });
  title.addEventListener('input', () => {
    draft.title = title.value;
    titleEditedByUser = true;
    titleAutoFilledFallback = false;
    cancelInlineRedetect();
    syncStartDisabled();
  });
  const quickTitleBtn = h(
    'button',
    {
      type: 'button',
      class: 'btn-ghost btn-xs',
      id: 'quick-title',
      onclick: () => {
        draft.title = quickMeetingTitle(new Date(), popupLang());
        titleAutoFilled = true;
        titleEditedByUser = true;
        titleAutoFilledFallback = false;
        title.value = draft.title;
        cancelInlineRedetect();
        syncStartDisabled();
        title.focus();
      },
    },
    T.quickTitle,
  );
  let resolvedLinkTargets: MeetingLinkTargets | null = null;
  const optionsSummaryEl = h('span', { class: 'options-summary', id: 'recording-options-summary' });
  const syncOptionsSummary = () => {
    const projectName = draft.projectId
      ? (resolvedLinkTargets?.projects.find((p) => p.id === draft.projectId)?.name ?? null)
      : null;
    const partyName = draft.partyId
      ? (resolvedLinkTargets?.parties.find((p) => p.id === draft.partyId)?.name ?? null)
      : null;
    const summaryText = formatRecordingOptionsSummary({
      templateLabel: T.summaryTemplates[draft.summaryTemplate],
      languageLabel: T.meetingLanguages[draft.language],
      visibilityLabel: T.meetingVisibilities[draft.visibility],
      projectName,
      partyName,
    });
    optionsSummaryEl.textContent = summaryText;
    optionsSummaryEl.setAttribute('title', summaryText);
  };

  const summaryTemplateSelect = h(
    'select',
    { id: 'summary-template' },
    ...BUILT_IN_SUMMARY_TEMPLATES.map((code) =>
      h('option', { value: code, selected: draft.summaryTemplate === code }, T.summaryTemplates[code]),
    ),
  );
  summaryTemplateSelect.addEventListener('change', () => {
    draft.summaryTemplate = normalizeSummaryTemplate(summaryTemplateSelect.value);
    summaryTemplatePicked = true;
    syncOptionsSummary();
  });
  const languageSelect = h(
    'select',
    { id: 'meeting-language' },
    ...MEETING_LANGUAGES.map((code) =>
      h('option', { value: code, selected: draft.language === code }, T.meetingLanguages[code]),
    ),
  );
  languageSelect.addEventListener('change', () => {
    draft.language = normalizeMeetingLanguage(languageSelect.value);
    syncOptionsSummary();
  });
  const visibilitySelect = h(
    'select',
    { id: 'meeting-visibility' },
    ...MEETING_VISIBILITIES.map((code) =>
      h('option', { value: code, selected: draft.visibility === code }, T.meetingVisibilities[code]),
    ),
  );
  visibilitySelect.addEventListener('change', () => {
    draft.visibility = normalizeMeetingVisibility(visibilitySelect.value);
    syncOptionsSummary();
  });
  // Off by default, and off again for each new recording unless ticked.
  const video = h('input', { type: 'checkbox', id: 'video', checked: draft.keepVideo });
  video.addEventListener('change', () => void (draft.keepVideo = video.checked));
  // Off by default and never remembered: ticked for one recording only.
  const liveNotes = h('input', { type: 'checkbox', id: 'live', checked: draft.liveNotes });
  liveNotes.addEventListener('change', () => void (draft.liveNotes = liveNotes.checked));
  // On by default: shows a dismissible pre-record prompt when Google Meet, Zoom, or Teams opens.
  const preRecordPrompt = h('input', { type: 'checkbox', id: 'pre-record-prompt', checked: preRecordPromptEnabled });
  preRecordPrompt.addEventListener('change', () => {
    const next = preRecordPrompt.checked;
    void savePreRecordPromptEnabled(area, next).catch(() => {
      preRecordPrompt.checked = !next;
    });
  });

  // Hidden by default for standard orgs (1-click recording, owner decision 2026-12-18 #9906). Revealed fail-closed
  // with written methods only after the server refuses with 422 CONSENT_METHOD_NOT_ALLOWED.
  let consentCard: Node | null = null;
  if (strictOrg) {
    const rememberedHint = h(
      'span',
      {
        class: 'consent-remembered',
        id: 'consent-remembered',
        hidden: !(consentMethodRemembered && draft.consentMethod !== ''),
      },
      T.consentRemembered,
    );
    const method = h(
      'select',
      { id: 'method' },
      h('option', { value: '' }, T.consentChoose),
      ...WRITTEN_CONSENT_METHODS.map((m) => h('option', { value: m, selected: draft.consentMethod === m }, T.consentMethods[m])),
    );
    method.addEventListener('change', () => {
      draft.consentMethod = method.value;
      consentMethodRemembered = false;
      rememberedHint.hidden = true;
      syncStartDisabled();
    });
    const agreed = h('input', { type: 'checkbox', id: 'agreed', checked: draft.consentAgreed });
    agreed.addEventListener('change', () => {
      draft.consentAgreed = agreed.checked;
      syncStartDisabled();
    });
    const noticeDetails = h(
      'details',
      { class: 'notice-disclosure', ...(noticeExpanded ? { open: true } : {}) },
      h('summary', {}, T.noticeHeading),
      h('p', { class: 'notice', id: 'notice-text', lang: noticeLang }, RECORDING_NOTICE.text[noticeLang]),
      h(
        'div',
        { class: 'row' },
        h('button', { class: 'btn-secondary btn-sm', id: 'copy-notice', onclick: () => void copyNotice() }, T.noticeCopy),
        h('button', { class: 'btn-ghost btn-sm', id: 'notice-lang', onclick: () => toggleNoticeLanguage() }, otherNoticeLanguage(noticeLang) === 'en' ? T.noticeShowEn : T.noticeShowVi),
      ),
      copyNote ? h('p', { class: 'note', id: 'copy-note', role: 'status' }, copyNote) : null,
      h('p', { class: 'note' }, T.noticeDraft),
    );
    noticeDetails.addEventListener('toggle', () => {
      noticeExpanded = (noticeDetails as HTMLDetailsElement).open;
    });
    consentCard = h(
      'div',
      { class: 'consent' },
      h('div', { class: 'consent-header' }, h('strong', {}, T.consentTitle), h('span', { class: 'badge badge-warn' }, T.consentRequired)),
      h('p', { class: 'note' }, T.consentNotice),
      noticeDetails,
      h(
        'div',
        {},
        h('div', { class: 'field-header' }, h('label', { class: 'block', for: 'method' }, T.consentMethod), rememberedHint),
        method,
      ),
      h('p', { class: 'note', id: 'strict-note' }, T.strictNote),
      h('div', { class: 'check-row' }, agreed, h('label', { for: 'agreed' }, T.consentConfirm)),
    );
  }

  const linkTargetFields: Node[] = [];
  if (me.scopes.includes('meetings')) {
    const linkKey = `${state.apiAddress}\0${me.orgId}\0${me.tokenId}`;
    if (linkTargetsRead?.key !== linkKey) {
      const promise = createClient(state.apiAddress, token)
        .linkTargets({ signal: AbortSignal.timeout(CONFIG_DISCOVERY_TIMEOUT_MS) })
        .catch(() => null);
      const entry = { key: linkKey, promise };
      linkTargetsRead = entry;
      void promise.then((result) => {
        if (!result && linkTargetsRead === entry) linkTargetsRead = null;
      });
    }
    const currentLinkRead = linkTargetsRead;
    const targets = await currentLinkRead.promise;
    if (!targets) {
      if (linkTargetsRead === currentLinkRead) linkTargetsRead = null;
    } else if (linkTargetsRead === currentLinkRead && isCurrent()) {
      const latestScope = await readActiveAccountScope();
      const expectedScope: ActiveAccountScope = {
        appAddress: state.appAddress,
        apiAddress: state.apiAddress,
        orgId: me.orgId,
        tokenId: me.tokenId || null,
      };
      if (
        linkTargetsRead === currentLinkRead &&
        isCurrent() &&
        isSameSignedInScope(expectedScope, latestScope)
      ) {
        resolvedLinkTargets = targets;
        if (draft.projectId && !targets.projects.some((p) => p.id === draft.projectId)) {
          draft.projectId = '';
        }
        if (draft.partyId && !targets.parties.some((p) => p.id === draft.partyId)) {
          draft.partyId = '';
        }
        if (targets.projects.length > 0) {
          const projectSelect = h(
            'select',
            { id: 'link-project' },
            h('option', { value: '' }, T.linkNone),
            ...targets.projects.map((p) => h('option', { value: p.id, selected: draft.projectId === p.id }, p.name)),
          );
          projectSelect.addEventListener('change', () => {
            draft.projectId = projectSelect.value;
            syncOptionsSummary();
          });
          linkTargetFields.push(h('div', {}, h('label', { class: 'block', for: 'link-project' }, T.linkProject), projectSelect));
        }
        if (targets.parties.length > 0) {
          const partySelect = h(
            'select',
            { id: 'link-party' },
            h('option', { value: '' }, T.linkNone),
            ...targets.parties.map((p) => h('option', { value: p.id, selected: draft.partyId === p.id }, p.name)),
          );
          partySelect.addEventListener('change', () => {
            draft.partyId = partySelect.value;
            syncOptionsSummary();
          });
          linkTargetFields.push(h('div', {}, h('label', { class: 'block', for: 'link-party' }, T.linkParty), partySelect));
        }
      }
    }
  }

  syncOptionsSummary();

  const optionsDetails = h(
    'details',
    { class: 'template-disclosure options-disclosure', id: 'recording-options', ...(optionsExpanded ? { open: true } : {}) },
    h(
      'summary',
      { class: 'disclosure-summary options-disclosure-summary' },
      h(
        'span',
        { class: 'options-summary-stack' },
        h('span', { class: 'options-summary-title' }, T.recordingOptions),
        optionsSummaryEl,
      ),
    ),
    h(
      'div',
      { class: 'disclosure-content stack-xs' },
      h('div', {}, h('label', { class: 'block', for: 'summary-template' }, T.summaryTemplate), summaryTemplateSelect),
      h(
        'div',
        { class: 'options-row' },
        h('div', {}, h('label', { class: 'block', for: 'meeting-language' }, T.meetingLanguage), languageSelect),
        h('div', {}, h('label', { class: 'block', for: 'meeting-visibility' }, T.meetingVisibility), visibilitySelect),
      ),
      h('p', { class: 'note note-compact', id: 'meeting-visibility-hint' }, T.meetingVisibilityHint),
      ...linkTargetFields,
    ),
  );
  optionsDetails.addEventListener('toggle', () => {
    optionsExpanded = (optionsDetails as HTMLDetailsElement).open;
  });

  const readinessRows: Node[] = [];
  if (micReadiness !== 'unknown') {
    const micPillClass =
      micReadiness === 'granted'
        ? 'readiness-pill readiness-pill--ok'
        : micReadiness === 'prompt'
          ? 'readiness-pill readiness-pill--warn'
          : 'readiness-pill readiness-pill--danger';
    const micPillText =
      micReadiness === 'granted'
        ? T.readinessMicReady
        : micReadiness === 'prompt'
          ? T.readinessMicPrompt
          : T.readinessMicBlocked;
    readinessRows.push(
      h(
        'div',
        { class: 'readiness-row' },
        h('span', { class: micPillClass, id: 'readiness-mic-pill', 'data-state': micReadiness }, micPillText),
        micReadiness === 'prompt'
          ? h(
              'button',
              {
                type: 'button',
                class: 'btn-secondary readiness-action',
                id: 'readiness-mic-allow',
                onclick: () => openExtensionTab(chrome.runtime.getURL('mic.html')),
              },
              T.readinessMicAllow,
            )
          : null,
      ),
    );
  }
  if (tabCaptureStatus === 'restricted') {
    readinessRows.push(
      h('p', { class: 'readiness-tab-warning', id: 'readiness-tab-warning', role: 'status' }, T.readinessTabRestricted),
    );
  }
  const readinessStrip =
    readinessRows.length > 0
      ? h(
          'div',
          { class: 'readiness-strip', id: 'readiness-strip', role: 'region', 'aria-label': T.readinessLabel },
          ...readinessRows,
        )
      : null;

  out.push(
    h(
      'div',
      { class: 'card start-card' },
      h(
        'div',
        { class: 'start-title-group' },
        h('div', { class: 'field-header' }, h('label', { class: 'block', for: 'title' }, T.meetingTitle), quickTitleBtn),
        title,
      ),
      optionsDetails,
      consentCard,
      h(
        'div',
        { class: 'start-toggles' },
        h(
          'div',
          { class: 'checks-row' },
          h('div', { class: 'check-row' }, video, h('label', { for: 'video' }, T.withVideo)),
          h('div', { class: 'check-row' }, liveNotes, h('label', { for: 'live' }, T.liveNotes)),
        ),
        h('p', { class: 'note note-compact' }, T.liveNotesHint),
        h('div', { class: 'check-row' }, preRecordPrompt, h('label', { for: 'pre-record-prompt' }, T.preRecordPromptToggle)),
      ),
      startHint,
      takeNoticeBanner(),
      startBtn,
      readinessStrip,
      h(
        'button',
        {
          class: 'btn-outline btn-block btn-sm start-turn-off',
          id: 'meetings-off',
          disabled: permissionActionBusy,
          'aria-busy': permissionActionBusy ? 'true' : undefined,
          onclick: () => void turnOff(),
        },
        T.meetingsOff,
      ),
    ),
  );
  out.push(...agenda.afterCard);
  out.push(...(await recentMeetingsView(state, me, token, onMount)));
  return out;
}

function formatRecentRecordedAt(recordedAtMs: number): string {
  if (
    typeof recordedAtMs !== 'number' ||
    !Number.isFinite(recordedAtMs) ||
    recordedAtMs <= 0 ||
    recordedAtMs > MAX_DATE_MS
  ) {
    return '';
  }
  const date = new Date(recordedAtMs);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(popupLang() === 'en' ? 'en-GB' : 'vi-VN', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(date);
  } catch {
    return '';
  }
}

function setRecentRefreshButtonState(refreshing: boolean): boolean {
  const btn = document.getElementById('recent-refresh') as HTMLButtonElement | null;
  if (!btn) return false;
  btn.disabled = refreshing;
  if (refreshing) btn.setAttribute('aria-busy', 'true');
  else btn.removeAttribute?.('aria-busy');
  btn.textContent = refreshing ? T.recentRefreshing : T.recentRefresh;
  return true;
}

async function refreshRecentMeetings(
  state: State,
  me: Me,
  token: string,
  items: readonly RecentMeetingEntry[],
  forceAll: boolean,
): Promise<void> {
  if (!me.scopes.includes('meetings') || items.length === 0) return;
  const accountKey = recentMeetingsAccountKey({
    appAddress: state.appAddress,
    apiAddress: state.apiAddress,
    orgId: me.orgId,
    tokenId: me.tokenId,
  });
  if (!accountKey) return;
  if (recentRefreshingAccounts.has(accountKey)) {
    if (forceAll && !recentManualRefreshingAccounts.has(accountKey)) {
      pendingForceRecentRefresh.add(accountKey);
      setRecentRefreshButtonState(true);
    }
    return;
  }

  // Every entry not yet asked in this popup, a finished one too: a deleted or expired meeting answers 404 and its entry goes (#8861).
  const initialTargets = recentMeetingsToCheck(items, accountKey, recentCheckedKeys, forceAll);
  if (initialTargets.length === 0) return;

  const seq = ++recentRefreshSeq;
  recentRefreshingAccounts.add(accountKey);
  let didForceAll = forceAll;
  if (forceAll) {
    recentManualRefreshingAccounts.add(accountKey);
    setRecentRefreshButtonState(true);
  }

  const client = createClient(state.apiAddress, token);
  let anyChanged = false;

  const runPass = async (targets: readonly RecentMeetingEntry[]): Promise<void> => {
    const queue = [...targets];
    const worker = async (): Promise<void> => {
      while (queue.length > 0) {
        if (seq !== recentRefreshSeq) return;
        const item = queue.shift();
        if (!item) return;
        let result: Awaited<ReturnType<typeof client.extensionMeetingStatus>>;
        try {
          result = await client.extensionMeetingStatus(item.meetingId, {
            signal: AbortSignal.timeout(CONFIG_DISCOVERY_TIMEOUT_MS),
          });
        } catch {
          continue;
        }
        if (seq !== recentRefreshSeq) return;
        if (result.state === 'found' || result.state === 'not_found') {
          recentCheckedKeys.add(`${accountKey}|${item.meetingId}`);
        }
        if (await applyRecentMeetingServerStatus(area, accountKey, item.meetingId, result).catch(() => false)) {
          anyChanged = true;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, targets.length) }, worker));
  };

  try {
    let targets: readonly RecentMeetingEntry[] = initialTargets;
    while (targets.length > 0) {
      await runPass(targets);
      if (seq !== recentRefreshSeq || activeRecentAccountKey !== accountKey) break;
      if (!pendingForceRecentRefresh.delete(accountKey)) break;
      didForceAll = true;
      recentManualRefreshingAccounts.add(accountKey);
      setRecentRefreshButtonState(true);
      const latestItems = await loadRecentMeetings(area, accountKey).catch(() => [] as RecentMeetingEntry[]);
      if (seq !== recentRefreshSeq || activeRecentAccountKey !== accountKey) break;
      targets = recentMeetingsToCheck(latestItems, accountKey, recentCheckedKeys, true);
    }
  } finally {
    if (seq === recentRefreshSeq) {
      recentRefreshingAccounts.delete(accountKey);
      recentManualRefreshingAccounts.delete(accountKey);
      pendingForceRecentRefresh.delete(accountKey);
      if (anyChanged) {
        void render().catch(() => undefined);
      } else if (!setRecentRefreshButtonState(false) && didForceAll) {
        void render().catch(() => undefined);
      }
    }
  }
}

async function recentMeetingsView(state: State, me: Me, token: string, onMount: Array<() => void>): Promise<Node[]> {
  const account = activeAccount(state);
  if (!account || account.orgId !== me.orgId) return [];
  const accountKey = recentMeetingsAccountKey({
    appAddress: state.appAddress,
    apiAddress: state.apiAddress,
    orgId: me.orgId,
    tokenId: me.tokenId,
  });
  if (!accountKey) return [];
  const items = await loadRecentMeetings(area, accountKey).catch(() => [] as RecentMeetingEntry[]);
  if (items.length === 0) {
    recentFilter = 'all';
    return [];
  }
  if (items.length < 2) {
    recentFilter = 'all';
  }

  onMount.push(() => {
    activeRecentAccountKey = accountKey;
    void refreshRecentMeetings(state, me, token, items, false);
    setRecentRefreshButtonState(
      recentManualRefreshingAccounts.has(accountKey) || pendingForceRecentRefresh.has(accountKey),
    );
  });
  const refreshing = recentManualRefreshingAccounts.has(accountKey) || pendingForceRecentRefresh.has(accountKey);

  const copyStatusEl = h('p', {
    class: 'note recent-copy-status',
    id: 'recent-copy-status',
    role: 'status',
    'aria-live': 'polite',
    hidden: true,
  });

  const copyRecentLink = async (url: string): Promise<void> => {
    if (recentCopyInFlightToken !== null) return;
    const opSeq = ++recentCopyOpSeq;
    recentCopyInFlightToken = opSeq;
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(url);
        copied = true;
      }
    } catch {
      copied = false;
    } finally {
      if (recentCopyInFlightToken === opSeq) {
        recentCopyInFlightToken = null;
      }
    }
    if (opSeq !== recentCopyOpSeq || activeRecentAccountKey !== accountKey || !copyStatusEl.isConnected) return;
    copyStatusEl.textContent = copied ? T.recentLinkCopied : T.recentLinkCopyFailed;
    copyStatusEl.className = copied ? 'note recent-copy-status' : 'note recent-copy-status is-error';
    copyStatusEl.hidden = false;
  };

  const buildRecentItem = (item: RecentMeetingEntry): HTMLElement => {
    const openUrl = meetingWebUrl(state.appAddress, account.orgSlug, item.meetingId);
    const safeTitle = sanitizeDisplayTitle(item.title) || T.agendaUntitled;
    const timeText = formatRecentRecordedAt(item.recordedAtMs);
    const durationMs =
      typeof item.lengthSeconds === 'number' && Number.isFinite(item.lengthSeconds) && item.lengthSeconds > 0
        ? item.lengthSeconds * 1000
        : Number.NaN;
    const durationText = Number.isFinite(durationMs) && durationMs > 0 ? formatSafeClock(durationMs) : '';
    const metaParts = [durationText, timeText].filter(Boolean).join(' · ');
    const safeStatus =
      typeof item.status === 'string' && Object.hasOwn(T.recentStatus, item.status)
        ? item.status
        : 'uploaded';
    return h(
      'li',
      { class: 'recent-item', 'data-meeting-id': item.meetingId },
      h(
        'div',
        { class: 'recent-main' },
        h('span', { class: 'recent-title', title: safeTitle }, safeTitle),
        h(
          'div',
          { class: 'recent-meta' },
          h('span', { class: `recent-pill recent-pill--${safeStatus}` }, T.recentStatus[safeStatus]),
          metaParts ? h('span', {}, metaParts) : null,
        ),
      ),
      openUrl
        ? h(
            'div',
            { class: 'recent-actions' },
            h(
              'button',
              {
                type: 'button',
                class: 'btn-outline btn-xs recent-copy-link',
                'aria-label': `${T.recentCopyLink}: ${safeTitle}`,
                onclick: () => void copyRecentLink(openUrl),
              },
              T.recentCopyLink,
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn-secondary btn-sm recent-open',
                'aria-label': `${T.recentOpen}: ${safeTitle}`,
                onclick: () => openExtensionTab(openUrl),
              },
              T.recentOpen,
            ),
          )
        : null,
    );
  };

  const showFilters = items.length >= 2;
  const counts = countRecentMeetings(items);
  const initialVisible = filterRecentMeetings(items, recentFilter);

  const listEl = h(
    'ul',
    { class: 'recent-list', id: 'recent-list', hidden: initialVisible.length === 0 },
    ...initialVisible.map(buildRecentItem),
  );
  const emptyEl = h(
    'p',
    {
      class: 'note recent-empty',
      id: 'recent-empty',
      role: 'status',
      hidden: initialVisible.length > 0,
    },
    initialVisible.length === 0 ? T.recentFilterEmpty[recentFilter] : '',
  );

  const filterButtons = new Map<RecentMeetingFilterId, HTMLButtonElement>();
  const applyFilter = (nextFilter: RecentMeetingFilterId) => {
    recentFilter = nextFilter;
    recentCopyOpSeq += 1;
    copyStatusEl.textContent = '';
    copyStatusEl.hidden = true;
    const visible = filterRecentMeetings(items, recentFilter);
    listEl.replaceChildren(...visible.map(buildRecentItem));
    listEl.hidden = visible.length === 0;
    emptyEl.textContent = visible.length === 0 ? T.recentFilterEmpty[recentFilter] : '';
    emptyEl.hidden = visible.length > 0;
    for (const [id, btn] of filterButtons) {
      const active = id === recentFilter;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.className = active ? 'recent-filter-pill is-active' : 'recent-filter-pill';
    }
  };

  const filtersBar = showFilters
    ? h(
        'div',
        {
          class: 'recent-filters',
          id: 'recent-filters',
          role: 'group',
          'aria-label': T.recentFiltersLabel,
        },
        ...RECENT_MEETING_FILTER_IDS.map((filterId) => {
          const active = recentFilter === filterId;
          const count = counts[filterId];
          const label = T.recentFilters[filterId];
          const btn = h(
            'button',
            {
              type: 'button',
              id: `recent-filter-${filterId}`,
              class: active ? 'recent-filter-pill is-active' : 'recent-filter-pill',
              'aria-pressed': active ? 'true' : 'false',
              'aria-label': `${label} (${count})`,
              'data-filter': filterId,
              onclick: () => applyFilter(filterId),
            },
            h('span', { class: 'recent-filter-label' }, label),
            h('span', { class: 'recent-filter-count', 'aria-hidden': 'true' }, String(count)),
          ) as HTMLButtonElement;
          filterButtons.set(filterId, btn);
          return btn;
        }),
      )
    : null;

  const recentToggle = h('button', {
    type: 'button',
    class: 'btn-ghost btn-xs disclosure-toggle',
    id: 'recent-toggle',
    'aria-controls': 'recent-meetings-body',
  });
  const recentBody = h(
    'div',
    { class: 'disclosure-grid', id: 'recent-meetings-body' },
    h('div', { class: 'disclosure-inner' }, filtersBar, copyStatusEl, listEl, emptyEl),
  );
  const recentCtrl = createPopupDisclosureController({
    toggle: recentToggle,
    body: recentBody,
    collapseLabel: T.collapseLabel,
    expandLabel: T.expandLabel,
    sectionLabel: T.recentTitle,
    initialOpen: recentExpanded,
    onToggle: (next) => {
      recentExpanded = next;
    },
  });
  recentToggle.addEventListener('click', () => {
    recentCtrl.toggleOpen();
  });

  return [
    h(
      'section',
      { class: 'card recent-card', id: 'recent-meetings', 'aria-label': T.recentTitle },
      h(
        'div',
        { class: 'recent-header' },
        h('h2', {}, T.recentTitle),
        h(
          'div',
          { class: 'row recent-header-actions' },
          me.scopes.includes('meetings')
            ? h(
                'button',
                {
                  type: 'button',
                  class: 'btn-outline btn-sm',
                  id: 'recent-refresh',
                  ...(refreshing ? { disabled: true, 'aria-busy': 'true' } : {}),
                  onclick: () => void refreshRecentMeetings(state, me, token, items, true),
                },
                refreshing ? T.recentRefreshing : T.recentRefresh,
              )
            : null,
          recentToggle,
        ),
      ),
      recentBody,
    ),
  ];
}

function renderAgendaPrepCard(
  item: AgendaPrepItem,
  openUrl: string | null,
  todayIso: string,
  agendaScopeKey: string,
  initialOpen: boolean,
): Node {
  const prevDate =
    typeof item.previousMeetingDate === 'string' && isValidPrepDueDate(item.previousMeetingDate)
      ? formatPrepShortDate(item.previousMeetingDate)
      : '';
  const safePrevTitle = sanitizeDisplayTitle(item.previousMeetingTitle);
  const prepAriaTitle = safePrevTitle || T.agendaUntitled;
  const fromTarget = safePrevTitle
    ? prevDate
      ? `${safePrevTitle} (${prevDate})`
      : safePrevTitle
    : prevDate || T.agendaUntitled;
  const fromLine = T.agendaPrepFrom.replace('{title}', () => fromTarget);
  const visibleActions = (Array.isArray(item.openActions) ? item.openActions : [])
    .map((action) => ({
      title: sanitizeDisplayTitle(action?.title),
      dueDate: typeof action?.dueDate === 'string' ? action.dueDate.trim() || null : null,
    }))
    .filter((action) => action.title !== '')
    .slice(0, 3);
  const visibleDecisions = (Array.isArray(item.decisions) ? item.decisions : [])
    .map((decision) => sanitizeDisplayTitle(decision))
    .filter((decision) => decision !== '')
    .slice(0, 3);
  const countSummary = formatAgendaPrepCounts(
    { openActions: visibleActions, decisions: visibleDecisions },
    {
      actionOne: T.agendaPrepCountActionOne,
      actionMany: T.agendaPrepCountActionMany,
      decisionOne: T.agendaPrepCountDecisionOne,
      decisionMany: T.agendaPrepCountDecisionMany,
    },
  );
  const copyStatusEl = h('p', {
    class: 'note agenda-prep-copy-status',
    role: 'status',
    'aria-live': 'polite',
    hidden: true,
  });
  let cardCopyOpSeq = 0;
  const cardAgendaEpoch = agendaRefreshSeq;
  const prepCopyKey = `${agendaScopeKey}\0${item.agendaId}`;
  const copyPrepBrief = async (): Promise<void> => {
    if (inFlightPrepCopyKeys.has(prepCopyKey)) return;
    const payload = formatAgendaPrepForCopy(
      item,
      {
        title: T.agendaPrepTitle,
        from: T.agendaPrepFrom,
        actionsHeading: T.agendaPrepActions,
        decisionsHeading: T.agendaPrepDecisions,
        due: T.agendaPrepDue,
        overdue: T.agendaPrepOverdue,
      },
      { todayIso },
    );
    if (!payload) return;
    const opSeq = ++cardCopyOpSeq;
    const lockToken = ++prepCopyLockSeq;
    inFlightPrepCopyKeys.set(prepCopyKey, lockToken);
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
        await navigator.clipboard.writeText(payload);
        copied = true;
      }
    } catch {
      copied = false;
    } finally {
      if (inFlightPrepCopyKeys.get(prepCopyKey) === lockToken) {
        inFlightPrepCopyKeys.delete(prepCopyKey);
      }
    }
    if (
      opSeq !== cardCopyOpSeq ||
      cardAgendaEpoch !== agendaRefreshSeq ||
      activeAgendaScopeKey !== agendaScopeKey ||
      !copyStatusEl.isConnected
    ) {
      return;
    }
    copyStatusEl.textContent = copied ? T.agendaPrepCopied : T.agendaPrepCopyFailed;
    copyStatusEl.className = copied ? 'note agenda-prep-copy-status' : 'note agenda-prep-copy-status is-error';
    copyStatusEl.hidden = false;
  };

  const details = h(
    'details',
    {
      class: 'agenda-prep',
      'data-agenda-id': item.agendaId,
      open: initialOpen,
    },
    h(
      'summary',
      { class: 'agenda-prep-summary' },
      h(
        'span',
        { class: 'agenda-prep-summary-main' },
        h(
          'span',
          { class: 'agenda-prep-summary-head' },
          h('span', { class: 'agenda-prep-title' }, T.agendaPrepTitle),
          countSummary ? h('span', { class: 'agenda-prep-counts' }, countSummary) : null,
        ),
        h('span', { class: 'agenda-prep-source' }, fromLine),
      ),
    ),
    h(
      'div',
      { class: 'agenda-prep-body' },
      visibleActions.length > 0
        ? h(
            'div',
            { class: 'agenda-prep-section' },
            h('span', { class: 'agenda-prep-label' }, T.agendaPrepActions),
            h(
              'ul',
              { class: 'agenda-prep-list' },
              ...visibleActions.map((action) => {
                const formattedDue =
                  action.dueDate && isValidPrepDueDate(action.dueDate) ? formatPrepShortDate(action.dueDate) : '';
                const overdue = formattedDue !== '' && isPrepActionOverdue(action.dueDate, todayIso);
                return h(
                  'li',
                  { class: overdue ? 'agenda-prep-row is-overdue' : 'agenda-prep-row' },
                  h('span', { class: 'agenda-prep-text' }, action.title),
                  formattedDue !== ''
                    ? h(
                        'span',
                        { class: 'agenda-prep-due-group' },
                        overdue ? h('span', { class: 'agenda-prep-overdue' }, T.agendaPrepOverdue) : null,
                        h(
                          'span',
                          { class: overdue ? 'agenda-prep-due is-overdue' : 'agenda-prep-due' },
                          T.agendaPrepDue.replace('{date}', () => formattedDue),
                        ),
                      )
                    : null,
                );
              }),
            ),
          )
        : null,
      visibleDecisions.length > 0
        ? h(
            'div',
            { class: 'agenda-prep-section' },
            h('span', { class: 'agenda-prep-label' }, T.agendaPrepDecisions),
            h(
              'ul',
              { class: 'agenda-prep-list' },
              ...visibleDecisions.map((decision) => h('li', { class: 'agenda-prep-row' }, h('span', { class: 'agenda-prep-text' }, decision))),
            ),
          )
        : null,
      h(
        'div',
        { class: 'agenda-prep-actions' },
        h(
          'button',
          {
            type: 'button',
            class: 'btn-secondary btn-sm agenda-prep-copy',
            'aria-label': `${T.agendaPrepCopy}: ${prepAriaTitle}`,
            onclick: () => void copyPrepBrief(),
          },
          T.agendaPrepCopy,
        ),
        openUrl
          ? h(
              'button',
              {
                type: 'button',
                class: 'btn-secondary btn-sm agenda-prep-open',
                'aria-label': `${T.agendaPrepOpen}: ${prepAriaTitle}`,
                onclick: () => openExtensionTab(openUrl),
              },
              T.agendaPrepOpen,
            )
          : null,
      ),
      copyStatusEl,
    ),
  );
  details.addEventListener('toggle', () => {
    if (details.open) collapsedPrepIds.delete(item.agendaId);
    else recordCollapsedPrepId(item.agendaId);
  });
  return details;
}

function setAgendaRefreshButtonState(refreshing: boolean): void {
  const btn = document.getElementById('agenda-refresh') as HTMLButtonElement | null;
  if (!btn) return;
  btn.disabled = refreshing;
  btn.textContent = refreshing ? T.agendaRefreshing : T.agendaRefresh;
  if (refreshing) btn.setAttribute('aria-busy', 'true');
  else btn.removeAttribute?.('aria-busy');
}

async function refreshAgenda(expectedScope: ActiveAccountScope, expectedScopeKey: string): Promise<void> {
  if (agendaRefreshing) return;
  const seq = ++agendaRefreshSeq;
  agendaRefreshing = true;
  setAgendaRefreshButtonState(true);
  agendaRead = null;
  agendaPrepRead = null;
  try {
    const currentScope = await readActiveAccountScope();
    if (
      seq !== agendaRefreshSeq ||
      activeAgendaScopeKey !== expectedScopeKey ||
      !isSameSignedInScope(expectedScope, currentScope)
    ) {
      return;
    }
    await render().catch(() => undefined);
  } finally {
    if (seq === agendaRefreshSeq) {
      agendaRefreshing = false;
      setAgendaRefreshButtonState(false);
    }
  }
}

// The "Sắp họp" cards (B2, #3166): the member's next meetings, when the token holds the agenda scope; one button to ask for it when it does not. A click on "Ghi cuộc họp này" only fills the
// title below; the consent step, the confirmations and "Bắt đầu ghi" are the member's, as always. A failing read (an old server, a refused scope) draws nothing.
async function agendaView(
  state: State,
  me: Me,
  token: string,
  onMount: Array<() => void>,
  liveCallDetected = false,
): Promise<{ beforeCard: Node[]; afterCard: Node[] }> {
  if (!me.scopes.includes(AGENDA_SCOPE)) {
    return {
      beforeCard: [],
      afterCard: [
        h(
          'div',
          { class: 'agenda', id: 'agenda-ask' },
          h('p', { class: 'note' }, T.agendaNote),
          h(
            'button',
            {
              class: 'btn-secondary btn-sm',
              id: 'agenda-on',
              disabled: signInBusy,
              'aria-busy': signInBusy ? 'true' : undefined,
              onclick: () => void signIn(state, true),
            },
            T.agendaOn,
          ),
        ),
      ],
    };
  }
  if (me.features.agenda !== true) return { beforeCard: [], afterCard: [] };
  const agendaScopeKey = `${state.apiAddress}\0${me.orgId}\0${me.tokenId}`;
  const refreshExpectedScope: ActiveAccountScope = {
    appAddress: state.appAddress,
    apiAddress: state.apiAddress,
    orgId: me.orgId,
    tokenId: me.tokenId || null,
  };
  const sameScope = activeAgendaScopeKey === agendaScopeKey;
  // Read once for each scope while this popup is open: a redraw (a language toggle, a copied notice, a filled title) does not ask the server again, and each read is an audit row there.
  if (agendaRead?.key !== agendaScopeKey) {
    const promise = createClient(state.apiAddress, token).agendaNext().catch(() => null);
    const entry = { key: agendaScopeKey, promise };
    agendaRead = entry;
    agendaPrepRead = null;
    void promise.then((result) => {
      if (!result && agendaRead === entry) agendaRead = null;
    });
  }
  const currentAgendaRead = agendaRead;
  const next: AgendaNext | null = await currentAgendaRead.promise;
  if (!next) {
    if (agendaRead === currentAgendaRead) agendaRead = null;
    return { beforeCard: [], afterCard: [] };
  }
  if (!next.enabled) {
    return {
      beforeCard: [],
      afterCard: liveCallDetected ? [] : [h('p', { class: 'note', id: 'agenda-off' }, T.agendaOff)],
    };
  }
  if (next.events.length === 0) return { beforeCard: [], afterCard: [] };

  const prepByAgendaId = new Map<string, AgendaPrepItem>();
  if (next.events.some((ev) => typeof ev.id === 'string')) {
    if (agendaPrepRead?.key !== agendaScopeKey) {
      const promise = createClient(state.apiAddress, token).agendaPrep().catch(() => null);
      const entry = { key: agendaScopeKey, promise };
      agendaPrepRead = entry;
      void promise.then((result) => {
        if (!result && agendaPrepRead === entry) agendaPrepRead = null;
      });
    }
    const currentPrepRead = agendaPrepRead;
    const prep = await currentPrepRead.promise;
    if (!prep) {
      if (agendaPrepRead === currentPrepRead) agendaPrepRead = null;
    } else if (prep.enabled) {
      for (const item of prep.items) prepByAgendaId.set(item.agendaId, item);
    }
  }
  const account = activeAccount(state);
  const orgSlug = account && account.orgId === me.orgId ? account.orgSlug : undefined;

  const nowMs = Date.now();
  const todayIso = vietnamTodayIso(nowMs);
  onMount.push(() => {
    if (activeAgendaScopeKey !== agendaScopeKey) {
      collapsedPrepIds.clear();
      activeAgendaScopeKey = agendaScopeKey;
    }
    setAgendaRefreshButtonState(agendaRefreshing);
  });
  const agendaToggle = h('button', {
    type: 'button',
    class: 'btn-ghost btn-xs disclosure-toggle',
    id: 'agenda-toggle',
    'aria-controls': 'agenda-body',
  });
  const agendaBody = h(
    'div',
    { class: 'disclosure-grid', id: 'agenda-body' },
    h(
      'div',
      { class: 'disclosure-inner' },
      h(
        'ul',
        { class: 'agenda-list', 'aria-label': T.agendaTitle },
        ...next.events.map((event) => {
          const prepItem = event.id ? prepByAgendaId.get(event.id) : undefined;
          const openUrl = prepItem ? agendaPrepUrl(state.appAddress, prepItem.previousMeetingId, orgSlug) : null;
          const countdown = formatAgendaCountdown(event.startsAt, event.endsAt, nowMs, T.agendaCountdown);
          const safeEventTitle = sanitizeDisplayTitle(event.title) || T.agendaUntitled;
          return h(
            'li',
            { class: 'agenda-item' },
            h(
              'div',
              { class: 'agenda-event' },
              h(
                'span',
                { class: 'agenda-event-main' },
                agendaLine(T.agendaLine, T.agendaUntitled, { ...event, title: sanitizeDisplayTitle(event.title) }),
                countdown ? ' ' : null,
                countdown
                  ? h('span', { class: 'agenda-countdown', 'data-tone': countdown.tone }, countdown.label)
                  : null,
              ),
              h(
                'button',
                {
                  type: 'button',
                  class: 'agenda-record btn-secondary btn-sm',
                  'aria-label': `${T.agendaRecord}: ${safeEventTitle}`,
                  disabled: starting,
                  onclick: () => void fillTitle(event.title),
                },
                T.agendaRecord,
              ),
            ),
            prepItem ? renderAgendaPrepCard(prepItem, openUrl, todayIso, agendaScopeKey, !(sameScope && collapsedPrepIds.has(prepItem.agendaId))) : null,
          );
        }),
      ),
    ),
  );
  const agendaCtrl = createPopupDisclosureController({
    toggle: agendaToggle,
    body: agendaBody,
    collapseLabel: T.collapseLabel,
    expandLabel: T.expandLabel,
    sectionLabel: T.agendaTitle,
    initialOpen: agendaExpanded,
    onToggle: (nextOpen) => {
      agendaExpanded = nextOpen;
    },
  });
  agendaToggle.addEventListener('click', () => {
    agendaCtrl.toggleOpen();
  });

  return {
    beforeCard: [
      h(
        'div',
        { class: 'agenda', id: 'agenda' },
        h(
          'div',
          { class: 'agenda-header' },
          h('strong', {}, T.agendaTitle),
          h(
            'div',
            { class: 'row agenda-header-actions' },
            h(
              'button',
              {
                type: 'button',
                class: 'btn-outline btn-sm',
                id: 'agenda-refresh',
                'aria-label': `${T.agendaRefresh}: ${T.agendaTitle}`,
                ...(agendaRefreshing ? { disabled: true, 'aria-busy': 'true' } : {}),
                onclick: () => void refreshAgenda(refreshExpectedScope, agendaScopeKey),
              },
              agendaRefreshing ? T.agendaRefreshing : T.agendaRefresh,
            ),
            agendaToggle,
          ),
        ),
        agendaBody,
        ...(agendaNote ? [h('p', { class: 'note', id: 'agenda-filled', role: 'status' }, agendaNote)] : []),
      ),
    ],
    afterCard: [],
  };
}

// Puts the event's title in the recording form and nothing else: no consent is ticked, nothing starts.
async function fillTitle(title: string): Promise<void> {
  if (starting) return;
  draft.title = sanitizeFillTitle(title);
  titleAutoFilled = true;
  titleEditedByUser = true;
  titleAutoFilledFallback = false;
  resetRedetectState();
  // A new meeting is a new notice: in strict orgs the member confirms it again, whatever they ticked for an earlier one.
  draft.consentAgreed = false;
  agendaNote = strictOrg ? T.agendaFilled : T.agendaFilledReady;
  await render().catch(() => undefined);
  if (!starting) document.getElementById('title')?.focus();
}

function formatLostTime(atMs: number): string {
  if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs <= 0 || atMs > MAX_DATE_MS) {
    return '';
  }
  const date = new Date(atMs);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function lostView(lost: LostState, scopeMatch: ScopeMatch, expectedScope: ActiveAccountScope): Node[] {
  const time = formatLostTime(lost.at);
  const safeLostTitle = sanitizeDisplayTitle(lost.title) || T.agendaUntitled;
  const heading = time ? T.lostLine.replace('{time}', () => time) : T.lostTitle;
  const reasonText =
    typeof lost.reason === 'string' && Object.hasOwn(T.lostReasons, lost.reason)
      ? T.lostReasons[lost.reason]
      : T.lostReasons.unknown;
  const isUnscopedLegacy = !lost.orgId && !lost.tokenId;
  const details =
    scopeMatch === 'same'
      ? [
          h('p', {}, `${safeLostTitle}: ${reasonText}`),
          h('p', { class: 'note' }, lost.uploaded ? T.lostUploaded : T.lostKept),
          h(
            'button',
            {
              type: 'button',
              class: 'btn-secondary btn-sm',
              id: 'lost-dismiss',
              disabled: dismissLostBusy,
              'aria-busy': dismissLostBusy ? 'true' : undefined,
              onclick: () => void dismissLost(lost.meetingId, expectedScope),
            },
            T.lostDismiss,
          ),
        ]
      : [
          h('p', {}, scopeMatch === 'unverified' ? T.lostVerifying : T.lostOtherOrg),
          ...(isUnscopedLegacy
            ? [
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn-secondary btn-sm',
                    id: 'lost-dismiss',
                    disabled: dismissLostBusy,
                    'aria-busy': dismissLostBusy ? 'true' : undefined,
                    onclick: () => void dismissLost(lost.meetingId, expectedScope),
                  },
                  T.lostDismiss,
                ),
              ]
            : []),
        ];
  return [
    h(
      'div',
      { class: 'lost', id: 'lost', role: 'alert' },
      h('strong', {}, heading),
      ...details,
    ),
  ];
}

async function dismissLost(targetMeetingId: string, expectedScope: ActiveAccountScope): Promise<void> {
  if (dismissLostBusy) return;
  dismissLostBusy = true;
  const btn = document.getElementById('lost-dismiss') as HTMLButtonElement | null;
  if (btn) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
  }
  const matchesTargetAndScope = (currentState: State | null, rawLost: Record<string, unknown> | null): boolean => {
    if (currentState === null || rawLost === null) return false;
    if (!sameActiveAccountScope(expectedScope, accountScopeFromState(currentState))) return false;
    const currentLost = readLost(rawLost[LOST_KEY]);
    if (!currentLost || currentLost.meetingId !== targetMeetingId) return false;
    const isUnscopedLegacy = !currentLost.orgId && !currentLost.tokenId;
    return isUnscopedLegacy || recordingScopeMatch(currentLost, currentState, null) === 'same';
  };
  try {
    const [currentState, rawRec, rawLost] = await Promise.all([
      loadState(area).catch(() => null),
      area.get(RECORDING_KEY).catch(() => null),
      area.get(LOST_KEY).catch(() => null),
    ]);
    if (!matchesTargetAndScope(currentState, rawLost)) return;
    // Only clear "!" when RECORDING_KEY read succeeded and no recording is active, so dismissing a stale lost banner never erases an active REC badge.
    if (rawRec !== null && !rawRec[RECORDING_KEY]) {
      // Clear "!" before removing LOST_KEY so background storage.onChanged can upgrade to live-call badge without racing.
      await chrome.action.setBadgeText({ text: '' }).catch(() => undefined);
      await chrome.action.setTitle({ title: 'Ludy' }).catch(() => undefined);
      const [recheckState, recheckLost] = await Promise.all([
        loadState(area).catch(() => null),
        area.get(LOST_KEY).catch(() => null),
      ]);
      if (!matchesTargetAndScope(recheckState, recheckLost)) return;
    }
    await area.remove(LOST_KEY).catch(() => undefined);
  } finally {
    dismissLostBusy = false;
    const currentBtn = document.getElementById('lost-dismiss') as HTMLButtonElement | null;
    if (currentBtn) {
      currentBtn.disabled = false;
      currentBtn.removeAttribute?.('aria-busy');
    }
    await render().catch(() => undefined);
  }
}

async function turnOn(): Promise<void> {
  if (permissionActionBusy || starting) return;
  permissionActionBusy = true;
  syncPermissionActionButtonsDisabled(true);
  notice = '';
  try {
    const [beforeScope] = await Promise.all([
      readActiveAccountScope(),
      activeTab.captureBaseline(chrome.permissions),
    ]);
    if (!beforeScope || beforeScope.orgId === null) return;
    const feature = FEATURES.find((f) => f.id === 'meetings')!;
    // The browser asks for tab capture, offscreen, activeTab, scripting, and the 4 pinned meeting origins on this click.
    const granted = await chrome.permissions
      .request({
        permissions: [...feature.permissions],
        ...(feature.origins ? { origins: [...feature.origins] } : {}),
      })
      .catch(() => false);
    activeTab.onMeetingsEnabled(granted);
    const afterPromptScope = await readActiveAccountScope();
    if (!isSameSignedInScope(beforeScope, afterPromptScope)) {
      return;
    }
    if (!granted) {
      notice = T.permissionDenied;
    } else {
      const latest = await loadState(area);
      if (!isSameSignedInScope(beforeScope, accountScopeFromState(latest))) {
        return;
      }
      await saveState(area, withFeature(latest, 'meetings', true));
      // The microphone prompt cannot show in an offscreen document: the member answers it once on a page of the extension.
      const mic = await navigator.permissions.query({ name: 'microphone' as PermissionName }).catch(() => null);
      const afterMicScope = await readActiveAccountScope();
      if (!isSameSignedInScope(beforeScope, afterMicScope)) {
        return;
      }
      if (mic?.state !== 'granted') {
        await chrome.tabs.create({ url: chrome.runtime.getURL('mic.html') }).catch(() => undefined);
      }
    }
  } catch {
    // Keep permission controls recoverable if storage access fails transiently.
  } finally {
    permissionActionBusy = false;
    syncPermissionActionButtonsDisabled(false);
    await render().catch(() => undefined);
  }
}

async function redetectMeetingTitle(): Promise<void> {
  if (redetectBusy || starting) return;
  const seq = ++redetectOpSeq;
  redetectBusy = true;
  redetectStatus = '';
  const btn = document.getElementById('live-redetect') as HTMLButtonElement | null;
  if (btn) {
    btn.disabled = true;
    btn.textContent = T.liveRedetecting;
    btn.setAttribute('aria-busy', 'true');
  }
  cachedRoomTitle = null;
  let beforeScope: ActiveAccountScope | null = null;
  try {
    beforeScope = await readActiveAccountScope();
    if (seq !== redetectOpSeq || starting) return;
    const tabs = (await chrome.tabs?.query?.({ active: true, currentWindow: true }).catch(() => [])) ?? [];
    if (seq !== redetectOpSeq || starting) return;
    const tab = tabs[0];
    const extracted = await extractLiveMeetingTitle(tab, {
      permissions: chrome.permissions,
      scripting: chrome.scripting,
    });
    if (seq !== redetectOpSeq || starting) return;
    const afterScope = await readActiveAccountScope();
    if (seq !== redetectOpSeq || starting) return;
    if (!isSameSignedInScope(beforeScope, afterScope)) return;
    const detected = detectActiveMeetingTab(tab);
    if (detected && tab?.id !== undefined && tab.url) {
      cachedRoomTitle = { key: `${tab.id}\0${tab.url}`, title: extracted };
    }
    const outcome = resolveRedetectTitle({
      currentTitle: draft.title,
      titleEditedByUser,
      extractedRoomTitle: extracted,
      tab,
      now: new Date(),
      lang: popupLang(),
    });
    if (outcome.status === 'updated') {
      draft.title = outcome.title;
      titleAutoFilled = true;
      titleEditedByUser = false;
      titleAutoFilledFallback = outcome.isFallback;
      redetectStatus = T.liveRedetectUpdated.replace('{title}', () => outcome.title);
      redetectStatusTone = 'ok';
    } else if (outcome.status === 'kept_manual') {
      redetectStatus = T.liveRedetectKeptManual.replace('{title}', () => outcome.detectedTitle);
      redetectStatusTone = 'info';
    } else {
      redetectStatus = T.liveRedetectNotFound;
      redetectStatusTone = 'warn';
    }
  } catch {
    if (seq === redetectOpSeq && !starting) {
      const afterScope = await readActiveAccountScope();
      if (seq === redetectOpSeq && !starting && isSameSignedInScope(beforeScope, afterScope)) {
        redetectStatus = T.liveRedetectNotFound;
        redetectStatusTone = 'warn';
      }
    }
  } finally {
    if (seq === redetectOpSeq) {
      redetectBusy = false;
      if (!starting) {
        await render().catch(() => undefined);
      }
    }
  }
}

async function enableAutoDetect(): Promise<void> {
  if (permissionActionBusy || starting) return;
  permissionActionBusy = true;
  syncPermissionActionButtonsDisabled(true);
  notice = '';
  try {
    const beforeScope = await readActiveAccountScope();
    if (!beforeScope || beforeScope.orgId === null) return;
    const granted = await chrome.permissions
      .request({
        permissions: [...MEETINGS_OPTIONAL_PERMISSIONS],
        origins: [...MEETINGS_OPTIONAL_HOST_PERMISSIONS],
      })
      .catch(() => false);
    const afterScope = await readActiveAccountScope();
    if (!isSameSignedInScope(beforeScope, afterScope)) {
      return;
    }
    if (!granted) {
      notice = T.autoDetectPermissionDenied;
    } else {
      cachedRoomTitle = null;
      resetRedetectState();
    }
  } catch {
    // Keep permission controls recoverable if storage access fails transiently.
  } finally {
    permissionActionBusy = false;
    syncPermissionActionButtonsDisabled(false);
    await render().catch(() => undefined);
  }
}

async function turnOff(): Promise<void> {
  if (permissionActionBusy) return;
  permissionActionBusy = true;
  syncPermissionActionButtonsDisabled(true);
  notice = '';
  try {
    resetStartInFlight();
    const [beforeScope] = await Promise.all([
      readActiveAccountScope(),
      activeTab.captureBaseline(chrome.permissions),
    ]);
    const current = await loadState(area);
    if (!isSameSignedInScope(beforeScope, accountScopeFromState(current))) {
      return;
    }
    const remove = permissionsToRemove('meetings', current.enabled);
    const removeOrigins = originsToRemove('meetings');
    if (remove.length > 0 || removeOrigins.length > 0) {
      await chrome.permissions
        .remove({
          ...(remove.length > 0 ? { permissions: remove } : {}),
          ...(removeOrigins.length > 0 ? { origins: removeOrigins } : {}),
        })
        .catch(() => false);
    }
    await activeTab.onPermissionsRemoved(remove, chrome.permissions);
    const afterScope = await readActiveAccountScope();
    if (!isSameSignedInScope(beforeScope, afterScope)) {
      return;
    }
    cachedRoomTitle = null;
    strictOrg = false;
    noticeExpanded = false;
    copyNote = '';
    concurrency.invalidateNoticeOp();
    resetRedetectState();
    resetMeetingFormPreferences();
    draft.consentMethod = '';
    draft.consentAgreed = false;
    await clearLastConsentMethod(area).catch(() => undefined);
    await clearLastSummaryTemplate(area).catch(() => undefined);
    const latest = await loadState(area);
    if (!isSameSignedInScope(beforeScope, accountScopeFromState(latest))) {
      return;
    }
    await saveState(area, withFeature(latest, 'meetings', false));
  } catch {
    // Keep permission controls recoverable if storage access fails transiently.
  } finally {
    permissionActionBusy = false;
    syncPermissionActionButtonsDisabled(false);
    await render().catch(() => undefined);
  }
}

async function startRecording(): Promise<void> {
  if (starting) return;
  const opSeq = ++startOpSeq;
  starting = true;
  resetRedetectState();
  notice = '';
  const startBtn = document.getElementById('start') as HTMLButtonElement | null;
  if (startBtn) {
    startBtn.disabled = true;
    startBtn.textContent = T.starting;
    startBtn.setAttribute('aria-busy', 'true');
  }
  const redetectBtn = document.getElementById('live-redetect') as HTMLButtonElement | null;
  if (redetectBtn) {
    redetectBtn.disabled = true;
    redetectBtn.removeAttribute?.('aria-busy');
    redetectBtn.textContent = T.liveRedetect;
  }
  const enableAutoDetectBtn = document.getElementById('enable-auto-detect') as HTMLButtonElement | null;
  if (enableAutoDetectBtn) enableAutoDetectBtn.disabled = true;
  const clipperToggle = document.getElementById('clipper-toggle') as HTMLInputElement | null;
  if (clipperToggle) clipperToggle.disabled = true;
  let shouldRender = true;
  let revealStrictFocus = false;
  let beforeScope: ActiveAccountScope | null = null;
  const isSameScope = async (): Promise<boolean> => {
    const afterScope = await readActiveAccountScope();
    return isSameSignedInScope(beforeScope, afterScope);
  };
  try {
    const resolved = resolveStartConsent(draft, strictOrg);
    const blocker = consentBlocker(resolved);
    if (blocker) {
      notice = T.blockers[blocker];
      return;
    }
    if (activeTab.isJustGranted()) {
      notice = T.meetingsReopenRequired;
      return;
    }
    beforeScope = await readActiveAccountScope();
    if (opSeq !== startOpSeq) {
      shouldRender = false;
      return;
    }
    if (!beforeScope || beforeScope.orgId === null) {
      return;
    }
    let tabUrl: string | undefined;
    let activeTabId: number | undefined;
    let streamId: string;
    try {
      const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (opSeq !== startOpSeq) {
        shouldRender = false;
        return;
      }
      if (active?.id === undefined) throw new Error('no tab');
      activeTabId = active.id;
      try {
        tabUrl = typeof active.url === 'string' ? active.url : undefined;
      } catch {
        tabUrl = undefined;
      }
      if (isUnsupportedTabCaptureUrl(tabUrl)) {
        const stillSameScope = await isSameScope();
        if (opSeq !== startOpSeq) {
          shouldRender = false;
          return;
        }
        if (stillSameScope) {
          notice = T.blockers.tabUnsupported;
        }
        return;
      }
      // Only after the member's click here, and only for the tab they are on.
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: active.id });
      if (opSeq !== startOpSeq) {
        shouldRender = false;
        return;
      }
    } catch (err) {
      if (opSeq !== startOpSeq) {
        shouldRender = false;
        return;
      }
      const stillSameScope = await isSameScope();
      if (opSeq !== startOpSeq) {
        shouldRender = false;
        return;
      }
      if (stillSameScope) {
        const reason = classifyTabCaptureError(err, tabUrl);
        notice = reason === 'reopenRequired' ? T.meetingsReopenRequired : T.blockers[reason];
      }
      return;
    }
    if (!(await isSameScope())) {
      if (opSeq !== startOpSeq) shouldRender = false;
      return;
    }
    if (opSeq !== startOpSeq) {
      shouldRender = false;
      return;
    }
    activeTab.onCaptureSucceeded();
    // The tab's address, when the browser gave it, so the server can tell a second capture of the same call; nothing of it is kept.
    const joinUrl = tabAddress(tabUrl);
    const usedTemplate = normalizeSummaryTemplate(draft.summaryTemplate);
    const usedLanguage = normalizeMeetingLanguage(draft.language);
    const usedVisibility = normalizeMeetingVisibility(draft.visibility);
    const reply = (await chrome.runtime.sendMessage({
      type: 'start',
      title: resolved.title,
      consentMethod: resolved.consentMethod,
      consentAgreed: resolved.consentAgreed,
      keepVideo: draft.keepVideo,
      liveNotes: draft.liveNotes,
      summaryTemplate: usedTemplate,
      language: usedLanguage,
      visibility: usedVisibility,
      streamId,
      ...(joinUrl ? { joinUrl } : {}),
      ...(typeof activeTabId === 'number' && Number.isSafeInteger(activeTabId) && activeTabId >= 0 ? { tabId: activeTabId } : {}),
      ...(draft.projectId ? { projectId: draft.projectId } : {}),
      ...(draft.partyId ? { partyId: draft.partyId } : {}),
    })) as StartReply | undefined;
    if (opSeq !== startOpSeq) {
      shouldRender = Boolean(reply?.ok);
      return;
    }
    const stillSameScope = await isSameScope();
    if (opSeq !== startOpSeq) {
      shouldRender = Boolean(reply?.ok);
      return;
    }
    if (!stillSameScope) {
      shouldRender = true;
      return;
    }
    if (!reply || typeof reply.ok !== 'boolean') {
      notice = T.blockers.setup;
      return;
    }
    if (reply.ok) {
      const usedMethod = resolved.consentMethod;
      const wasStrictOrg = strictOrg;
      draft = {
        title: '',
        consentMethod: '',
        consentAgreed: false,
        keepVideo: false,
        liveNotes: false,
        summaryTemplate: DEFAULT_SUMMARY_TEMPLATE,
        language: DEFAULT_MEETING_LANGUAGE,
        visibility: DEFAULT_MEETING_VISIBILITY,
        projectId: '',
        partyId: '',
      };
      resetLiveNoteState();
      await clearSessionLiveNotes(chrome.storage.session).catch(() => undefined);
      resetRedetectState();
      resetMeetingFormPreferences();
      noticeExpanded = false;
      copyNote = '';
      concurrency.invalidateNoticeOp();
      agendaNote = '';
      if (wasStrictOrg && isWrittenConsentMethod(usedMethod) && opSeq === startOpSeq && (await isSameScope())) {
        await saveLastConsentMethod(area, usedMethod).catch(() => undefined);
      }
      if (opSeq === startOpSeq && (await isSameScope())) {
        await saveLastSummaryTemplate(area, usedTemplate).catch(() => undefined);
      }
    } else {
      notice = Object.hasOwn(T.blockers, reply.reason) ? T.blockers[reply.reason] : T.blockers.setup;
      // Another capture of this call exists: which kind of client and since when, in words (ADR-0055 slice 1, #4123).
      if (reply.reason === 'captureRunning') {
        const sinceTime = reply.held ? formatLostTime(Date.parse(reply.held.since)) : '';
        const kindLabel =
          reply.held && Object.hasOwn(T.captureKinds, reply.held.kind)
            ? T.captureKinds[reply.held.kind]
            : undefined;
        notice =
          reply.held && kindLabel && sinceTime
            ? (reply.held.own === true ? T.blockers.captureRunningOwn : T.blockers.captureRunning)
                .replace('{kind}', kindLabel)
                .replace('{time}', () => sinceTime)
            : T.blockers.captureRunningUnknown;
      }
      if (reply.reason === 'consentPolicy') {
        strictOrg = true;
        revealStrictFocus = true;
        draft.consentAgreed = false;
        if (!isWrittenConsentMethod(draft.consentMethod)) {
          draft.consentMethod = '';
        }
        if (agendaNote === T.agendaFilledReady) {
          agendaNote = T.agendaFilled;
        }
        consentMethodLoaded = false;
        consentMethodRemembered = false;
        if (resolved.consentMethod === 'told_at_start') {
          const stored = await loadLastConsentMethod(area, false).catch(() => '');
          if (stored === 'told_at_start' && opSeq === startOpSeq && (await isSameScope())) {
            await clearLastConsentMethod(area).catch(() => undefined);
          }
        }
      }
      if (reply.reason === 'linkTarget') {
        resetLinkTargetsState(true);
      }
    }
  } catch {
    if (opSeq !== startOpSeq) {
      shouldRender = false;
      return;
    }
    const stillSameScope = await isSameScope();
    if (opSeq !== startOpSeq) {
      shouldRender = false;
      return;
    }
    if (stillSameScope) {
      notice = T.blockers.setup;
    }
  } finally {
    if (opSeq === startOpSeq) starting = false;
    if (shouldRender) {
      let rendered = true;
      await render().catch(() => {
        rendered = false;
        return undefined;
      });
      if (!rendered && opSeq === startOpSeq) {
        const currentStartBtn = document.getElementById('start') as HTMLButtonElement | null;
        if (currentStartBtn) {
          currentStartBtn.disabled = startFormBlocker(draft, strictOrg) !== null;
          currentStartBtn.textContent = T.start;
          currentStartBtn.removeAttribute?.('aria-busy');
        }
        const currentRedetectBtn = document.getElementById('live-redetect') as HTMLButtonElement | null;
        if (currentRedetectBtn) {
          currentRedetectBtn.disabled = redetectBusy;
          if (!redetectBusy) currentRedetectBtn.removeAttribute?.('aria-busy');
        }
        syncPermissionActionButtonsDisabled(permissionActionBusy);
      } else if (rendered && revealStrictFocus && opSeq === startOpSeq && strictOrg) {
        document.getElementById(draft.consentMethod ? 'agreed' : 'method')?.focus();
      }
    }
  }
}

function accountScopeFromState(state: State): ActiveAccountScope {
  const account = activeAccount(state);
  return {
    appAddress: state.appAddress,
    apiAddress: state.apiAddress,
    orgId: account?.orgId ?? null,
    tokenId: account?.tokenId ?? null,
  };
}

async function readActiveAccountScope(): Promise<ActiveAccountScope | null> {
  const current = await loadState(area).catch(() => null);
  return current ? accountScopeFromState(current) : null;
}

function isSameSignedInScope(before: ActiveAccountScope | null, after: ActiveAccountScope | null): boolean {
  return before !== null && before.orgId !== null && after !== null && sameActiveAccountScope(before, after);
}

function syncLiveNoteControlsDisabled(): void {
  const disabled = liveNoteBusy || stopping || pauseBusy;
  const bookmarkBtn = document.getElementById('rec-bookmark') as HTMLButtonElement | null;
  const noteInput = document.getElementById('rec-note-input') as HTMLInputElement | null;
  const saveBtn = document.getElementById('rec-note-save') as HTMLButtonElement | null;
  if (bookmarkBtn) bookmarkBtn.disabled = disabled;
  if (noteInput) noteInput.disabled = disabled;
  if (saveBtn) saveBtn.disabled = disabled;
  for (const tag of LIVE_NOTE_QUICK_TAGS) {
    const chip = document.getElementById(tag.elementId) as HTMLButtonElement | null;
    if (chip) chip.disabled = disabled;
  }
}

function syncFallbackNotice(): void {
  const currentNotice = document.getElementById('popup-notice');
  if (currentNotice) {
    if (notice) currentNotice.replaceChildren(notice);
    else currentNotice.remove();
  } else if (notice) {
    root.append(h('p', { class: 'alert-banner', id: 'popup-notice', role: 'alert' }, notice));
  }
}

async function togglePauseRecording(wantPaused: boolean): Promise<void> {
  if (pauseBusy || stopping) return;
  pauseBusy = true;
  const pauseBtn = document.getElementById('pause-recording') as HTMLButtonElement | null;
  const stopBtn = document.getElementById('stop-recording') as HTMLButtonElement | null;
  if (pauseBtn) {
    pauseBtn.disabled = true;
    pauseBtn.textContent = wantPaused ? T.pausing : T.resuming;
  }
  if (stopBtn) stopBtn.disabled = true;
  syncLiveNoteControlsDisabled();
  let reply: PauseReply | null = null;
  let beforeScope: ActiveAccountScope | null = null;
  try {
    beforeScope = await readActiveAccountScope();
    reply = (await chrome.runtime.sendMessage({ type: wantPaused ? 'pause' : 'resume' })) as PauseReply;
  } catch {
    reply = null;
  } finally {
    pauseBusy = false;
  }
  const afterScope = await readActiveAccountScope();
  const sameScope = sameActiveAccountScope(beforeScope, afterScope);
  if (sameScope) {
    if (!reply || !reply.ok) {
      notice = reply && !reply.ok && reply.reason === 'idle' ? T.recordingIdle : wantPaused ? T.pauseFailed : T.resumeFailed;
    } else if (notice === T.pauseFailed || notice === T.resumeFailed) {
      notice = '';
    }
  }
  let mountedShell = true;
  await mountShellAfterStorageRead().catch(() => {
    mountedShell = false;
    return undefined;
  });
  let rendered = true;
  await render().catch(() => {
    rendered = false;
    return undefined;
  });
  if (!rendered) {
    const currentPauseBtn = document.getElementById('pause-recording') as HTMLButtonElement | null;
    if (currentPauseBtn) {
      currentPauseBtn.disabled = pauseBusy || stopping;
      if (!mountedShell && !pauseBusy && !stopping) {
        const pausedNow = sameScope && reply?.ok ? reply.paused : !wantPaused;
        activePauseButtonPaused = pausedNow;
        currentPauseBtn.textContent = pausedNow ? T.resume : T.pause;
        currentPauseBtn.className = pausedNow ? 'primary btn-block' : 'btn-secondary btn-block';
        currentPauseBtn.setAttribute('aria-pressed', pausedNow ? 'true' : 'false');
      }
    }
    const currentStopBtn = document.getElementById('stop-recording') as HTMLButtonElement | null;
    if (currentStopBtn) currentStopBtn.disabled = pauseBusy || stopping;
    syncLiveNoteControlsDisabled();
    if (!mountedShell && !pauseBusy && !stopping) {
      syncFallbackNotice();
    }
  }
}

async function stopRecording(): Promise<void> {
  if (stopping || pauseBusy) return;
  stopping = true;
  liveNoteOpSeq += 1;
  liveNoteBusy = false;
  notice = T.uploading;
  const pauseBtn = document.getElementById('pause-recording') as HTMLButtonElement | null;
  const stopBtn = document.getElementById('stop-recording') as HTMLButtonElement | null;
  if (pauseBtn) pauseBtn.disabled = true;
  if (stopBtn) stopBtn.disabled = true;
  syncLiveNoteControlsDisabled();
  const existingNotice = document.getElementById('popup-notice');
  if (existingNotice) existingNotice.replaceChildren(notice);
  else root.append(h('p', { class: 'alert-banner', id: 'popup-notice', role: 'alert' }, notice));
  let reply: StopReply | null = null;
  let beforeScope: ActiveAccountScope | null = null;
  try {
    beforeScope = await readActiveAccountScope();
    reply = (await chrome.runtime.sendMessage({ type: 'stop' })) as StopReply;
  } catch {
    reply = null;
  } finally {
    stopping = false;
  }
  const afterScope = await readActiveAccountScope();
  const sameScope = sameActiveAccountScope(beforeScope, afterScope);
  if (sameScope) {
    notice =
      !reply || (!reply.ok && reply.reason === 'error')
        ? T.stopFailed
        : !reply.ok
          ? T.recordingIdle
          : reply.uploaded
            ? T.uploaded
            : T.uploadFailed;
    if (reply?.ok || (reply && !reply.ok && reply.reason === 'idle')) {
      resetLiveNoteState();
      await clearSessionLiveNotes(chrome.storage.session).catch(() => undefined);
    }
    if (reply?.ok && typeof reply.meetingId === 'string' && reply.meetingId.trim().length > 0) {
      const staleRec = (await area.get(RECORDING_KEY).catch(() => ({}) as Record<string, unknown>))[RECORDING_KEY] as RecordingState | undefined;
      if (staleRec?.meetingId === reply.meetingId) {
        await area.remove(RECORDING_KEY).catch(() => undefined);
      }
    }
  } else if (notice === T.uploading) {
    notice = '';
  }
  // Reflect stop result (or retained Stop on error) immediately without waiting for slow/hung /me (#4725).
  let mountedShell = true;
  await mountShellAfterStorageRead().catch(() => {
    mountedShell = false;
    return undefined;
  });
  let rendered = true;
  await render().catch(() => {
    rendered = false;
    return undefined;
  });
  if (!rendered) {
    const currentPauseBtn = document.getElementById('pause-recording') as HTMLButtonElement | null;
    if (currentPauseBtn) currentPauseBtn.disabled = pauseBusy || stopping;
    const currentStopBtn = document.getElementById('stop-recording') as HTMLButtonElement | null;
    if (currentStopBtn) currentStopBtn.disabled = pauseBusy || stopping;
    syncLiveNoteControlsDisabled();
    if (!mountedShell && !pauseBusy && !stopping) {
      syncFallbackNotice();
    }
  }
}

const legacyKey = (address: string, orgId: string, tokenId: string, meetingId: string): string =>
  `${address}\0${orgId}\0${tokenId}\0${meetingId}`;

async function verifyLegacyPending(candidates: RecordingMeta[], state: State, me: Me, token: string): Promise<void> {
  const toCheck: RecordingMeta[] = [];
  const claimedKeys = new Set<string>();
  for (const m of candidates) {
    if (toCheck.length >= VERIFY_LEGACY_MAX_PER_PASS) break;
    const key = legacyKey(state.apiAddress, me.orgId, me.tokenId, m.meetingId);
    if (verifiedLegacyChecked.has(key) || verifiedLegacyInFlight.has(key)) continue;
    verifiedLegacyInFlight.add(key);
    claimedKeys.add(key);
    toCheck.push(m);
  }
  if (toCheck.length === 0) return;

  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let flushChain: Promise<void> = Promise.resolve();
  let disposed = false;

  try {
    const client = createClient(state.apiAddress, token);
    const queue = [...toCheck];
    const pendingOwned: string[] = [];

    const runFlush = async (): Promise<void> => {
      const batch = pendingOwned.splice(0, pendingOwned.length);
      if (batch.length === 0) return;
      try {
        // Re-check store rows, RECORDING_KEY, scope keys, and active account once per batch rather than per item (#4725).
        const [currentState, currentLeft, rawRec, rawExistingScopes] = await Promise.all([
          loadState(area),
          store.list(me.orgId).catch(() => [] as RecordingMeta[]),
          area.get(RECORDING_KEY),
          area.get(batch.map(pendingScopeKey)),
        ]);
        const currentAccount = activeAccount(currentState);
        if (
          currentState.appAddress !== state.appAddress ||
          currentState.apiAddress !== state.apiAddress ||
          currentAccount?.orgId !== me.orgId ||
          currentAccount.token !== token
        ) {
          return;
        }
        const liveIds = new Set(currentLeft.map((row) => row.meetingId));
        const activeRec = rawRec[RECORDING_KEY] as RecordingState | undefined;
        const recoveredScopes: Record<string, RecordingScope> = {};
        for (const meetingId of batch) {
          if (!liveIds.has(meetingId)) continue;
          if (activeRec && activeRec.meetingId === meetingId) continue;
          const scopeKey = pendingScopeKey(meetingId);
          const existingScope = readPendingScope(rawExistingScopes[scopeKey]);
          if (existingScope && recordingScopeMatch(existingScope, currentState, me) !== 'unverified') continue;
          recoveredScopes[scopeKey] = { orgId: me.orgId, address: state.apiAddress, tokenId: me.tokenId };
        }
        if (Object.keys(recoveredScopes).length > 0) {
          const saved = await area.set(recoveredScopes).then(() => true, () => false);
          if (saved) void render().catch(() => undefined);
        }
      } catch {
        // Keep legacy scope flush resilient to transient storage failures.
      }
    };

    const enqueueFlush = (): Promise<void> => {
      clearTimeout(flushTimer);
      flushTimer = undefined;
      flushChain = flushChain.then(runFlush, runFlush);
      return flushChain;
    };

    const scheduleFlush = (): void => {
      if (disposed || flushTimer !== undefined) return;
      flushTimer = setTimeout(() => {
        flushTimer = undefined;
        void enqueueFlush();
      }, 0);
    };

    const worker = async (): Promise<void> => {
      while (queue.length > 0) {
        const m = queue.shift();
        if (!m) break;
        const key = legacyKey(state.apiAddress, me.orgId, me.tokenId, m.meetingId);
        try {
          const status = await client.extensionMeetingOwned(m.meetingId, {
            signal: AbortSignal.timeout(CONFIG_DISCOVERY_TIMEOUT_MS),
          });
          if (status === 'not_owned') recordVerifiedLegacyChecked(key);
          else if (status === 'owned') {
            pendingOwned.push(m.meetingId);
            scheduleFlush();
          }
        } catch {
          // Isolate per-item errors so sibling items still verify and failed items can retry later.
        } finally {
          claimedKeys.delete(key);
          verifiedLegacyInFlight.delete(key);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(5, toCheck.length) }, worker));
    await enqueueFlush();
  } catch {
    // Keep background legacy verification non-fatal.
  } finally {
    disposed = true;
    clearTimeout(flushTimer);
    flushTimer = undefined;
    for (const key of claimedKeys) verifiedLegacyInFlight.delete(key);
  }
}

async function confirmDiscardRecording(
  state: State,
  me: Me,
  client: ReturnType<typeof createClient>,
  meta: RecordingMeta,
): Promise<void> {
  if (inFlightDiscardIds.has(meta.id) || retryBusyId === meta.id || inFlightRetryIds.has(meta.id)) return;
  const opSeq = discardOpSeq;
  const expectedScope: ActiveAccountScope = {
    appAddress: state.appAddress,
    apiAddress: state.apiAddress,
    orgId: me.orgId,
    tokenId: me.tokenId || null,
  };
  inFlightDiscardIds.add(meta.id);
  try {
    await render();
    if (opSeq !== discardOpSeq) return;
    const afterRenderScope = await readActiveAccountScope();
    if (opSeq !== discardOpSeq || !sameActiveAccountScope(expectedScope, afterRenderScope)) return;
    // Cancel any active or scheduled background auto-upload for this recording before deleting local chunks.
    if (pendingUploadHandledByBackground) {
      const cancelReply = await chrome.runtime
        .sendMessage({ type: 'pending-upload:cancel', id: meta.id })
        .catch(() => null);
      if (isHandledPendingUploadReply(cancelReply)) {
        applyPendingAutoSnapshot(cancelReply.snapshot);
      }
      const postCancelScope = await readActiveAccountScope();
      if (opSeq !== discardOpSeq || !sameActiveAccountScope(expectedScope, postCancelScope)) return;
    }
    await reportEnded(client, meta);
    await store.remove(meta.id);
    await area.remove(pendingScopeKey(meta.meetingId)).catch(() => undefined);
  } catch {
    // Keep recovery graceful so IndexedDB errors do not strand disabled confirmation buttons.
  } finally {
    if (opSeq === discardOpSeq) {
      inFlightDiscardIds.delete(meta.id);
      const latestState = await loadState(area).catch(() => null);
      const currentAcc =
        latestState !== null && Object.hasOwn(latestState.accounts, me.orgId)
          ? latestState.accounts[me.orgId]
          : undefined;
      const sameActiveOrg =
        latestState !== null &&
        currentAcc !== undefined &&
        latestState.appAddress === state.appAddress &&
        latestState.apiAddress === state.apiAddress &&
        activeAccount(latestState)?.orgId === me.orgId &&
        (currentAcc.tokenId === undefined || currentAcc.tokenId === me.tokenId);
      if (opSeq === discardOpSeq && sameActiveOrg) {
        if (confirmDiscardId === meta.id) confirmDiscardId = null;
        await render().catch(() => undefined);
      }
    }
  }
}

async function retryPendingRecording(
  state: State,
  me: Me,
  client: ReturnType<typeof createClient>,
  meta: RecordingMeta,
): Promise<void> {
  if (retryBusyId !== null || inFlightDiscardIds.has(meta.id) || inFlightRetryIds.has(meta.id)) return;
  const opSeq = ++retryOpSeq;
  const expectedScope: ActiveAccountScope = {
    appAddress: state.appAddress,
    apiAddress: state.apiAddress,
    orgId: me.orgId,
    tokenId: me.tokenId || null,
  };
  retryBusyId = meta.id;
  inFlightRetryIds.add(meta.id);
  if (confirmDiscardId === meta.id) confirmDiscardId = null;
  let uploadedOk = false;
  let attemptedUpload = false;
  try {
    await render();
    if (opSeq !== retryOpSeq) return;
    const afterRenderScope = await readActiveAccountScope();
    if (opSeq !== retryOpSeq || !sameActiveAccountScope(expectedScope, afterRenderScope)) return;
    attemptedUpload = true;
    const { uploads } = await client
      .config({ signal: AbortSignal.timeout(CONFIG_DISCOVERY_TIMEOUT_MS) })
      .catch(() => ({ uploads: 'direct' as const }));
    const done = await uploadSaved({ store }, client, uploads, meta);
    uploadedOk = done.ok;
    if (uploadedOk) {
      await area.remove(pendingScopeKey(meta.meetingId)).catch(() => undefined);
    }
  } catch {
    uploadedOk = false;
  } finally {
    const latestState = await loadState(area).catch(() => null);
    const currentAcc =
      latestState !== null && Object.hasOwn(latestState.accounts, me.orgId)
        ? latestState.accounts[me.orgId]
        : undefined;
    const stillSignedIn =
      latestState !== null &&
      currentAcc !== undefined &&
      latestState.appAddress === state.appAddress &&
      latestState.apiAddress === state.apiAddress &&
      (currentAcc.tokenId === undefined || currentAcc.tokenId === me.tokenId);
    if (uploadedOk && stillSignedIn) {
      const recentKey = recentMeetingsAccountKey({
        appAddress: state.appAddress,
        apiAddress: state.apiAddress,
        orgId: me.orgId,
        tokenId: me.tokenId,
      });
      if (recentKey) {
        await recordRecentMeeting(area, recentKey, {
          meetingId: meta.meetingId,
          title: sanitizeDisplayTitle(meta.title) || T.agendaUntitled,
          recordedAtMs: Date.now(),
          lengthSeconds:
            typeof meta.elapsedMs === 'number' && Number.isFinite(meta.elapsedMs) && meta.elapsedMs > 0
              ? Math.max(0, Math.round(meta.elapsedMs / 1000))
              : 0,
          status: 'uploaded',
        }).catch(() => undefined);
      }
    }
    const sameActiveOrg =
      latestState !== null && stillSignedIn && activeAccount(latestState)?.orgId === me.orgId;
    if (attemptedUpload && opSeq === retryOpSeq && sameActiveOrg) {
      notice = uploadedOk ? T.uploaded : T.uploadFailed;
    }
    inFlightRetryIds.delete(meta.id);
    if (opSeq === retryOpSeq && retryBusyId === meta.id) retryBusyId = null;
    if (opSeq === retryOpSeq || sameActiveOrg) {
      await render().catch(() => undefined);
    }
  }
}

async function pendingView(state: State, me: Me, token: string): Promise<Node[]> {
  const left = await store.list(me.orgId).catch(() => [] as RecordingMeta[]);
  if (left.length === 0) return [];
  const scopeKeys = left.map((m) => pendingScopeKey(m.meetingId));
  // Confirm rows remain in store after reading RECORDING_KEY/scopeKeys so a concurrent upload cleanup cannot misclassify a deleted row (#4725).
  const [rawRecording, rawScopes, confirmedLeft] = await Promise.all([
    area.get(RECORDING_KEY),
    area.get(scopeKeys),
    store.list(me.orgId).catch(() => [] as RecordingMeta[]),
  ]);
  const confirmedIds = new Set(confirmedLeft.map((m) => m.meetingId));
  const recording = rawRecording[RECORDING_KEY] as RecordingState | undefined;
  const client = createClient(state.apiAddress, token);
  const canVerifyLegacy = me.scopes.includes('meetings');
  const idle: RecordingMeta[] = [];
  const unscoped: RecordingMeta[] = [];
  // Scoped entries stay isolated by server+tokenId; unscoped or tokenId-less entries verify asynchronously via extensionStatus (#4725).
  for (const m of left) {
    if (!confirmedIds.has(m.meetingId)) continue;
    if (recording && recording.meetingId === m.meetingId) continue;
    const localScope = readPendingScope(rawScopes[pendingScopeKey(m.meetingId)]);
    if (localScope) {
      const scopeMatch = recordingScopeMatch(localScope, state, me);
      if (scopeMatch === 'same') {
        idle.push(m);
        continue;
      }
      if (scopeMatch === 'other') continue;
    }
    if (canVerifyLegacy && !verifiedLegacyChecked.has(legacyKey(state.apiAddress, me.orgId, me.tokenId, m.meetingId))) {
      unscoped.push(m);
    }
  }
  if (unscoped.length > 0) void verifyLegacyPending(unscoped, state, me, token).catch(() => undefined);
  idle.sort((a, b) => {
    const aStarted = typeof a.startedAt === 'number' && Number.isFinite(a.startedAt) ? a.startedAt : Number.MAX_SAFE_INTEGER;
    const bStarted = typeof b.startedAt === 'number' && Number.isFinite(b.startedAt) ? b.startedAt : Number.MAX_SAFE_INTEGER;
    return aStarted - bStarted;
  });
  if (idle.length === 0) return [];
  // Hydrate latest background auto-upload status and trigger automatic drain once per open/scope.
  if (pendingAutoStatus === null && typeof chrome.storage?.session?.get === 'function') {
    const sessionBag = await chrome.storage.session.get(PENDING_UPLOAD_STATUS_SESSION_KEY).catch(() => null);
    if (sessionBag && typeof sessionBag === 'object' && Object.hasOwn(sessionBag, PENDING_UPLOAD_STATUS_SESSION_KEY)) {
      const rawSessionStatus = (sessionBag as Record<string, unknown>)[PENDING_UPLOAD_STATUS_SESSION_KEY];
      if (rawSessionStatus !== undefined) {
        pendingUploadHandledByBackground = true;
        applyPendingAutoSnapshot(rawSessionStatus);
      }
    }
  }
  const triggerKey = `${state.apiAddress}\0${me.orgId}\0${me.tokenId}\0${idle.map((m) => m.id).join(',')}`;
  if (pendingTriggeredKey !== triggerKey) {
    pendingTriggeredKey = triggerKey;
    const triggerReply = await chrome.runtime
      .sendMessage({ type: 'pending-upload:trigger', reason: 'popup_open' })
      .catch(() => null);
    if (isHandledPendingUploadReply(triggerReply)) {
      pendingUploadHandledByBackground = true;
      applyPendingAutoSnapshot(triggerReply.snapshot);
    }
  }
  return [
    h(
      'div',
      { class: 'card' },
      h('h2', {}, T.pending),
      ...idle.map((meta) => {
        const safeMetaTitle = sanitizeDisplayTitle(meta.title) || T.agendaUntitled;
        const autoStatus = matchingPendingAutoStatus(meta.id, state, me);
        const isAutoActive =
          autoStatus !== null &&
          (autoStatus.phase === 'queued' || autoStatus.phase === 'uploading' || autoStatus.phase === 'retrying');
        const isAutoUploading = autoStatus?.phase === 'uploading';
        const isAutoStopped =
          autoStatus !== null && (autoStatus.phase === 'failed' || autoStatus.phase === 'auth_error');
        const isConfirming = confirmDiscardId === meta.id;
        const isBusy = inFlightDiscardIds.has(meta.id) || retryBusyId === meta.id || inFlightRetryIds.has(meta.id);
        const autoStatusNode =
          autoStatus === null
            ? null
            : autoStatus.phase === 'retrying'
              ? h(
                  'p',
                  { class: 'note pending-auto-status', id: `pending-status-${meta.id}`, role: 'status', 'aria-live': 'polite' },
                  T.pendingAutoRetrying,
                )
              : autoStatus.phase === 'uploading' || autoStatus.phase === 'queued'
                ? h(
                    'p',
                    { class: 'note pending-auto-status', id: `pending-status-${meta.id}`, role: 'status', 'aria-live': 'polite' },
                    T.pendingAutoUploading,
                  )
                : autoStatus.phase === 'auth_error'
                  ? h(
                      'p',
                      { class: 'note pending-auto-status is-error', id: `pending-status-${meta.id}`, role: 'status', 'aria-live': 'polite' },
                      T.pendingAutoAuthError,
                    )
                  : h(
                      'p',
                      { class: 'note pending-auto-status is-error', id: `pending-status-${meta.id}`, role: 'status', 'aria-live': 'polite' },
                      T.pendingAutoFailed,
                    );
        const handleManualRetryClick = () => {
          if (pendingUploadHandledByBackground || isAutoStopped) {
            void chrome.runtime
              .sendMessage({ type: 'pending-upload:retry-one', id: meta.id })
              .then((reply) => {
                if (isHandledPendingUploadReply(reply)) {
                  pendingUploadHandledByBackground = true;
                  applyPendingAutoSnapshot(reply.snapshot);
                  return render();
                }
                return retryPendingRecording(state, me, client, meta);
              })
              .catch(() => retryPendingRecording(state, me, client, meta));
            return;
          }
          void retryPendingRecording(state, me, client, meta);
        };
        const actions = isConfirming
          ? h(
              'div',
              { class: 'stack-xs pending-confirm', role: 'group', 'aria-label': T.discardConfirm },
              h('p', { class: 'note' }, T.discardConfirm),
              h(
                'div',
                { class: 'row' },
                // Discarding a left-over copy ends that meeting's recording too (best effort), so the app's recording chip lets go (#3196).
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn-danger btn-sm',
                    'aria-label': `${T.discardConfirmAction}: ${safeMetaTitle}`,
                    disabled: isBusy,
                    'aria-busy': isBusy ? 'true' : undefined,
                    onclick: () => void confirmDiscardRecording(state, me, client, meta),
                  },
                  T.discardConfirmAction,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn-secondary btn-sm',
                    id: `pending-confirm-cancel-${meta.id}`,
                    'aria-label': `${T.discardCancel}: ${safeMetaTitle}`,
                    disabled: isBusy,
                    onclick: () => {
                      if (inFlightDiscardIds.has(meta.id) || retryBusyId === meta.id || inFlightRetryIds.has(meta.id)) return;
                      confirmDiscardId = null;
                      void render().then(() => document.getElementById(`pending-discard-${meta.id}`)?.focus());
                    },
                  },
                  T.discardCancel,
                ),
              ),
            )
          : h(
              'div',
              { class: 'row' },
              ...(!isAutoActive
                ? [
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn-secondary btn-sm',
                        id: `pending-retry-${meta.id}`,
                        'aria-label': `${T.retry}: ${safeMetaTitle}`,
                        disabled: isBusy || retryBusyId !== null,
                        onclick: handleManualRetryClick,
                      },
                      T.retry,
                    ),
                  ]
                : []),
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn-outline btn-sm',
                  id: `pending-discard-${meta.id}`,
                  'aria-label': `${T.discard}: ${safeMetaTitle}`,
                  disabled: isBusy || isAutoUploading,
                  'aria-busy': isBusy || isAutoUploading ? 'true' : undefined,
                  onclick: () => {
                    if (
                      inFlightDiscardIds.has(meta.id) ||
                      retryBusyId === meta.id ||
                      inFlightRetryIds.has(meta.id) ||
                      isAutoUploading
                    ) {
                      return;
                    }
                    confirmDiscardId = meta.id;
                    void render().then(() => document.getElementById(`pending-confirm-cancel-${meta.id}`)?.focus());
                  },
                },
                T.discard,
              ),
            );
        return h(
          'div',
          { class: 'pending-row' },
          h('span', {}, `${safeMetaTitle} (${formatSafeClock(meta.elapsedMs)})`),
          autoStatusNode,
          actions,
        );
      }),
    ),
  ];
}

if (typeof chrome.storage?.onChanged?.addListener === 'function') {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (document.getElementById('root') !== root) return;
    if (areaName !== 'session' || typeof changes !== 'object' || changes === null) return;
    if (!Object.hasOwn(changes, PENDING_UPLOAD_STATUS_SESSION_KEY)) return;
    pendingUploadHandledByBackground = true;
    const nextVal = changes[PENDING_UPLOAD_STATUS_SESSION_KEY]?.newValue;
    if (applyPendingAutoSnapshot(nextVal)) {
      void render().catch(() => undefined);
    }
  });
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('online', () => {
    if (document.getElementById('root') !== root) return;
    pendingTriggeredKey = null;
    void chrome.runtime
      .sendMessage({ type: 'pending-upload:trigger', reason: 'online' })
      .then((reply) => {
        if (document.getElementById('root') !== root) return undefined;
        if (isHandledPendingUploadReply(reply)) {
          pendingUploadHandledByBackground = true;
          if (applyPendingAutoSnapshot(reply.snapshot)) {
            return render();
          }
        }
        return undefined;
      })
      .catch(() => undefined);
  });
}

void render().catch(() => undefined);
