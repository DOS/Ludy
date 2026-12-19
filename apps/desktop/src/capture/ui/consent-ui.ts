// SPDX-License-Identifier: AGPL-3.0-only
// Consent window DOM controller (ludy-desktop://ui/consent.html). Talks strictly via preload bridge with zero network/token access.
import type { BuiltInSummaryTemplate, MeetingLanguage, MeetingVisibility } from '../consent.ts';

interface OfferedWindowView {
  hwnd: string;
  pid: number;
  client: string;
  appName: string;
  title: string;
}

interface AgendaEventView {
  id?: string;
  title: string;
  startsAt: string;
  endsAt: string;
  joinHost: string | null;
}

interface LinkTargetOptionView {
  id: string;
  name: string;
}

export interface ConsentViewState {
  busy: boolean;
  error: string | null;
  systemFallbackRequired: boolean;
  windows: readonly OfferedWindowView[];
  agendaEnabled: boolean;
  agendaEvents: readonly AgendaEventView[];
  /** The one event the window may ASK about; never attached without the person's answer. */
  suggestedEventId?: string | null;
  /** Optional event preselected when launched from Home's upcoming list (still requires explicit consent). */
  preselectedEventId?: string | null;
  /** Set when the server refused the chosen event: the drop-down goes back to none. */
  clearEventSelection?: boolean;
  /** Optional active projects and recently linked customers (#8723). */
  linkTargets?: {
    projects: readonly LinkTargetOptionView[];
    parties: readonly LinkTargetOptionView[];
  };
  /** Set when the server refused the selected project/customer: pickers reset to none. */
  clearLinkSelection?: boolean;
  strictConsentPolicy?: boolean;
  macAudioSettingsAvailable?: boolean;
  summaryTemplate?: BuiltInSummaryTemplate;
  noticeVersion: string;
  noticeText: { vi: string; en: string };
}

type ConsentView = ConsentViewState & { strictConsentPolicy?: boolean };

interface DesktopBridge {
  consentInit(): Promise<ConsentView>;
  consentRefreshWindows(): Promise<OfferedWindowView[]>;
  consentRefreshAgenda(): Promise<{ events: AgendaEventView[]; suggestedId: string | null }>;
  consentRefreshLinkTargets?: () => Promise<{ projects: LinkTargetOptionView[]; parties: LinkTargetOptionView[] }>;
  consentCopyNotice(language: 'vi' | 'en'): Promise<void>;
  consentStart(draft: Record<string, unknown>): Promise<{ ok: boolean; error?: string; systemFallbackRequired?: boolean; macAudioSettingsAvailable?: boolean }>;
  consentCancel(): Promise<void>;
  openMacAudioSettings?: () => Promise<void>;
  onConsentState(cb: (state: ConsentView) => void): () => void;
}

/** Methods a strict org accepts: written notice only, never `told_at_start` (#9907). */
const WRITTEN_CONSENT_METHODS = ['in_call_chat', 'in_invite', 'in_writing'] as const;
/** What a standard (default) org sends on a 1-click start: the Terms of Service cover the participant notice (#9907). */
export const STANDARD_CONSENT_METHOD = 'told_at_start';
const BUILT_IN_SUMMARY_TEMPLATES = ['general', 'briefing', 'customer', 'supplier', 'one_on_one'] as const;
const DEFAULT_SUMMARY_TEMPLATE: BuiltInSummaryTemplate = 'general';
const ALLOWED_MEETING_LANGUAGES = ['vi', 'en'] as const;
const DEFAULT_MEETING_LANGUAGE: MeetingLanguage = 'vi';
const ALLOWED_MEETING_VISIBILITIES = ['attendees', 'org'] as const;
const DEFAULT_MEETING_VISIBILITY: MeetingVisibility = 'attendees';
const TITLE_REQUIRED_ERROR = 'Vui lòng nhập tên cuộc họp trước khi ghi.';
const SYSTEM_FALLBACK_REQUIRED_ERROR =
  'Vui lòng đánh dấu xác nhận ghi toàn bộ âm thanh máy tính (hoặc chọn Ghi âm trực tiếp).';
const REFRESH_PARTIAL_ERROR =
  'Không thể làm mới toàn bộ danh sách lúc này; các mục đã tải vẫn được giữ nguyên.';
const INIT_FAILED_ERROR =
  'Không thể tải trạng thái cửa sổ ghi âm, hãy bấm Làm mới hoặc thử lại.';
const MAC_SETTINGS_OPEN_ERROR =
  'Không thể mở Cài đặt âm thanh macOS. Hãy mở thủ công trong Cài đặt hệ thống > Quyền riêng tư & Bảo mật.';
const CONSENT_TITLE_MAX_CHARS = 200;
const MINUTE_MS = 60_000;
const IMMINENT_BEFORE_MS = 5 * 60_000;

const GENERIC_WINDOW_TITLES: ReadonlySet<string> = new Set([
  'zoom',
  'zoom workplace',
  'zoom meeting',
  'microsoft teams',
  'teams',
  'zalo',
  'zalo pc',
  'slack',
  'meeting',
  'huddle',
]);

