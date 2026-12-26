// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic state engine, DOM focus/scroll helpers, and self-contained VI/EN copy dictionary
// for the Web Post-Meeting 1-Click Follow-Up & Handoff Cockpit on Meeting Detail (#12685, 4G-1).
// 100% AI-off compatible (zero LLM calls), zero extra RPCs, explicit writable-role RBAC allowlist
// (fail-closed for viewers/unknown roles), and reduced-motion-aware anchor focus helpers.
import type {
  MeetingLink,
  MeetingResults,
  QuoteSummary,
  SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import type { MeetingDetailTab } from './meeting-detail-tab.ts';
import type { PostMeetingHubAnchor, PostMeetingHubInput, PostMeetingQuickShareTab } from './meeting-post-hub.ts';
import {
  analyzeLinkedEntities,
  hasPublishedMeetingMinutes,
  isWritableOrgRole,
  pickLatestQuoteSummary,
  pickMeetingMinutesEnvelope,
  resolveSmartLinkLocale,
  type SmartLinkBridgeLocale,
} from './meeting-smart-link-bridge.ts';

export type MeetingPostCockpitLocale = SmartLinkBridgeLocale;

export const MEETING_POST_COCKPIT_STEP_IDS = [
  'link_record',
  'review_actions',
  'update_deal',
  'send_esign',
  'send_followup',
] as const;

export type MeetingPostCockpitStepId = (typeof MEETING_POST_COCKPIT_STEP_IDS)[number];

export type MeetingPostCockpitStepStatus = 'done' | 'needs_review' | 'ready';

export type MeetingPostCockpitAction =
  | { kind: 'focus_link_record'; preferSuggest: boolean }
  | { kind: 'jump_anchor'; anchorId: PostMeetingHubAnchor }
  | { kind: 'select_tab'; tab: MeetingDetailTab }
  | { kind: 'open_quick_share'; tab: PostMeetingQuickShareTab };

export interface MeetingPostCockpitModules {
  crm: boolean;
  projects: boolean;
  sign: boolean;
}

export type MeetingPostCockpitHubSlice = Pick<
  PostMeetingHubInput,
  | 'cleanActionCount'
  | 'dealUpdateAvailable'
  | 'dealUpdated'
  | 'canEmailFollowup'
  | 'followupSent'
  | 'canZaloSend'
  | 'zaloSent'
  | 'minutesLinkEnabled'
  | 'minutesLinkCount'
>;

export interface MeetingPostCockpitInput {
  isRecorder: boolean;
  orgRole: string | null | undefined;
  modules: MeetingPostCockpitModules;
  links: readonly MeetingLink[];
  /** True once `meetings.links.list` has loaded cleanly (defaults to true for pure unit callers). */
  linksLoaded?: boolean | undefined;
  results: MeetingResults | null | undefined;
  latestQuote: QuoteSummary | null | undefined;
  minutesEnvelope: SignEnvelopeBySourceItem | null | undefined;
  /** True once `sign.envelope.by_source` has loaded cleanly or retains a cached envelope (defaults to true for pure unit callers). */
  envelopeLoaded?: boolean | undefined;
  minutesEsignOn: boolean;
  canCreateMinutesEnvelope: boolean;
  canQuickShare: boolean;
  postHubInput: MeetingPostCockpitHubSlice | null | undefined;
}

export interface MeetingPostCockpitStep {
  id: MeetingPostCockpitStepId;
  status: MeetingPostCockpitStepStatus;
  readOnly: boolean;
  primaryAction: MeetingPostCockpitAction;
  secondaryAction?: MeetingPostCockpitAction | undefined;
  extraQuickShareTabs?: readonly PostMeetingQuickShareTab[] | undefined;
  // Deterministic metadata used to render accurate VI/EN detail lines without extra lookups.
  linkedCount?: number | undefined;
  openActionCount?: number | undefined;
  cleanActionCount?: number | undefined;
  totalActionCount?: number | undefined;
  dealUpdated?: boolean | undefined;
  dealUpdateAvailable?: boolean | undefined;
  quoteStatus?: QuoteSummary['status'] | undefined;
  quoteExpired?: boolean | undefined;
  envelopeStatus?: SignEnvelopeBySourceItem['status'] | undefined;
  envelopeStale?: boolean | undefined;
  envelopeSignedCount?: number | undefined;
  envelopeSignerCount?: number | undefined;
  followupSent?: boolean | undefined;
  zaloSent?: boolean | undefined;
  minutesLinkCount?: number | undefined;
  publishedTainted?: boolean | undefined;
}

export interface MeetingPostCockpitProgress {
  completed: number;
  total: number;
  needsReview: number;
  ready: number;
  percent: number;
}

export interface MeetingPostCockpitModel {
  steps: readonly MeetingPostCockpitStep[];
  progress: MeetingPostCockpitProgress;
  /** True only when minutes are published, no required step data is pending/errored, and every applicable step is done. */
  allDone: boolean;
  /** True when only unpublished draft content exists so remaining steps cannot complete yet. */
  awaitingPublish: boolean;
  /** True when required module queries (`links.list` or `sign.envelope.by_source`) are pending or errored with no cached data. */
  pendingData: boolean;
  isEmpty: boolean;
}

export interface MeetingPostCockpitCopy {
  cardTitle: string;
  progressCounter: (completed: number, total: number) => string;
  progressSummaryAllDone: string;
  progressSummaryAwaitingPublish: string;
  progressSummaryPendingData: string;
  progressSummaryPending: (remaining: number) => string;
  toggleCollapse: string;
  toggleExpand: string;
  statusDone: string;
  statusNeedsReview: string;
  statusReady: string;
  stepTitle: (step: MeetingPostCockpitStep) => string;
  stepDetail: (step: MeetingPostCockpitStep) => string;
  primaryActionLabel: (step: MeetingPostCockpitStep) => string;
  secondaryActionLabel: (step: MeetingPostCockpitStep) => string;
  quickShareTabLabel: (tab: PostMeetingQuickShareTab) => string;
  jumpAnnouncement: (target: 'suggest' | 'links' | PostMeetingHubAnchor | MeetingDetailTab | PostMeetingQuickShareTab) => string;
}

const ESIGN_DONE_STATUSES: ReadonlySet<SignEnvelopeBySourceItem['status']> = new Set([
  'sent',
  'in_progress',
  'completed',
]);

const ESIGN_NEEDS_REVIEW_STATUSES: ReadonlySet<SignEnvelopeBySourceItem['status']> = new Set([
  'declined',
  'expired',
]);

function normalizeCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/** Explicit writable role allowlist (`owner | admin | member`); fail-closed for `viewer` or unknown roles. */
export function isCockpitWritableRole(orgRole: string | null | undefined): boolean {
  return isWritableOrgRole(orgRole);
}

/** Resolves UI locale to 'vi' or 'en' for self-contained cockpit copy. */
export function resolveCockpitLocale(locale: string | null | undefined): MeetingPostCockpitLocale {
  return resolveSmartLinkLocale(locale);
}

/** Re-exported deterministic quote/envelope selectors for zero-duplication cache reads. */
export { pickLatestQuoteSummary, pickMeetingMinutesEnvelope };

const EMPTY_COCKPIT_MODEL: MeetingPostCockpitModel = {
  steps: [],
  progress: {
    completed: 0,
    total: 0,
    needsReview: 0,
    ready: 0,
    percent: 0,
  },
  allDone: false,
  awaitingPublish: false,
  pendingData: false,
  isEmpty: true,
};

/**
 * Deterministically evaluates up to 5 module- and RBAC-gated post-meeting checklist steps
 * from already-loaded meeting data. Never triggers LLM or network calls.
 */
export function buildMeetingPostCockpitModel(input: MeetingPostCockpitInput): MeetingPostCockpitModel {
  // Fail closed when results are not yet loaded or errored: never show a premature "all done" state.
  if (!input.results) {
    return EMPTY_COCKPIT_MODEL;
  }

  const canWrite = isCockpitWritableRole(input.orgRole);
  const safeLinks = Array.isArray(input.links) ? input.links : [];
  const linked = analyzeLinkedEntities(safeLinks);
  const linkedDealId = linked.deal?.targetId ?? '';
  const linkedProjectId = linked.project?.targetId ?? '';
  const linkedCoreCount = linked.parties.length + (linked.deal ? 1 : 0) + (linked.project ? 1 : 0);
  const hasCoreLink = linkedCoreCount > 0;

  const publishedMinutes = hasPublishedMeetingMinutes(input.results);
  const hasRecorderDraft = input.isRecorder && input.results.draft !== null && input.results.draft !== undefined;
  const rawItems = Array.isArray(input.results.items) ? input.results.items : [];
  const visibleItems = rawItems.filter((item) => input.isRecorder || item.stage === 'published');

  // When a meeting has no published minutes, no recorder draft, and no visible action items yet,
  // there is no post-meeting work to check off.
  if (!publishedMinutes && !hasRecorderDraft && visibleItems.length === 0) {
    return EMPTY_COCKPIT_MODEL;
  }

  const publishedTainted = input.results.published?.tainted === true;
  const hub = input.postHubInput ?? null;

  const steps: MeetingPostCockpitStep[] = [];

  // Step 1: Link Ludy record (Contact / Deal / Project)
  // Gated by recorder + explicit writable role + (CRM or Projects installed) + links loaded cleanly.
  const linksLoaded = input.linksLoaded !== false;
  if (linksLoaded && input.isRecorder && canWrite && (input.modules.crm || input.modules.projects)) {
    steps.push({
      id: 'link_record',
      status: hasCoreLink ? 'done' : 'needs_review',
      readOnly: false,
      primaryAction: { kind: 'focus_link_record', preferSuggest: !hasCoreLink },
      linkedCount: linkedCoreCount,
    });
  }

  // Step 2: Review & assign open action items / push to Projects
  // Gated by visible action items (published for readers, draft+published for recorder).
  if (visibleItems.length > 0) {
    let openActionCount = 0;
    let derivedCleanCount = 0;
    for (const item of visibleItems) {
      if (item.status === 'suggested') {
        openActionCount += 1;
        if (item.clean) derivedCleanCount += 1;
      }
    }
    const cleanActionCount =
      input.isRecorder && canWrite
        ? Math.min(openActionCount, normalizeCount(hub?.cleanActionCount ?? derivedCleanCount))
        : 0;
    const canJumpToProjects = canWrite && input.modules.projects && linkedProjectId !== '';

    steps.push({
      id: 'review_actions',
      status: openActionCount === 0 ? 'done' : 'needs_review',
      readOnly: !canWrite,
      primaryAction: { kind: 'jump_anchor', anchorId: 'handoff-note' },
      ...(canJumpToProjects ? { secondaryAction: { kind: 'select_tab', tab: 'followup' } } : {}),
      openActionCount,
      cleanActionCount,
      totalActionCount: visibleItems.length,
    });
  }

  // Step 3: Update CRM Deal / Quote
  // Gated by CRM installed + writable role + (linkedDealId or dealUpdateAvailable).
  const dealUpdateAvailable = Boolean(hub?.dealUpdateAvailable);
  const dealUpdated = Boolean(hub?.dealUpdated);
  if (input.modules.crm && canWrite && (linkedDealId !== '' || dealUpdateAvailable)) {
    const activeQuote =
      input.latestQuote && input.latestQuote.status !== 'superseded' ? input.latestQuote : null;
    const quoteAccepted = activeQuote?.status === 'accepted';
    const quoteNeedsReview = Boolean(
      activeQuote &&
        (activeQuote.expired === true ||
          activeQuote.status === 'sent' ||
          activeQuote.status === 'declined'),
    );

    let status: MeetingPostCockpitStepStatus = 'ready';
    if (dealUpdated || (quoteAccepted && !dealUpdateAvailable)) {
      status = 'done';
    } else if (dealUpdateAvailable || quoteNeedsReview) {
      status = 'needs_review';
    }

    const primaryAction: MeetingPostCockpitAction =
      input.isRecorder && dealUpdateAvailable
        ? { kind: 'jump_anchor', anchorId: 'handoff-deal' }
        : { kind: 'select_tab', tab: 'followup' };

    steps.push({
      id: 'update_deal',
      status,
      readOnly: false,
      primaryAction,
      dealUpdated,
      dealUpdateAvailable,
      ...(activeQuote ? { quoteStatus: activeQuote.status, quoteExpired: activeQuote.expired } : {}),
    });
  }

  // Step 4: Send Minutes for eSign
  // Gated by Sign installed + minutesEsignOn + published minutes + envelope query loaded + (canCreateMinutesEnvelope or existing envelope for non-viewer).
  const envelopeLoaded = input.envelopeLoaded !== false;
  const envelope = input.minutesEnvelope ?? null;
  const canSeeEsignStep = canWrite && (input.canCreateMinutesEnvelope || envelope !== null);
  if (envelopeLoaded && input.modules.sign && input.minutesEsignOn && publishedMinutes && canSeeEsignStep) {
    let status: MeetingPostCockpitStepStatus = 'ready';
    if (envelope) {
      if (envelope.stale === true || ESIGN_NEEDS_REVIEW_STATUSES.has(envelope.status)) {
        status = 'needs_review';
      } else if (ESIGN_DONE_STATUSES.has(envelope.status)) {
        status = 'done';
      }
    }

    steps.push({
      id: 'send_esign',
      status,
      readOnly: !input.canCreateMinutesEnvelope,
      primaryAction: { kind: 'jump_anchor', anchorId: 'handoff-esign' },
      ...(envelope
        ? {
            envelopeStatus: envelope.status,
            envelopeStale: envelope.stale === true,
            envelopeSignedCount: normalizeCount(envelope.signedCount),
            envelopeSignerCount: normalizeCount(envelope.signerCount),
          }
        : {}),
    });
  }

  // Step 5: Send Customer Follow-Up (Email / Zalo / Share link)
  // Gated by recorder + writable role + (canQuickShare or email/zalo/minutes-link enabled).
  const canEmailFollowup = Boolean(hub?.canEmailFollowup);
  const followupSent = Boolean(hub?.followupSent);
  const canZaloSend = Boolean(hub?.canZaloSend);
  const zaloSent = Boolean(hub?.zaloSent);
  const minutesLinkEnabled = Boolean(hub?.minutesLinkEnabled);
  const minutesLinkCount = normalizeCount(hub?.minutesLinkCount);
  const hasFollowupSurface =
    input.canQuickShare ||
    canEmailFollowup ||
    canZaloSend ||
    minutesLinkEnabled ||
    followupSent ||
    zaloSent ||
    minutesLinkCount > 0;

  if (input.isRecorder && canWrite && hasFollowupSurface) {
    let status: MeetingPostCockpitStepStatus = 'ready';
    if (followupSent || zaloSent || minutesLinkCount > 0) {
      status = 'done';
    } else if (publishedTainted) {
      status = 'needs_review';
    }

    let primaryAction: MeetingPostCockpitAction;
    let extraQuickShareTabs: PostMeetingQuickShareTab[] | undefined;

    if (input.canQuickShare) {
      const preferredTab: PostMeetingQuickShareTab = canEmailFollowup
        ? 'email'
        : canZaloSend
          ? 'zalo'
          : minutesLinkEnabled
            ? 'link'
            : 'email';
      primaryAction = { kind: 'open_quick_share', tab: preferredTab };

      const extras: PostMeetingQuickShareTab[] = [];
      if (canEmailFollowup && preferredTab !== 'email') extras.push('email');
      if (canZaloSend && preferredTab !== 'zalo') extras.push('zalo');
      if (minutesLinkEnabled && preferredTab !== 'link') extras.push('link');
      if (extras.length > 0) {
        extraQuickShareTabs = extras;
      }
    } else {
      primaryAction = { kind: 'jump_anchor', anchorId: 'handoff-followup' };
    }

    steps.push({
      id: 'send_followup',
      status,
      readOnly: false,
      primaryAction,
      ...(extraQuickShareTabs ? { extraQuickShareTabs } : {}),
      followupSent,
      zaloSent,
      minutesLinkCount,
      publishedTainted,
    });
  }

  let completed = 0;
  let needsReview = 0;
  let ready = 0;
  for (const step of steps) {
    if (step.status === 'done') completed += 1;
    else if (step.status === 'needs_review') needsReview += 1;
    else ready += 1;
  }

  const total = steps.length;
  const percent = total === 0 ? 0 : Math.round((completed / total) * 100);
  const awaitingPublish = !publishedMinutes && total > 0;
  const pendingLinksData = canWrite && (input.modules.crm || input.modules.projects) && !linksLoaded;
  const pendingEsignData =
    canWrite && input.modules.sign && input.minutesEsignOn && publishedMinutes && !envelopeLoaded;
  const pendingData = pendingLinksData || pendingEsignData;

  return {
    steps,
    progress: {
      completed,
      total,
      needsReview,
      ready,
      percent,
    },
    allDone: publishedMinutes && !pendingData && total > 0 && completed === total,
    awaitingPublish,
    pendingData,
    isEmpty: total === 0,
  };
}

// Reduced-motion-aware DOM focus & temporary highlight helpers for Step 1 (Smart Suggest / Links section).
const COCKPIT_HIGHLIGHT_MS = 1800;
const cockpitHighlightTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();

type CockpitElementLike = {
  disabled?: boolean | undefined;
  hidden?: boolean | undefined;
  inert?: boolean | undefined;
  type?: string | undefined;
  tabIndex?: number | undefined;
  parentElement?: CockpitElementLike | null | undefined;
  parentNode?: CockpitElementLike | null | undefined;
  getAttribute?: ((name: string) => string | null) | undefined;
  setAttribute?: ((name: string, value: string) => void) | undefined;
  removeAttribute?: ((name: string) => void) | undefined;
  focus?: ((options?: { preventScroll?: boolean }) => void) | undefined;
  scrollIntoView?: ((options?: { behavior?: 'auto' | 'smooth'; block?: 'center' | 'start' | 'end' | 'nearest' }) => void) | undefined;
  querySelectorAll?: ((selector: string) => Iterable<CockpitElementLike> | ArrayLike<CockpitElementLike>) | undefined;
  querySelector?: ((selector: string) => CockpitElementLike | null) | undefined;
};

function isHiddenOrInert(el: CockpitElementLike | null | undefined): boolean {
  let curr: CockpitElementLike | null | undefined = el;
  while (curr) {
    if (curr.hidden === true || curr.inert === true) return true;
    const hiddenAttr = curr.getAttribute?.('hidden');
    if (hiddenAttr !== null && hiddenAttr !== undefined) return true;
    if (curr.getAttribute?.('aria-hidden') === 'true') return true;
    const inertAttr = curr.getAttribute?.('inert');
    if (inertAttr !== null && inertAttr !== undefined && inertAttr !== 'false') return true;
    curr = curr.parentElement ?? curr.parentNode ?? null;
  }
  return false;
}

function isCockpitElementFocusable(el: CockpitElementLike): boolean {
  if (el.disabled === true || isHiddenOrInert(el)) return false;
  if (el.type === 'hidden' || el.getAttribute?.('type') === 'hidden') return false;
  const disabledAttr = el.getAttribute?.('disabled');
  if (disabledAttr !== null && disabledAttr !== undefined) return false;
  if (el.getAttribute?.('aria-disabled') === 'true') return false;
  const rawTabIndex = el.getAttribute?.('tabindex');
  if (rawTabIndex !== null && rawTabIndex !== undefined && Number(rawTabIndex) < 0) return false;
  return true;
}

function findFirstCockpitFocusable(container: CockpitElementLike): CockpitElementLike | null {
  const candidates = container.querySelectorAll?.('button, a[href], input, select, textarea, [tabindex]');
  if (!candidates) return null;
  for (const node of Array.from(candidates)) {
    if (isCockpitElementFocusable(node)) return node;
  }
  return null;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function scrollAndFocusContainer(
  container: CockpitElementLike,
  preferredChildSelector?: string,
): 'preferred' | 'fallback' | null {
  if (isHiddenOrInert(container)) return null;

  container.scrollIntoView?.({
    behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    block: 'center',
  });

  const existingTimer = cockpitHighlightTimers.get(container);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
  }
  container.setAttribute?.('data-hub-highlight', 'true');
  const nextTimer = setTimeout(() => {
    container.removeAttribute?.('data-hub-highlight');
    cockpitHighlightTimers.delete(container);
  }, COCKPIT_HIGHLIGHT_MS);
  cockpitHighlightTimers.set(container, nextTimer);

  const preferredScope = preferredChildSelector ? container.querySelector?.(preferredChildSelector) : null;
  const preferredFocusable =
    preferredScope && !isHiddenOrInert(preferredScope) ? findFirstCockpitFocusable(preferredScope) : null;
  if (preferredFocusable) {
    preferredFocusable.focus?.({ preventScroll: true });
    return 'preferred';
  }

  const focusable = findFirstCockpitFocusable(container);
  if (focusable) {
    focusable.focus?.({ preventScroll: true });
    return 'fallback';
  }

  const heading = container.querySelector?.('h1, h2, h3, h4, [role="heading"]') ?? container;
  if (heading.getAttribute?.('tabindex') === null || heading.getAttribute?.('tabindex') === undefined) {
    heading.tabIndex = -1;
    heading.setAttribute?.('tabindex', '-1');
  }
  heading.focus?.({ preventScroll: true });
  return 'fallback';
}

/**
 * Checks whether the Smart Entity Auto-Suggest strip is currently visible in the DOM.
 * Prefers focusing the first "Link now" action inside `[data-testid="meeting-smart-suggest-list"]`
 * rather than the Dismiss button. Returns true if handled.
 */
export function focusMeetingSmartSuggestStrip(): boolean {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return false;
  const strip = document.querySelector('[data-testid="meeting-smart-suggest-strip"]') as unknown as CockpitElementLike | null;
  if (!strip) return false;
  return scrollAndFocusContainer(strip, '[data-testid="meeting-smart-suggest-list"]') !== null;
}

/**
 * Scrolls to `#meeting-links-section` and moves focus to its interactive controls (preferring the
 * expanded disclosure panel once open). Returns `'panel'` when a control inside the open disclosure
 * panel took focus, `'section'` when only the outer section/toggle could be focused, or `null` if absent.
 */
export function focusMeetingLinksSection(): 'panel' | 'section' | null {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return null;
  const section = document.getElementById('meeting-links-section') as unknown as CockpitElementLike | null;
  if (!section) return null;
  const outcome = scrollAndFocusContainer(section, '[data-testid="meeting-links-disclosure-panel"]');
  if (outcome === 'preferred') return 'panel';
  if (outcome === 'fallback') return 'section';
  return null;
}

export const MEETING_POST_COCKPIT_COPY: Record<MeetingPostCockpitLocale, MeetingPostCockpitCopy> = {
  vi: {
    cardTitle: 'Bước tiếp theo sau họp',
    progressCounter: (completed, total) => `${completed}/${total} hoàn tất`,
    progressSummaryAllDone: 'Đã hoàn tất mọi bước sau họp áp dụng.',
    progressSummaryAwaitingPublish: 'Biên bản chưa công bố, hãy duyệt và công bố để mở các bước gửi đi.',
    progressSummaryPendingData: 'Đang kiểm tra trạng thái liên kết và ký điện tử.',
    progressSummaryPending: (remaining) =>
      remaining === 1 ? 'Còn 1 bước cần xử lý.' : `Còn ${remaining} bước cần xử lý.`,
    toggleCollapse: 'Thu gọn',
    toggleExpand: 'Mở rộng',
    statusDone: 'Đã xong',
    statusNeedsReview: 'Cần xem',
    statusReady: 'Sẵn sàng',
    stepTitle: (step) => {
      if (step.id === 'link_record') return 'Gắn hồ sơ Ludy (Khách hàng / Cơ hội / Dự án)';
      if (step.id === 'review_actions') {
        return step.readOnly
          ? 'Xem đầu việc đã chia sẻ'
          : 'Duyệt & giao đầu việc mở';
      }
      if (step.id === 'update_deal') return 'Cập nhật Cơ hội / Báo giá CRM';
      if (step.id === 'send_esign') return 'Gửi biên bản họp để ký điện tử';
      return 'Gửi tổng kết cho khách hàng';
    },
    stepDetail: (step) => {
      if (step.id === 'link_record') {
        const count = step.linkedCount ?? 0;
        if (step.status === 'done') {
          return count > 1
            ? `Đã gắn ${count} hồ sơ Ludy với cuộc họp này.`
            : 'Đã gắn 1 hồ sơ Ludy với cuộc họp này.';
        }
        return 'Chưa gắn Khách hàng, Cơ hội hoặc Dự án để nối ngữ cảnh sau họp.';
      }
      if (step.id === 'review_actions') {
        const open = step.openActionCount ?? 0;
        const clean = step.cleanActionCount ?? 0;
        if (step.status === 'done') {
          return 'Không còn đầu việc mở cần xử lý.';
        }
        if (clean > 0 && !step.readOnly) {
          return `${open} đầu việc đang mở (${clean} mục đủ thông tin để duyệt nhanh).`;
        }
        return `${open} đầu việc đang mở cần xem lại.`;
      }
      if (step.id === 'update_deal') {
        if (step.dealUpdated) return 'Đã xác nhận cập nhật Cơ hội CRM từ cuộc họp này.';
        if (step.dealUpdateAvailable) return 'Có đề xuất cập nhật bước tiếp theo cho Cơ hội CRM.';
        if (step.quoteStatus === 'accepted') return 'Báo giá mới nhất đã được khách hàng chấp thuận.';
        if (step.quoteExpired) return 'Báo giá mới nhất đã hết hạn, cần xem lại.';
        if (step.quoteStatus === 'declined') return 'Báo giá mới nhất đã bị từ chối, cần xem lại.';
        if (step.quoteStatus === 'sent') return 'Báo giá đã gửi, cần theo dõi phản hồi của khách.';
        return 'Cơ hội CRM đã gắn sẵn sàng cập nhật hoặc theo dõi báo giá.';
      }
      if (step.id === 'send_esign') {
        if (step.envelopeStale) return 'Biên bản đã chỉnh sửa sau khi tạo bộ ký, cần gửi lại bản mới.';
        if (step.envelopeStatus === 'declined') return 'Bộ ký biên bản bị từ chối, cần kiểm tra và gửi lại.';
        if (step.envelopeStatus === 'expired') return 'Bộ ký biên bản đã hết hạn, cần tạo bản mới.';
        if (step.envelopeStatus === 'completed') return 'Biên bản họp đã được ký hoàn tất.';
        if (step.envelopeStatus === 'sent' || step.envelopeStatus === 'in_progress') {
          const signed = step.envelopeSignedCount ?? 0;
          const total = step.envelopeSignerCount ?? 0;
          return total > 0
            ? `Đã gửi ký điện tử (${signed}/${total} chữ ký).`
            : 'Đã gửi biên bản họp đi ký điện tử.';
        }
        if (step.envelopeStatus === 'draft') {
          return 'Đã có bộ ký bản nháp, hãy mở để xem hoặc tiếp tục hoàn tất.';
        }
        return 'Biên bản đã chia sẻ, sẵn sàng gửi ký điện tử.';
      }
      if (step.status === 'done') {
        const channels: string[] = [];
        if (step.followupSent) channels.push('Email');
        if (step.zaloSent) channels.push('Zalo');
        if ((step.minutesLinkCount ?? 0) > 0) channels.push('Liên kết chia sẻ');
        return channels.length > 0
          ? `Đã gửi/chia sẻ qua ${channels.join(', ')}.`
          : 'Đã gửi tổng kết cho khách hàng.';
      }
      if (step.publishedTainted) {
        return 'Biên bản công bố còn nội dung do AI tạo chưa rà soát, hãy xem kỹ trước khi gửi.';
      }
      return 'Chọn Email, Zalo hoặc liên kết chia sẻ để gửi tổng kết sau khi bạn duyệt.';
    },
    primaryActionLabel: (step) => {
      if (step.id === 'link_record') return step.status === 'done' ? 'Xem hồ sơ' : 'Gắn hồ sơ';
      if (step.id === 'review_actions') return step.readOnly ? 'Xem đầu việc' : 'Mở đầu việc';
      if (step.id === 'update_deal') {
        return step.primaryAction.kind === 'jump_anchor' ? 'Cập nhật Cơ hội' : 'Mở Theo dõi';
      }
      if (step.id === 'send_esign') {
        if (step.status === 'done' || step.readOnly) return 'Xem trạng thái ký';
        if (step.envelopeStatus === 'draft' && !step.envelopeStale) return 'Xem / tiếp tục bản nháp';
        return 'Gửi ký biên bản';
      }
      if (step.primaryAction.kind === 'open_quick_share') {
        if (step.primaryAction.tab === 'zalo') return 'Gửi qua Zalo';
        if (step.primaryAction.tab === 'link') return 'Chia sẻ liên kết';
        return step.followupSent ? 'Gửi lại Email' : 'Gửi Email';
      }
      return 'Mở mục gửi';
    },
    secondaryActionLabel: (step) => {
      if (step.id === 'review_actions') return 'Đẩy sang Dự án';
      return 'Mở Theo dõi';
    },
    quickShareTabLabel: (tab) => {
      if (tab === 'zalo') return 'Zalo';
      if (tab === 'link') return 'Liên kết';
      return 'Email';
    },
    jumpAnnouncement: (target) => {
      if (target === 'suggest') return 'Đã chuyển tới vùng gợi ý gắn hồ sơ Ludy.';
      if (target === 'links') return 'Đã mở và chuyển tới mục hồ sơ liên kết của cuộc họp.';
      if (target === 'handoff-note') return 'Đã chuyển tới danh sách đầu việc sau họp.';
      if (target === 'handoff-deal') return 'Đã chuyển tới mục cập nhật Cơ hội CRM.';
      if (target === 'handoff-esign') return 'Đã chuyển tới mục ký điện tử biên bản họp.';
      if (target === 'handoff-followup') return 'Đã chuyển tới mục gửi tổng kết sau họp.';
      if (target === 'followup') return 'Đã chuyển sang thẻ Theo dõi & Chuyển giao.';
      if (target === 'zalo') return 'Đã mở hộp thoại gửi nhanh qua Zalo.';
      if (target === 'link') return 'Đã mở hộp thoại chia sẻ liên kết biên bản.';
      if (target === 'email') return 'Đã mở hộp thoại gửi nhanh qua Email.';
      return 'Đã chuyển tới khu vực xử lý sau họp.';
    },
  },
  en: {
    cardTitle: 'Post-meeting checklist',
    progressCounter: (completed, total) => `${completed}/${total} done`,
    progressSummaryAllDone: 'All applicable post-meeting steps are complete.',
    progressSummaryAwaitingPublish: 'Minutes are still in draft; review and publish to unlock sharing and eSign steps.',
    progressSummaryPendingData: 'Checking linked records and eSign status.',
    progressSummaryPending: (remaining) =>
      remaining === 1 ? '1 step left to complete.' : `${remaining} steps left to complete.`,
    toggleCollapse: 'Collapse',
    toggleExpand: 'Expand',
    statusDone: 'Done',
    statusNeedsReview: 'Needs review',
    statusReady: 'Ready',
    stepTitle: (step) => {
      if (step.id === 'link_record') return 'Link Ludy record (Contact / Deal / Project)';
      if (step.id === 'review_actions') {
        return step.readOnly
          ? 'Review published action items'
          : 'Review & assign open action items';
      }
      if (step.id === 'update_deal') return 'Update CRM Deal / Quote';
      if (step.id === 'send_esign') return 'Send Minutes for eSign';
      return 'Send Customer Follow-Up';
    },
    stepDetail: (step) => {
      if (step.id === 'link_record') {
        const count = step.linkedCount ?? 0;
        if (step.status === 'done') {
          return count > 1
            ? `${count} Ludy records linked to this meeting.`
            : '1 Ludy record linked to this meeting.';
        }
        return 'No Contact, Deal, or Project linked yet to carry context forward.';
      }
      if (step.id === 'review_actions') {
        const open = step.openActionCount ?? 0;
        const clean = step.cleanActionCount ?? 0;
        if (step.status === 'done') {
          return 'No open action items remaining.';
        }
        if (clean > 0 && !step.readOnly) {
          return `${open} open action ${open === 1 ? 'item' : 'items'} (${clean} ready for quick accept).`;
        }
        return `${open} open action ${open === 1 ? 'item' : 'items'} to review.`;
      }
      if (step.id === 'update_deal') {
        if (step.dealUpdated) return 'CRM Deal update confirmed from this meeting.';
        if (step.dealUpdateAvailable) return 'Deal next-step update is ready for your review.';
        if (step.quoteStatus === 'accepted') return 'Latest quote has been accepted by the customer.';
        if (step.quoteExpired) return 'Latest quote has expired and needs review.';
        if (step.quoteStatus === 'declined') return 'Latest quote was declined and needs review.';
        if (step.quoteStatus === 'sent') return 'Quote has been sent and is awaiting customer reply.';
        return 'Linked CRM Deal is ready for follow-up or quote tracking.';
      }
      if (step.id === 'send_esign') {
        if (step.envelopeStale) return 'Minutes changed after envelope creation; re-send an updated copy.';
        if (step.envelopeStatus === 'declined') return 'Minutes eSign envelope was declined and needs review.';
        if (step.envelopeStatus === 'expired') return 'Minutes eSign envelope expired and needs a new request.';
        if (step.envelopeStatus === 'completed') return 'Meeting minutes eSign is completed.';
        if (step.envelopeStatus === 'sent' || step.envelopeStatus === 'in_progress') {
          const signed = step.envelopeSignedCount ?? 0;
          const total = step.envelopeSignerCount ?? 0;
          return total > 0
            ? `Sent for eSign (${signed}/${total} signed).`
            : 'Minutes sent for electronic signature.';
        }
        if (step.envelopeStatus === 'draft') {
          return 'A draft eSign envelope already exists; open to view or continue.';
        }
        return 'Published minutes are ready to send for eSign.';
      }
      if (step.status === 'done') {
        const channels: string[] = [];
        if (step.followupSent) channels.push('Email');
        if (step.zaloSent) channels.push('Zalo');
        if ((step.minutesLinkCount ?? 0) > 0) channels.push('Share link');
        return channels.length > 0
          ? `Shared via ${channels.join(', ')}.`
          : 'Customer follow-up has been sent.';
      }
      if (step.publishedTainted) {
        return 'Published minutes contain unreviewed AI text; review carefully before sending.';
      }
      return 'Send by Email, Zalo, or Share link once you approve the summary.';
    },
    primaryActionLabel: (step) => {
      if (step.id === 'link_record') return step.status === 'done' ? 'View links' : 'Link record';
      if (step.id === 'review_actions') return step.readOnly ? 'View items' : 'Review items';
      if (step.id === 'update_deal') {
        return step.primaryAction.kind === 'jump_anchor' ? 'Update deal' : 'Open Follow-up';
      }
      if (step.id === 'send_esign') {
        if (step.status === 'done' || step.readOnly) return 'View eSign';
        if (step.envelopeStatus === 'draft' && !step.envelopeStale) return 'View / continue draft';
        return 'Send eSign';
      }
      if (step.primaryAction.kind === 'open_quick_share') {
        if (step.primaryAction.tab === 'zalo') return 'Send Zalo';
        if (step.primaryAction.tab === 'link') return 'Share link';
        return step.followupSent ? 'Send Email again' : 'Send Email';
      }
      return 'Open follow-up';
    },
    secondaryActionLabel: (step) => {
      if (step.id === 'review_actions') return 'Push to Projects';
      return 'Open Follow-up';
    },
    quickShareTabLabel: (tab) => {
      if (tab === 'zalo') return 'Zalo';
      if (tab === 'link') return 'Link';
      return 'Email';
    },
    jumpAnnouncement: (target) => {
      if (target === 'suggest') return 'Moved to suggested Ludy records.';
      if (target === 'links') return 'Expanded and moved to linked Ludy records.';
      if (target === 'handoff-note') return 'Moved to action items review.';
      if (target === 'handoff-deal') return 'Moved to CRM deal update.';
      if (target === 'handoff-esign') return 'Moved to meeting minutes eSign.';
      if (target === 'handoff-followup') return 'Moved to customer follow-up section.';
      if (target === 'followup') return 'Switched to the Follow-up tab.';
      if (target === 'zalo') return 'Opened Quick Share on the Zalo tab.';
      if (target === 'link') return 'Opened Quick Share on the Share link tab.';
      if (target === 'email') return 'Opened Quick Share on the Email tab.';
      return 'Moved to post-meeting handoff section.';
    },
  },
};

export function getMeetingPostCockpitCopy(locale: MeetingPostCockpitLocale): MeetingPostCockpitCopy {
  return MEETING_POST_COCKPIT_COPY[locale];
}