const KNOWN_APP_TITLE_LABELS = [
  'Zoom Workplace',
  'Zoom Meeting',
  'Zoom',
  'Microsoft Teams',
  'Teams',
  'Zalo PC',
  'Zalo',
  'Slack',
] as const;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strips generic app-name suffixes/prefixes from a detected meeting window title so users can fill
 * a clean meeting title in 1 click without importing any runtime module (#9717).
 */
export function cleanOfferedWindowTitle(
  win: Pick<OfferedWindowView, 'appName' | 'title'> | null | undefined,
): string | null {
  if (!win || typeof win.title !== 'string') return null;
  let cleaned = win.title.replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;

  const appLabels = new Set<string>(KNOWN_APP_TITLE_LABELS);
  if (typeof win.appName === 'string' && win.appName.trim().length > 0) {
    appLabels.add(win.appName.trim());
  }
  const sortedLabels = [...appLabels].sort((a, b) => b.length - a.length);

  for (let pass = 0; pass < 2; pass += 1) {
    let changed = false;
    for (const label of sortedLabels) {
      const escaped = escapeRegExp(label);
      const suffixRe = new RegExp(`\\s*(?:-|\\u2013|\\||:)\\s*${escaped}$`, 'i');
      const prefixRe = new RegExp(`^${escaped}\\s*(?:-|\\u2013|\\||:)\\s*`, 'i');
      const withoutSuffix = cleaned.replace(suffixRe, '').trim();
      if (withoutSuffix !== cleaned) {
        cleaned = withoutSuffix;
        changed = true;
      }
      const withoutPrefix = cleaned.replace(prefixRe, '').trim();
      if (withoutPrefix !== cleaned) {
        cleaned = withoutPrefix;
        changed = true;
      }
    }
    if (!changed) break;
  }

  if (cleaned.length > CONSENT_TITLE_MAX_CHARS) {
    cleaned = Array.from(cleaned.slice(0, CONSENT_TITLE_MAX_CHARS * 2))
      .slice(0, CONSENT_TITLE_MAX_CHARS)
      .join('');
  }
  cleaned = cleaned.toWellFormed().trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (GENERIC_WINDOW_TITLES.has(lower)) return null;
  if (typeof win.appName === 'string' && lower === win.appName.trim().toLowerCase()) return null;
  return cleaned;
}

/**
 * Formats a deterministic countdown label for Consent's upcoming agenda suggestion & dropdown items
 * (mirrors home-model.ts without adding any runtime import under ludy-desktop://ui/, #9717).
 */
export function formatConsentAgendaCountdown(
  startsAt: string,
  endsAt: string,
  nowMs: number = Date.now(),
): { readonly kind: 'in-progress' | 'imminent' | 'upcoming'; readonly label: string } | null {
  if (!Number.isFinite(nowMs) || startsAt.length === 0) return null;
  const startsAtMs = Date.parse(startsAt);
  if (Number.isNaN(startsAtMs)) return null;
  const endsAtMs = endsAt.length > 0 ? Date.parse(endsAt) : Number.NaN;
  const hasValidEnd = !Number.isNaN(endsAtMs) && endsAtMs > startsAtMs;

  if (nowMs >= startsAtMs) {
    if (hasValidEnd && nowMs < endsAtMs) {
      return { kind: 'in-progress', label: 'Đang diễn ra' };
    }
    return null;
  }

  const deltaMs = startsAtMs - nowMs;
  if (deltaMs < MINUTE_MS) {
    return { kind: 'imminent', label: 'Sắp bắt đầu' };
  }

  const minutes = Math.ceil(deltaMs / MINUTE_MS);
  const label =
    minutes < 60
      ? `Còn ${minutes} phút`
      : minutes % 60 === 0
        ? `Còn ${Math.floor(minutes / 60)} giờ`
        : `Còn ${Math.floor(minutes / 60)} giờ ${minutes % 60} phút`;

  if (deltaMs <= IMMINENT_BEFORE_MS) {
    return { kind: 'imminent', label };
  }
  return { kind: 'upcoming', label };
}

/**
 * Reports the single remaining required prerequisite blocking #submit-btn before recording starts (#9717).
 * Order matches the form's top-to-bottom validation rules cleanly with zero AI calls.
 */
export function consentStartBlocker(input: {
  title: string;
  joinUrl?: string;
  consentMethod: string;
  consentAgreed: boolean;
  strictConsentPolicy?: boolean;
  systemFallbackRequired?: boolean;
  fallbackConfirmed?: boolean;
  isMicOnly?: boolean;
}): {
  readonly kind: 'title' | 'joinUrl' | 'consentMethod' | 'consentAgreed' | 'systemFallback';
  readonly message: string;
} | null {
  if (input.title.trim().length === 0) {
    return {
      kind: 'title',
      message: 'Còn thiếu: nhập tên cuộc họp trước khi bắt đầu ghi.',
    };
  }
  const rawJoinUrl = (input.joinUrl ?? '').trim();
  if (rawJoinUrl.length > 0 && !isValidHttpsJoinUrl(rawJoinUrl)) {
    return {
      kind: 'joinUrl',
      message: 'Còn thiếu: liên kết cuộc họp phải bắt đầu bằng https:// hoặc để trống.',
    };
  }
  // Standard org policy (the default, 2026-12-18 owner decision, #9907): the Terms of Service cover the notice, so the
  // hidden method picker and checkbox never block a 1-click start. Only a strict org (known after the server's
  // fail-closed 422 CONSENT_METHOD_NOT_ALLOWED) needs a written method and an explicit confirmation.
  if (input.strictConsentPolicy) {
    if (!(WRITTEN_CONSENT_METHODS as readonly string[]).includes(input.consentMethod)) {
      return {
        kind: 'consentMethod',
        message: 'Còn thiếu: chọn cách báo trước bằng khung chat, thư mời hoặc văn bản.',
      };
    }
    if (!input.consentAgreed) {
      return {
        kind: 'consentAgreed',
        message: 'Còn thiếu: đánh dấu xác nhận đã thông báo và người tham gia đồng ý ghi âm.',
      };
    }
  }
  if (input.systemFallbackRequired && !input.isMicOnly && !input.fallbackConfirmed) {
    return {
      kind: 'systemFallback',
      message: 'Còn thiếu: đánh dấu xác nhận ghi toàn bộ âm thanh máy tính (hoặc chọn Ghi âm trực tiếp).',
    };
  }
  return null;
}

export const QUICK_TITLE_COPY: Record<MeetingLanguage, { label: string; ariaLabel: string }> = {
  vi: {
    label: 'Điền nhanh theo giờ',
    ariaLabel: 'Điền nhanh theo giờ cho tên cuộc họp',
  },
  en: {
    label: 'Use current time',
    ariaLabel: 'Use current time for meeting title',
  },
};

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}

/** Formats local `HH:mm DD/MM` timestamp matching Chrome Extension's `formatMeetingStamp` (#9486). */
export function formatMeetingStamp(now: Date = new Date()): string {
  const valid = Number.isNaN(now.getTime()) ? new Date() : now;
  return `${twoDigits(valid.getHours())}:${twoDigits(valid.getMinutes())} ${twoDigits(valid.getDate())}/${twoDigits(valid.getMonth() + 1)}`;
}

/** Formats a deterministic localized quick meeting title (`vi`/`en`) with zero AI calls (#9486). */
export function quickMeetingTitle(now: Date = new Date(), lang: MeetingLanguage = DEFAULT_MEETING_LANGUAGE): string {
  const stamp = formatMeetingStamp(now);
  return normalizeMeetingLanguage(lang) === 'en' ? `Meeting ${stamp}` : `Cuộc họp ${stamp}`;
}

/** Resolves `vi` or `en` for quick title generation from meeting language radios or document lang (#9486). */
export function resolveQuickTitleLanguage(options?: {
  meetingLangEnChecked?: boolean;
  meetingLangViChecked?: boolean;
  documentLang?: string | null;
}): MeetingLanguage {
  if (options?.meetingLangEnChecked) return 'en';
  if (options?.meetingLangViChecked) return 'vi';
  const docLang = options?.documentLang?.trim();
  if (docLang && /^en(-|_|$)/i.test(docLang)) return 'en';
  return DEFAULT_MEETING_LANGUAGE;
}

function normalizeSummaryTemplate(raw: unknown): BuiltInSummaryTemplate {
  return typeof raw === 'string' && (BUILT_IN_SUMMARY_TEMPLATES as readonly string[]).includes(raw)
    ? (raw as BuiltInSummaryTemplate)
    : DEFAULT_SUMMARY_TEMPLATE;
}

function normalizeMeetingLanguage(raw: unknown): MeetingLanguage {
  return typeof raw === 'string' && (ALLOWED_MEETING_LANGUAGES as readonly string[]).includes(raw)
    ? (raw as MeetingLanguage)
    : DEFAULT_MEETING_LANGUAGE;
}

function normalizeMeetingVisibility(raw: unknown): MeetingVisibility {
  return typeof raw === 'string' && (ALLOWED_MEETING_VISIBILITIES as readonly string[]).includes(raw)
    ? (raw as MeetingVisibility)
    : DEFAULT_MEETING_VISIBILITY;
}

function isValidHttpsJoinUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '';
  } catch {
    return false;
  }
}

const SUMMARY_TEMPLATE_LABELS: Record<BuiltInSummaryTemplate, string> = {
  general: 'Tóm tắt chung',
  briefing: 'Họp giao ban',
  customer: 'Họp khách hàng',
  supplier: 'Họp với nhà cung cấp',
  one_on_one: 'Họp 1:1',
};

const MEETING_LANGUAGE_LABELS: Record<MeetingLanguage, string> = {
  vi: 'Tiếng Việt',
  en: 'English',
};

const MEETING_VISIBILITY_LABELS: Record<MeetingVisibility, string> = {
  attendees: 'Người dự họp',
  org: 'Toàn công ty',
};

function cleanSingleLine(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Formats the live collapsed options summary shown in Consent's <details class="template-disclosure"> summary (#9839).
 */
export function formatConsentOptionsSummary(input: {
  summaryTemplate: BuiltInSummaryTemplate | string;
  language: MeetingLanguage | string;
  visibility: MeetingVisibility | string;
  projectName?: string | null;
  partyName?: string | null;
}): string {
  const parts = [
    SUMMARY_TEMPLATE_LABELS[normalizeSummaryTemplate(input.summaryTemplate)],
    MEETING_LANGUAGE_LABELS[normalizeMeetingLanguage(input.language)],
    MEETING_VISIBILITY_LABELS[normalizeMeetingVisibility(input.visibility)],
    cleanSingleLine(input.projectName),
    cleanSingleLine(input.partyName),
  ].filter((part) => part !== '');
  return parts.join(' · ');
}

function isImeComposing(ev: KeyboardEvent): boolean {
  return Boolean(ev.isComposing) || ev.keyCode === 229;
}

function callBridgePromise<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err);
  }
}

export const CONSENT_UI_ORIGIN = 'ludy-desktop://ui';

export function bootConsentUi(): void {
  const bridge = (window as unknown as { ludyDesktopBridge?: DesktopBridge }).ludyDesktopBridge;
  if (!bridge) return;

  let current: ConsentView | null = null;
  let noticeLang: 'vi' | 'en' = 'vi';
  let lastAudioSource = '';
  let appliedPreselectId: string | null = null;
  let lastAutoFilledTitle: string | null = null;
  let summaryTemplateUserChanged = false;
  let submitting = false;
  let refreshSeq = 0;
  let refreshing = false;
  let copySeq = 0;
  let openingMacSettings = false;
  let macSettingsSeq = 0;
  let receivedPushedState = false;
  // Event ids the person already answered "Không phải" or "Đúng" for: the question is not asked again for them.
  const answeredSuggestions = new Set<string>();

  const heading = document.getElementById('heading');
  const form = document.getElementById('consent-form') as HTMLFormElement;
  const windowSelect = document.getElementById('window-select') as HTMLSelectElement;
  const agendaWrap = document.getElementById('agenda-wrap')!;
  const agendaSelect = document.getElementById('agenda-select') as HTMLSelectElement;
  const suggestBox = document.getElementById('suggest-box')!;
  const suggestTitle = document.getElementById('suggest-title')!;
  const suggestDetail = document.getElementById('suggest-detail')!;
  const suggestYes = document.getElementById('suggest-yes') as HTMLButtonElement;
  const suggestNo = document.getElementById('suggest-no') as HTMLButtonElement;
  const agendaHint = document.getElementById('agenda-hint')!;
  const titleInput = document.getElementById('title-input') as HTMLInputElement;
  const quickTitleBtn = document.getElementById('quick-title') as HTMLButtonElement | null;
  const windowTitleFillWrap = document.getElementById('window-title-fill-wrap');
  const windowTitleFillBtn = document.getElementById('window-title-fill') as HTMLButtonElement | null;
  const windowTitlePreview = document.getElementById('window-title-preview');
  const summaryTemplateSelect = document.getElementById('summary-template-select') as HTMLSelectElement | null;
  const optionsSummaryEl = document.getElementById('consent-options-summary');
  const meetingLangVi = document.getElementById('meeting-lang-vi') as HTMLInputElement | null;
  const meetingLangEn = document.getElementById('meeting-lang-en') as HTMLInputElement | null;
  const meetingVisAttendees = document.getElementById('meeting-vis-attendees') as HTMLInputElement | null;
  const meetingVisOrg = document.getElementById('meeting-vis-org') as HTMLInputElement | null;
  const linkTargetsWrap = document.getElementById('link-targets-wrap');
  const projectWrap = document.getElementById('project-wrap');
  const projectSelect = document.getElementById('project-select') as HTMLSelectElement | null;
  const partyWrap = document.getElementById('party-wrap');
  const partySelect = document.getElementById('party-select') as HTMLSelectElement | null;
  const joinUrlInput = document.getElementById('join-url-input') as HTMLInputElement;
  const consentMethod = document.getElementById('consent-method') as HTMLSelectElement;
  const noticeText = document.getElementById('notice-text')!;
  const langToggle = document.getElementById('lang-toggle') as HTMLButtonElement;
  const copyBtn = document.getElementById('copy-notice') as HTMLButtonElement;
  const copyStatus = document.getElementById('copy-status')!;
  const consentAgreed = document.getElementById('consent-agreed') as HTMLInputElement;
  const consentStrictWrap = document.getElementById('consent-strict-wrap') as HTMLElement | null;
  let strictRevealed = false;
  const liveNotes = document.getElementById('live-notes') as HTMLInputElement;
  const fallbackBox = document.getElementById('fallback-box')!;
  const fallbackText = document.getElementById('fallback-text')!;
  const fallbackConfirm = document.getElementById('fallback-confirm') as HTMLInputElement;
  const errorBox = document.getElementById('error-box')!;
  const macSettingsBtn = document.getElementById('mac-settings-btn') as HTMLButtonElement | null;
  const startReadinessHint = document.getElementById('start-readiness-hint');
  const refreshBtn = document.getElementById('refresh-btn') as HTMLButtonElement;
  const cancelBtn = document.getElementById('cancel-btn') as HTMLButtonElement;
  const submitBtn = document.getElementById('submit-btn') as HTMLButtonElement;
  const toldAtStartOption = Array.from(consentMethod.options ?? []).find((o) => o.value === 'told_at_start') ?? null;

  const setFieldInvalid = (el: HTMLElement, invalid: boolean) => {
    if (invalid) el.setAttribute?.('aria-invalid', 'true');
    else el.removeAttribute?.('aria-invalid');
  };

  const clearValidationState = () => {
    setFieldInvalid(titleInput, false);
    setFieldInvalid(joinUrlInput, false);
    setFieldInvalid(consentMethod, false);
    setFieldInvalid(consentAgreed, false);
    setFieldInvalid(fallbackConfirm, false);
  };

  const showError = (msg: string | null) => {
    if (msg) {
      errorBox.textContent = msg;
      errorBox.classList.remove('hidden');
    } else {
      errorBox.textContent = '';
      errorBox.classList.add('hidden');
    }
  };

  const uiLang = resolveQuickTitleLanguage({ documentLang: document.documentElement?.lang ?? null });
  if (quickTitleBtn) {
    const copy = QUICK_TITLE_COPY[uiLang];
    quickTitleBtn.textContent = copy.label;
    quickTitleBtn.setAttribute?.('aria-label', copy.ariaLabel);
  }

  const renderNotice = () => {
    if (!current) return;
    noticeText.textContent = current.noticeText[noticeLang];
    langToggle.textContent = noticeLang === 'vi' ? 'English' : 'Tiếng Việt';
  };

  const clockOf = (iso: string): string => {
    if (typeof iso !== 'string' || iso.trim().length === 0) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  const chosenAgendaId = (): string | undefined => agendaSelect.selectedOptions[0]?.dataset.agendaId;

  const selectedOfferedWindow = (): OfferedWindowView | null => {
    const chosen = windowSelect.value;
    if (!current || !chosen.startsWith('pid:')) return null;
    const pid = Number(chosen.slice(4));
    if (!Number.isInteger(pid)) return null;
    return current.windows.find((w) => w.pid === pid) ?? null;
  };

  let pendingWindowTitle: string | null = null;

  const clearWindowTitleFill = () => {
    pendingWindowTitle = null;
    windowTitleFillBtn?.removeAttribute?.('aria-label');
    if (windowTitlePreview) windowTitlePreview.textContent = '';
    windowTitleFillWrap?.classList.add('hidden');
  };

  const syncWindowTitleFill = () => {
    const cleaned = cleanOfferedWindowTitle(selectedOfferedWindow());
    const differs = cleaned !== null && cleaned !== titleInput.value.trim();
    pendingWindowTitle = differs ? cleaned : null;
    if (!windowTitleFillWrap || !windowTitleFillBtn) return;
    if (pendingWindowTitle) {
      windowTitleFillBtn.textContent = 'Dùng tên cửa sổ họp';
      windowTitleFillBtn.setAttribute?.('aria-label', `Dùng tên cửa sổ họp: ${pendingWindowTitle}`);
      if (windowTitlePreview) windowTitlePreview.textContent = pendingWindowTitle;
      windowTitleFillWrap.classList.remove('hidden');
    } else {
      clearWindowTitleFill();
    }
  };

  const syncStartReadiness = () => {
    const busy = submitting || Boolean(current?.busy);
    const blocker = consentStartBlocker({
      title: titleInput.value,
      joinUrl: joinUrlInput.value,
      consentMethod: consentMethod.value,
      consentAgreed: consentAgreed.checked,
      strictConsentPolicy: Boolean(current?.strictConsentPolicy),
      systemFallbackRequired: Boolean(current?.systemFallbackRequired),
      fallbackConfirmed: fallbackConfirm.checked,
      isMicOnly: windowSelect.value === 'mic-only',
    });
    submitBtn.disabled = busy || blocker !== null;
    submitBtn.textContent = busy ? 'Đang chuẩn bị...' : 'Bắt đầu ghi âm';
    cancelBtn.disabled = busy;
    refreshBtn.disabled = busy || refreshing;
    if (quickTitleBtn) quickTitleBtn.disabled = busy;
    if (windowTitleFillBtn) windowTitleFillBtn.disabled = busy;
    suggestYes.disabled = busy;
    suggestNo.disabled = busy;
    if (!startReadinessHint) return;
    if (!busy && blocker) {
      if (startReadinessHint.textContent !== blocker.message) {
        startReadinessHint.textContent = blocker.message;
      }
      startReadinessHint.dataset.blocker = blocker.kind;
      startReadinessHint.classList.remove('hidden');
      submitBtn.setAttribute?.('aria-describedby', 'start-readiness-hint');
    } else {
      if (startReadinessHint.textContent !== '') {
        startReadinessHint.textContent = '';
      }
      delete startReadinessHint.dataset.blocker;
      startReadinessHint.classList.add('hidden');
      submitBtn.removeAttribute?.('aria-describedby');
    }
  };

  // Question block and hint under the drop-down. Nothing is attached here: only the drop-down value is ever sent.
  const renderSuggestion = () => {
    const state = current;
    const events = state?.agendaEvents ?? [];
    const nothingChosen = agendaSelect.value === '';
    const suggestedId = state?.suggestedEventId ?? null;
    const suggested = suggestedId ? events.find((e) => e.id === suggestedId) : undefined;
    const ask = Boolean(state?.agendaEnabled && suggested && nothingChosen && !answeredSuggestions.has(suggested.id ?? ''));
    if (ask && suggested) {
      suggestTitle.textContent = suggested.title;
      const countdown = formatConsentAgendaCountdown(suggested.startsAt, suggested.endsAt);
      const startClock = clockOf(suggested.startsAt);
      const endClock = clockOf(suggested.endsAt);
      const timeRange =
        startClock && endClock
          ? `${startClock} đến ${endClock}`
          : startClock
            ? startClock
            : endClock
              ? `đến ${endClock}`
              : '';
      const joinHost = suggested.joinHost?.trim() ?? '';
      const baseDetail = [timeRange, joinHost].filter((part) => part !== '').join(', ');
      suggestDetail.textContent = countdown
        ? baseDetail
          ? `${baseDetail} · ${countdown.label}`
          : countdown.label
        : baseDetail;
      suggestBox.classList.remove('hidden');
    } else {
      suggestBox.classList.add('hidden');
    }
    if (state?.agendaEnabled && events.length > 0 && nothingChosen && !ask) agendaHint.classList.remove('hidden');
    else agendaHint.classList.add('hidden');
  };

  const applyAgendaChoice = () => {
    appliedPreselectId = null;
    const selected = agendaSelect.selectedOptions[0];
    if (selected?.dataset.title && titleInput.value.trim() === '') {
      titleInput.value = selected.dataset.title;
      lastAutoFilledTitle = selected.dataset.title;
    }
    renderSuggestion();
    syncWindowTitleFill();
    syncOptionsSummary();
    syncStartReadiness();
  };

  const selectedMeetingLanguage = (): MeetingLanguage =>
    normalizeMeetingLanguage(meetingLangEn?.checked ? 'en' : meetingLangVi?.checked ? 'vi' : DEFAULT_MEETING_LANGUAGE);

  const selectedMeetingVisibility = (): MeetingVisibility =>
    normalizeMeetingVisibility(meetingVisOrg?.checked ? 'org' : meetingVisAttendees?.checked ? 'attendees' : DEFAULT_MEETING_VISIBILITY);

  const selectedLinkTargetName = (
    select: HTMLSelectElement | null,
    items: readonly LinkTargetOptionView[] | undefined,
  ): string | null => {
    if (!select || select.value === '') return null;
    const fromState = items?.find((item) => item.id === select.value)?.name;
    if (fromState) return fromState;
    const fromDom = select.selectedOptions?.[0]?.textContent;
    return fromDom && fromDom !== 'Không chọn' ? fromDom : null;
  };

  const syncOptionsSummary = () => {
    if (!optionsSummaryEl) return;
    const summaryText = formatConsentOptionsSummary({
      summaryTemplate: summaryTemplateSelect ? summaryTemplateSelect.value : DEFAULT_SUMMARY_TEMPLATE,
      language: selectedMeetingLanguage(),
      visibility: selectedMeetingVisibility(),
      projectName: selectedLinkTargetName(projectSelect, current?.linkTargets?.projects),
      partyName: selectedLinkTargetName(partySelect, current?.linkTargets?.parties),
    });
    if (optionsSummaryEl.textContent !== summaryText) {
      optionsSummaryEl.textContent = summaryText;
      optionsSummaryEl.setAttribute?.('title', summaryText);
    }
  };

  const renderState = (state: ConsentView) => {
    const prevAgendaId = state.clearEventSelection ? undefined : chosenAgendaId();
    current = state;
    const prevWin = windowSelect.value;
    windowSelect.innerHTML = '';
    for (const w of state.windows) {
      const opt = document.createElement('option');
      opt.value = `pid:${w.pid}`;
      opt.textContent = w.title && w.title !== w.appName ? `${w.appName}: ${w.title}` : w.appName;
      windowSelect.appendChild(opt);
    }
    const micOpt = document.createElement('option');
    micOpt.value = 'mic-only';
    micOpt.textContent = 'Ghi âm trực tiếp (Micro)';
    windowSelect.appendChild(micOpt);
    if (prevWin && Array.from(windowSelect.options).some((o) => o.value === prevWin)) {
      windowSelect.value = prevWin;
    } else if (windowSelect.options.length > 0) {
      windowSelect.value = windowSelect.options[0]!.value;
    }
    if (lastAudioSource !== '' && windowSelect.value !== lastAudioSource) {
      fallbackConfirm.checked = false;
    }
    lastAudioSource = windowSelect.value;

    const strict = Boolean(state.strictConsentPolicy);
    if (consentStrictWrap) {
      if (strict) consentStrictWrap.classList.remove('hidden');
      else consentStrictWrap.classList.add('hidden');
    }
    const justRevealed = strict && !strictRevealed;
    strictRevealed = strict;
    if (justRevealed) {
      // A strict org needs a fresh, explicit confirmation of a written notice: never carry a tick over.
      consentAgreed.checked = false;
    }
    if (toldAtStartOption) {
      if (strict) {
        toldAtStartOption.hidden = true;
        toldAtStartOption.disabled = true;
        if (typeof (toldAtStartOption as { remove?: () => void }).remove === 'function') {
          toldAtStartOption.remove();
        }
        if (consentMethod.value === 'told_at_start') {
          const fallbackOpt = Array.from(consentMethod.options ?? []).find((o) => o.value !== 'told_at_start' && !o.disabled);
          consentMethod.value = fallbackOpt?.value ?? '';
        }
      } else {
        toldAtStartOption.hidden = false;
        toldAtStartOption.disabled = false;
        const alreadyPresent = Array.from(consentMethod.options ?? []).some((o) => o.value === 'told_at_start');
        if (!alreadyPresent && typeof consentMethod.insertBefore === 'function') {
          consentMethod.insertBefore(toldAtStartOption, consentMethod.firstChild ?? null);
        }
      }
    } else if (strict && consentMethod.value === 'told_at_start') {
      consentMethod.value = '';
    }
    if (justRevealed) {
      // Move keyboard focus to the newly shown written-consent picker so the next step is obvious.
      consentMethod.focus?.();
    }

    if (state.agendaEnabled) {
      agendaWrap.classList.remove('hidden');
      agendaSelect.innerHTML = '';
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = 'Không chọn sự kiện lịch';
      agendaSelect.appendChild(noneOpt);
      state.agendaEvents.forEach((ev, idx) => {
        const opt = document.createElement('option');
        opt.value = String(idx);
        const countdown = formatConsentAgendaCountdown(ev.startsAt, ev.endsAt);
        const startClock = clockOf(ev.startsAt);
        const baseLabel = startClock ? `${startClock} - ${ev.title}` : ev.title;
        opt.textContent = countdown ? `${baseLabel} (${countdown.label})` : baseLabel;
        opt.dataset.title = ev.title;
        if (ev.id) opt.dataset.agendaId = ev.id;
        agendaSelect.appendChild(opt);
      });
      // Apply a Home-selected upcoming event once per id, else keep the person's pick across refreshes by event id.
      const preselectId =
        typeof state.preselectedEventId === 'string' &&
        state.preselectedEventId.length > 0 &&
        state.preselectedEventId !== appliedPreselectId
          ? state.preselectedEventId
          : undefined;
      const targetAgendaId = preselectId ?? prevAgendaId;
      const kept = targetAgendaId ? Array.from(agendaSelect.options).find((o) => o.dataset.agendaId === targetAgendaId) : undefined;
      if (kept) {
        agendaSelect.value = kept.value;
        if (preselectId) {
          appliedPreselectId = preselectId;
          answeredSuggestions.add(preselectId);
          if (
            kept.dataset.title &&
            (titleInput.value.trim() === '' || (lastAutoFilledTitle !== null && titleInput.value === lastAutoFilledTitle))
          ) {
            titleInput.value = kept.dataset.title;
            lastAutoFilledTitle = kept.dataset.title;
          }
        }
      }
    } else {
      agendaWrap.classList.add('hidden');
    }
    renderSuggestion();

    if (linkTargetsWrap && projectWrap && projectSelect && partyWrap && partySelect) {
      const targets = state.linkTargets;
      const projects = targets?.projects ?? [];
      const parties = targets?.parties ?? [];
      const renderTargetSelect = (
        wrap: HTMLElement,
        select: HTMLSelectElement,
        items: readonly LinkTargetOptionView[],
      ) => {
        const prev = state.clearLinkSelection ? '' : select.value;
        if (typeof select.replaceChildren === 'function') {
          select.replaceChildren();
        } else {
          select.textContent = '';
        }
        if (items.length === 0) {
          select.value = '';
          wrap.classList.add('hidden');
          return;
        }
        wrap.classList.remove('hidden');
        const noneOpt = document.createElement('option');
        noneOpt.value = '';
        noneOpt.textContent = 'Không chọn';
        select.appendChild(noneOpt);
        for (const item of items) {
          const opt = document.createElement('option');
          opt.value = item.id;
          opt.textContent = item.name;
          select.appendChild(opt);
        }
        select.value = prev && items.some((i) => i.id === prev) ? prev : '';
      };
      renderTargetSelect(projectWrap, projectSelect, projects);
      renderTargetSelect(partyWrap, partySelect, parties);
      if (projects.length > 0 || parties.length > 0) {
        linkTargetsWrap.classList.remove('hidden');
      } else {
        linkTargetsWrap.classList.add('hidden');
      }
    }

    if (summaryTemplateSelect && !summaryTemplateUserChanged) {
      summaryTemplateSelect.value = normalizeSummaryTemplate(state.summaryTemplate);
    }

    renderNotice();
    if (state.systemFallbackRequired) {
      fallbackBox.classList.remove('hidden');
      fallbackText.textContent = state.error ?? '';
      showError(null);
    } else {
      fallbackBox.classList.add('hidden');
      fallbackText.textContent = '';
      showError(state.error);
    }
    if (macSettingsBtn) {
      if (state.macAudioSettingsAvailable) {
        macSettingsBtn.classList.remove('hidden');
      } else {
        macSettingsBtn.classList.add('hidden');
      }
    }
    syncWindowTitleFill();
    syncOptionsSummary();
    syncStartReadiness();
  };

  windowSelect.addEventListener('change', () => {
    if (windowSelect.value !== lastAudioSource) {
      fallbackConfirm.checked = false;
      lastAudioSource = windowSelect.value;
    }
    setFieldInvalid(fallbackConfirm, false);
    if (errorBox.textContent === SYSTEM_FALLBACK_REQUIRED_ERROR) {
      showError(null);
    }
    syncWindowTitleFill();
    syncStartReadiness();
  });
  const handleTitleInput = () => {
    lastAutoFilledTitle = null;
    setFieldInvalid(titleInput, false);
    if (errorBox.textContent === TITLE_REQUIRED_ERROR) {
      showError(null);
    }
    syncWindowTitleFill();
    syncOptionsSummary();
    syncStartReadiness();
  };
  titleInput.addEventListener('input', handleTitleInput);
  quickTitleBtn?.addEventListener('click', () => {
    if (submitting || current?.busy) return;
    const lang = resolveQuickTitleLanguage({
      meetingLangEnChecked: meetingLangEn?.checked === true,
      meetingLangViChecked: meetingLangVi?.checked === true,
      documentLang: document.documentElement?.lang ?? null,
    });
    titleInput.value = quickMeetingTitle(new Date(), lang);
    handleTitleInput();
    if (typeof Event === 'function' && typeof titleInput.dispatchEvent === 'function') {
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    titleInput.focus?.();
  });
  windowTitleFillBtn?.addEventListener('click', () => {
    if (submitting || current?.busy) return;
    if (!pendingWindowTitle) return;
    titleInput.value = pendingWindowTitle;
    handleTitleInput();
    if (typeof Event === 'function' && typeof titleInput.dispatchEvent === 'function') {
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    titleInput.focus?.();
  });
  summaryTemplateSelect?.addEventListener('change', () => {
    summaryTemplateUserChanged = true;
    syncOptionsSummary();
  });
  meetingLangVi?.addEventListener('change', syncOptionsSummary);
  meetingLangEn?.addEventListener('change', syncOptionsSummary);
  meetingVisAttendees?.addEventListener('change', syncOptionsSummary);
  meetingVisOrg?.addEventListener('change', syncOptionsSummary);
  projectSelect?.addEventListener('change', syncOptionsSummary);
  partySelect?.addEventListener('change', syncOptionsSummary);
  joinUrlInput.addEventListener('input', () => {
    setFieldInvalid(joinUrlInput, false);
    syncStartReadiness();
  });
  consentMethod.addEventListener('change', () => {
    setFieldInvalid(consentMethod, false);
    syncStartReadiness();
  });
  consentAgreed.addEventListener('change', () => {
    setFieldInvalid(consentAgreed, false);
    syncStartReadiness();
  });
  fallbackConfirm.addEventListener('change', () => {
    setFieldInvalid(fallbackConfirm, false);
    if (errorBox.textContent === SYSTEM_FALLBACK_REQUIRED_ERROR) {
      showError(null);
    }
    syncStartReadiness();
  });

  agendaSelect.addEventListener('change', applyAgendaChoice);

  suggestYes.addEventListener('click', () => {
    if (submitting || current?.busy) return;
    const id = current?.suggestedEventId;
    const option = id ? Array.from(agendaSelect.options).find((o) => o.dataset.agendaId === id) : undefined;
    if (id) answeredSuggestions.add(id);
    if (option) {
      agendaSelect.value = option.value;
      applyAgendaChoice();
    } else {
      renderSuggestion();
    }
    // The box that held the focused button is hidden: keyboard focus goes to the drop-down that now holds the choice.
    agendaSelect.focus?.();
  });

  suggestNo.addEventListener('click', () => {
    if (submitting || current?.busy) return;
    if (current?.suggestedEventId) answeredSuggestions.add(current.suggestedEventId);
    renderSuggestion();
    agendaSelect.focus?.();
  });

  langToggle.addEventListener('click', () => {
    noticeLang = noticeLang === 'vi' ? 'en' : 'vi';
    copySeq += 1;
    copyStatus.textContent = '';
    copyStatus.classList.remove('is-error');
    renderNotice();
  });

  copyBtn.addEventListener('click', () => {
    const seq = ++copySeq;
    void callBridgePromise(() => bridge.consentCopyNotice(noticeLang))
      .then(() => {
        if (seq !== copySeq) return;
        copyStatus.classList.remove('is-error');
        copyStatus.textContent =
          consentMethod.value === 'in_call_chat'
            ? 'Đã sao chép thông báo vào bộ nhớ tạm.'
            : 'Đã sao chép thông báo. Sau khi dán vào khung chat, hãy chọn "Đã dán thông báo vào khung chat cuộc họp".';
      })
      .catch(() => {
        if (seq !== copySeq) return;
        copyStatus.classList.add('is-error');
        copyStatus.textContent = 'Không sao chép được thông báo. Hãy thử lại hoặc tự chọn nội dung bên trên.';
      });
  });

  refreshBtn.addEventListener('click', () => {
    if (submitting || current?.busy) return;
    const seq = ++refreshSeq;
    refreshing = true;
    refreshBtn.setAttribute?.('aria-busy', 'true');
    syncStartReadiness();
    if (!current) {
      void callBridgePromise(() => bridge.consentInit())
        .then((initial) => {
          if (seq !== refreshSeq) return;
          refreshing = false;
          refreshBtn.removeAttribute?.('aria-busy');
          if (receivedPushedState || submitting) {
            syncStartReadiness();
            return;
          }
          if (!initial) {
            showError(INIT_FAILED_ERROR);
            syncStartReadiness();
            return;
          }
          renderState(initial);
        })
        .catch(() => {
          if (seq !== refreshSeq) return;
          refreshing = false;
          refreshBtn.removeAttribute?.('aria-busy');
          if (!receivedPushedState) {
            showError(INIT_FAILED_ERROR);
          }
          syncStartReadiness();
        });
      return;
    }
    const windowsPromise = callBridgePromise(() => bridge.consentRefreshWindows());
    const agendaPromise = callBridgePromise(() => bridge.consentRefreshAgenda());
    const linkTargetsPromise = bridge.consentRefreshLinkTargets
      ? callBridgePromise(() => bridge.consentRefreshLinkTargets!())
      : Promise.resolve(undefined);

    void Promise.allSettled([windowsPromise, agendaPromise, linkTargetsPromise]).then(
      ([winsResult, agendaResult, targetsResult]) => {
        if (seq !== refreshSeq) return;
        refreshing = false;
        refreshBtn.removeAttribute?.('aria-busy');
        if (!current || submitting || current.busy) {
          syncStartReadiness();
          return;
        }

        const failedCount =
          (winsResult.status === 'rejected' ? 1 : 0) +
          (agendaResult.status === 'rejected' ? 1 : 0) +
          (targetsResult.status === 'rejected' ? 1 : 0);

        const nextWindows =
          winsResult.status === 'fulfilled' && Array.isArray(winsResult.value) ? winsResult.value : current.windows;
        const nextAgendaEvents =
          agendaResult.status === 'fulfilled' && agendaResult.value && Array.isArray(agendaResult.value.events)
            ? agendaResult.value.events
            : current.agendaEvents;
        const nextSuggestedId: string | null =
          agendaResult.status === 'fulfilled' && agendaResult.value
            ? agendaResult.value.suggestedId
            : (current.suggestedEventId ?? null);
        const nextLinkTargets =
          targetsResult.status === 'fulfilled' && targetsResult.value !== undefined
            ? targetsResult.value
            : current.linkTargets;

        const fallbackActive = Boolean(current.systemFallbackRequired);
        const nextError =
          failedCount > 0
            ? fallbackActive
              ? current.error
              : REFRESH_PARTIAL_ERROR
            : current.error === REFRESH_PARTIAL_ERROR
              ? null
              : current.error;

        renderState({
          ...current,
          windows: nextWindows,
          agendaEvents: nextAgendaEvents,
          suggestedEventId: nextSuggestedId,
          preselectedEventId: null,
          clearEventSelection: false,
          ...(nextLinkTargets !== undefined ? { linkTargets: nextLinkTargets } : {}),
          clearLinkSelection: false,
          error: nextError,
        });
        if (failedCount > 0 && fallbackActive) {
          showError(REFRESH_PARTIAL_ERROR);
        }
      },
    );
  });

  const resetPickers = () => {
    refreshSeq += 1;
    refreshing = false;
    copySeq += 1;
    macSettingsSeq += 1;
    refreshBtn.removeAttribute?.('aria-busy');
    titleInput.value = '';
    joinUrlInput.value = '';
    lastAudioSource = '';
    lastAutoFilledTitle = null;
    appliedPreselectId = null;
    answeredSuggestions.clear();
    agendaSelect.value = '';
    if (projectSelect) projectSelect.value = '';
    if (partySelect) partySelect.value = '';
    summaryTemplateUserChanged = false;
    // Each meeting needs its own confirmation under a strict policy: never carry the tick to the next start (#9907).
    consentAgreed.checked = false;
    fallbackConfirm.checked = false;
    if (meetingLangVi) meetingLangVi.checked = true;
    if (meetingLangEn) meetingLangEn.checked = false;
    if (meetingVisAttendees) meetingVisAttendees.checked = true;
    if (meetingVisOrg) meetingVisOrg.checked = false;
    copyStatus.textContent = '';
    copyStatus.classList.remove('is-error');
    clearValidationState();
    showError(null);
    renderSuggestion();
    clearWindowTitleFill();
    syncOptionsSummary();
    syncStartReadiness();
  };

  const cancelConsent = () => {
    if (submitting || current?.busy) return;
    resetPickers();
    void callBridgePromise(() => bridge.consentCancel()).catch(() => undefined);
  };

  cancelBtn.addEventListener('click', cancelConsent);
  macSettingsBtn?.addEventListener('click', () => {
    const openSettings = bridge.openMacAudioSettings;
    if (openingMacSettings || typeof openSettings !== 'function') return;
    openingMacSettings = true;
    const seq = ++macSettingsSeq;
    macSettingsBtn.disabled = true;
    macSettingsBtn.setAttribute?.('aria-busy', 'true');
    void callBridgePromise(() => openSettings.call(bridge))
      .then(() => {
        if (seq !== macSettingsSeq) return;
        if (errorBox.textContent === MAC_SETTINGS_OPEN_ERROR) {
          showError(null);
        }
      })
      .catch(() => {
        if (seq !== macSettingsSeq) return;
        showError(MAC_SETTINGS_OPEN_ERROR);
      })
      .finally(() => {
        openingMacSettings = false;
        macSettingsBtn.disabled = false;
        macSettingsBtn.removeAttribute?.('aria-busy');
      });
  });
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (isImeComposing(e) || submitting || current?.busy) return;
    e.preventDefault?.();
    cancelConsent();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitting || current?.busy) return;
    clearValidationState();
    showError(null);

    if (titleInput.value.trim().length === 0) {
      setFieldInvalid(titleInput, true);
      showError(TITLE_REQUIRED_ERROR);
      titleInput.focus?.();
      return;
    }

    const rawJoinUrl = joinUrlInput.value.trim();
    if (rawJoinUrl.length > 0 && !isValidHttpsJoinUrl(rawJoinUrl)) {
      setFieldInvalid(joinUrlInput, true);
      showError('Liên kết cuộc họp phải bắt đầu bằng https:// (ví dụ: https://meet.google.com/... hoặc https://zoom.us/j/...).');
      joinUrlInput.focus?.();
      return;
    }

    // Standard org (default): 1-click start with `told_at_start`, the hidden controls are ignored (#9907).
    // Strict org: a written method and an explicit tick are required; the server stays the fail-closed authority.
    const strict = Boolean(current?.strictConsentPolicy);
    if (strict && !(WRITTEN_CONSENT_METHODS as readonly string[]).includes(consentMethod.value)) {
      setFieldInvalid(consentMethod, true);
      showError('Vui lòng chọn cách bạn đã báo cho người tham gia.');
      consentMethod.focus?.();
      return;
    }

    if (strict && !consentAgreed.checked) {
      setFieldInvalid(consentAgreed, true);
      showError('Bạn cần xác nhận đã thông báo và người tham gia đồng ý ghi âm.');
      consentAgreed.focus?.();
      return;
    }

    const chosen = windowSelect.value;
    const isMicOnly = chosen === 'mic-only';
    if (current?.systemFallbackRequired && !isMicOnly && !fallbackConfirm.checked) {
      setFieldInvalid(fallbackConfirm, true);
      showError(SYSTEM_FALLBACK_REQUIRED_ERROR);
      fallbackConfirm.focus?.();
      return;
    }

    const submittedConsentMethod = strict ? consentMethod.value : STANDARD_CONSENT_METHOD;
    const submittedConsentAgreed = strict ? consentAgreed.checked : true;
    const targetPid = !isMicOnly && chosen.startsWith('pid:') ? Number(chosen.slice(4)) : undefined;
    // Only an event the person picked (or confirmed with "Đúng") in the drop-down is sent; the suggestion alone never is.
    const agendaId = chosenAgendaId();
    const summaryTemplate = summaryTemplateSelect ? normalizeSummaryTemplate(summaryTemplateSelect.value) : DEFAULT_SUMMARY_TEMPLATE;
    const projectId = projectSelect && projectSelect.value !== '' ? projectSelect.value : undefined;
    const partyId = partySelect && partySelect.value !== '' ? partySelect.value : undefined;

    submitting = true;
    refreshSeq += 1;
    refreshing = false;
    refreshBtn.removeAttribute?.('aria-busy');
    syncStartReadiness();
    try {
      const res = await bridge.consentStart({
        title: titleInput.value,
        language: selectedMeetingLanguage(),
        visibility: selectedMeetingVisibility(),
        consentMethod: submittedConsentMethod,
        consentAgreed: submittedConsentAgreed,
        noticeLanguage: noticeLang,
        liveNotes: liveNotes.checked,
        summaryTemplate,
        source: isMicOnly ? 'microphone' : 'system-audio-and-microphone',
        ...(targetPid !== undefined && Number.isInteger(targetPid) ? { targetPid } : {}),
        ...(agendaId ? { agendaId } : {}),
        ...(rawJoinUrl ? { joinUrl: rawJoinUrl } : {}),
        ...(projectId ? { projectId } : {}),
        ...(partyId ? { partyId } : {}),
        ...(fallbackConfirm.checked ? { allowSystemFallback: true } : {}),
      });
      if (res?.ok) {
        resetPickers();
      } else if (res && !res.ok && !res.systemFallbackRequired) {
        showError(res.error ?? 'Không thể bắt đầu ghi cuộc họp.');
      }
    } catch {
      showError('Không thể bắt đầu ghi cuộc họp, hãy thử lại.');
    } finally {
      submitting = false;
      syncStartReadiness();
    }
  });

  bridge.onConsentState((state) => {
    receivedPushedState = true;
    refreshSeq += 1;
    refreshing = false;
    refreshBtn.removeAttribute?.('aria-busy');
    renderState(state);
  });
  void callBridgePromise(() => bridge.consentInit())
    .then((initial) => {
      if (receivedPushedState) return;
      if (!initial) {
        showError(INIT_FAILED_ERROR);
        return;
      }
      renderState(initial);
      heading?.focus?.();
    })
    .catch(() => {
      if (!receivedPushedState) {
        showError(INIT_FAILED_ERROR);
      }
    });
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  bootConsentUi();
}
