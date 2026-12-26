// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic state engine for the unified Post-Meeting Cross-App Command Center (#11992).
// Derives Tier 1 safe internal batch actions, Tier 2 context-aware channel review items,
// completion progress metrics, and reduced-motion-aware anchor navigation without React or network calls.

export const POST_MEETING_HUB_ANCHORS = [
  'handoff-note',
  'handoff-deal',
  'handoff-portal',
  'handoff-next',
  'handoff-followup',
  'handoff-zalo',
  'handoff-chat',
  'handoff-link',
  'handoff-pay-promise',
  'handoff-esign',
  'handoff-hr',
] as const;

export type PostMeetingHubAnchor = (typeof POST_MEETING_HUB_ANCHORS)[number];

export const MEETING_HANDOFF_GROUPS = [
  'all',
  'notes_tasks',
  'crm_projects',
  'delivery',
  'governance',
] as const;

export type MeetingHandoffGroup = (typeof MEETING_HANDOFF_GROUPS)[number];

export type PostMeetingReviewGroup = Exclude<MeetingHandoffGroup, 'all'>;

export const POST_MEETING_REVIEW_GROUP_ORDER = [
  'notes_tasks',
  'crm_projects',
  'delivery',
  'governance',
] as const satisfies readonly PostMeetingReviewGroup[];

export const POST_MEETING_BATCH_ACTION_IDS = [
  'accept_clean_tasks',
  'save_minutes_note',
  'save_personal_todos',
] as const;

export type PostMeetingBatchActionId = (typeof POST_MEETING_BATCH_ACTION_IDS)[number];

export const POST_MEETING_REVIEW_ITEM_IDS = [
  'open_actions',
  'deal_update',
  'portal_update',
  'next_meeting',
  'email_followup',
  'zalo_send',
  'chat_post',
  'minutes_link',
  'pay_promise',
  'minutes_esign',
  'hr_attach',
] as const;

export type PostMeetingReviewItemId = (typeof POST_MEETING_REVIEW_ITEM_IDS)[number];

export type PostMeetingItemStatus = 'ready' | 'done' | 'attention';

export type PostMeetingQuickShareTab = 'email' | 'link' | 'zalo';

export interface PostMeetingHubInput {
  isRecorder: boolean;
  isPublished: boolean;
  /** True when published minutes carry a `meeting_result` row (defaults to `isPublished`). */
  hasPublishedResult?: boolean | undefined;
  /** True when published minutes carry non-empty summary/decision text for saving a Note (defaults to `hasPublishedResult ?? isPublished`). */
  hasPublishedSummary?: boolean | undefined;
  aiEnabled: boolean;
  cleanActionCount: number;
  openActionCount: number;
  totalActionCount: number;
  hasNotesModule: boolean;
  savedSummaryNoteId: string | null;
  eligiblePersonalTodoCount: number;
  /** Count of eligible personal to-dos that are also clean action items accepted by `accept_clean_tasks` (defaults to 0). */
  cleanPersonalTodoOverlapCount?: number | undefined;
  hasDealLink: boolean;
  dealUpdateAvailable: boolean;
  dealUpdated: boolean;
  hasProjectPortal: boolean;
  portalDraftAvailable: boolean;
  portalUpdated?: boolean | undefined;
  hasNextMeeting: boolean;
  nextMeetingScheduled: boolean;
  hasPayPromise: boolean;
  payPromiseHandled: boolean;
  hasChatWebhook: boolean;
  chatPosted?: boolean | undefined;
  canEmailFollowup: boolean;
  followupSent: boolean;
  canZaloSend: boolean;
  zaloSent?: boolean | undefined;
  minutesLinkEnabled: boolean;
  minutesLinkCount: number;
  minutesEsignEnabled: boolean;
  esignSent: boolean;
  hrAttachEnabled: boolean;
  hrAttached: boolean;
}

export interface PostMeetingBatchAction {
  id: PostMeetingBatchActionId;
  group: 'notes_tasks';
  anchorId: PostMeetingHubAnchor;
  count: number;
  /** Number of items in this batch action that overlap with `accept_clean_tasks` when both are selected. */
  overlapWithCleanCount?: number | undefined;
  defaultSelected: true;
}

export interface PostMeetingReviewItem {
  id: PostMeetingReviewItemId;
  group: PostMeetingReviewGroup;
  anchorId: PostMeetingHubAnchor;
  status: PostMeetingItemStatus;
  quickShareTab?: PostMeetingQuickShareTab | undefined;
  aiAssisted: boolean;
  count?: number | undefined;
}

export interface PostMeetingHubProgress {
  completedCount: number;
  totalCount: number;
  remainingCount: number;
  percent: number;
}

export interface PostMeetingHubModel {
  aiEnabled: boolean;
  batchActions: readonly PostMeetingBatchAction[];
  reviewItems: readonly PostMeetingReviewItem[];
  progress: PostMeetingHubProgress;
  allDone: boolean;
  isEmpty: boolean;
}

function normalizeCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function hasSavedNote(noteId: string | null): boolean {
  return typeof noteId === 'string' && noteId.trim() !== '';
}

/**
 * Derives the two-tier Post-Meeting Command Center model deterministically from already-loaded meeting state.
 * Works identically with AI turned off and strictly separates safe internal Tier 1 batch actions from
 * external or context-rich Tier 2 review items.
 */
export function buildPostMeetingHubModel(input: PostMeetingHubInput): PostMeetingHubModel {
  const cleanActionCount = normalizeCount(input.cleanActionCount);
  const openActionCount = normalizeCount(input.openActionCount);
  const totalActionCount = normalizeCount(input.totalActionCount);
  const eligiblePersonalTodoCount = normalizeCount(input.eligiblePersonalTodoCount);
  const cleanPersonalTodoOverlapCount = Math.min(
    eligiblePersonalTodoCount,
    normalizeCount(input.cleanPersonalTodoOverlapCount ?? 0),
  );
  const minutesLinkCount = normalizeCount(input.minutesLinkCount);
  const savedNote = hasSavedNote(input.savedSummaryNoteId);
  const aiEnabled = Boolean(input.aiEnabled);
  const hasPublishedResult = input.hasPublishedResult ?? input.isPublished;
  const hasPublishedSummary = input.hasPublishedSummary ?? hasPublishedResult;
  const zaloSent = Boolean(input.zaloSent);
  const chatPosted = Boolean(input.chatPosted);
  const portalUpdated = Boolean(input.portalUpdated);
  const canSeeActions = input.isRecorder || input.isPublished;
  const batchCleanCount = input.isRecorder ? cleanActionCount : 0;
  const manualOpenActionCount = canSeeActions ? Math.max(0, openActionCount - batchCleanCount) : 0;

  // Tier 1: strictly safe internal deterministic actions. External sends, CRM/Portal mutations,
  // Calendar writes, Finance pauses, eSign, and HR attachments are never allowed in Tier 1.
  const batchActions: PostMeetingBatchAction[] = [];

  if (input.isRecorder && cleanActionCount > 0) {
    batchActions.push({
      id: 'accept_clean_tasks',
      group: 'notes_tasks',
      anchorId: 'handoff-note',
      count: cleanActionCount,
      defaultSelected: true,
    });
  }

  if (hasPublishedSummary && input.hasNotesModule && !savedNote) {
    batchActions.push({
      id: 'save_minutes_note',
      group: 'notes_tasks',
      anchorId: 'handoff-note',
      count: 1,
      defaultSelected: true,
    });
  }

  if (input.isPublished && input.hasNotesModule && eligiblePersonalTodoCount > 0) {
    batchActions.push({
      id: 'save_personal_todos',
      group: 'notes_tasks',
      anchorId: 'handoff-note',
      count: eligiblePersonalTodoCount,
      ...(cleanPersonalTodoOverlapCount > 0 ? { overlapWithCleanCount: cleanPersonalTodoOverlapCount } : {}),
      defaultSelected: true,
    });
  }

  // Tier 2: contextual per-channel review items with progressive disclosure (irrelevant apps hidden).
  const reviewItems: PostMeetingReviewItem[] = [];

  if (manualOpenActionCount > 0) {
    reviewItems.push({
      id: 'open_actions',
      group: 'notes_tasks',
      anchorId: 'handoff-note',
      status: 'attention',
      aiAssisted: false,
      count: manualOpenActionCount,
    });
  }

  if (input.isRecorder && input.isPublished && input.hasDealLink && (input.dealUpdateAvailable || input.dealUpdated)) {
    const dealStatus: PostMeetingItemStatus = input.dealUpdated ? 'done' : 'ready';
    reviewItems.push({
      id: 'deal_update',
      group: 'crm_projects',
      anchorId: 'handoff-deal',
      status: dealStatus,
      aiAssisted: aiEnabled && dealStatus !== 'done',
    });
  }

  if (input.isPublished && input.hasProjectPortal && (input.portalDraftAvailable || portalUpdated)) {
    const portalStatus: PostMeetingItemStatus = portalUpdated ? 'done' : 'ready';
    reviewItems.push({
      id: 'portal_update',
      group: 'crm_projects',
      anchorId: 'handoff-portal',
      status: portalStatus,
      aiAssisted: aiEnabled && portalStatus !== 'done',
    });
  }

  if (input.isRecorder && input.isPublished && (input.hasNextMeeting || input.nextMeetingScheduled)) {
    reviewItems.push({
      id: 'next_meeting',
      group: 'crm_projects',
      anchorId: 'handoff-next',
      status: input.nextMeetingScheduled ? 'done' : 'ready',
      aiAssisted: false,
    });
  }

  if (input.isRecorder && (input.canEmailFollowup || input.followupSent)) {
    const emailStatus: PostMeetingItemStatus = input.followupSent ? 'done' : 'ready';
    reviewItems.push({
      id: 'email_followup',
      group: 'delivery',
      anchorId: 'handoff-followup',
      status: emailStatus,
      quickShareTab: 'email',
      aiAssisted: aiEnabled && emailStatus !== 'done',
    });
  }

  if (input.isRecorder && input.isPublished && (input.canZaloSend || zaloSent)) {
    reviewItems.push({
      id: 'zalo_send',
      group: 'delivery',
      anchorId: 'handoff-zalo',
      status: zaloSent ? 'done' : 'ready',
      quickShareTab: 'zalo',
      aiAssisted: false,
    });
  }

  if (input.isRecorder && input.isPublished && (input.hasChatWebhook || chatPosted)) {
    reviewItems.push({
      id: 'chat_post',
      group: 'delivery',
      anchorId: 'handoff-chat',
      status: chatPosted ? 'done' : 'ready',
      aiAssisted: false,
    });
  }

  if (input.isRecorder && hasPublishedResult && input.minutesLinkEnabled) {
    reviewItems.push({
      id: 'minutes_link',
      group: 'delivery',
      anchorId: 'handoff-link',
      status: minutesLinkCount > 0 ? 'done' : 'ready',
      quickShareTab: 'link',
      aiAssisted: false,
      ...(minutesLinkCount > 0 ? { count: minutesLinkCount } : {}),
    });
  }

  if (input.isRecorder && input.isPublished && (input.hasPayPromise || input.payPromiseHandled)) {
    const payPromiseStatus: PostMeetingItemStatus = input.payPromiseHandled ? 'done' : 'attention';
    reviewItems.push({
      id: 'pay_promise',
      group: 'governance',
      anchorId: 'handoff-pay-promise',
      status: payPromiseStatus,
      aiAssisted: aiEnabled && payPromiseStatus !== 'done',
    });
  }

  if (input.isPublished && input.minutesEsignEnabled) {
    reviewItems.push({
      id: 'minutes_esign',
      group: 'governance',
      anchorId: 'handoff-esign',
      status: input.esignSent ? 'done' : 'ready',
      aiAssisted: false,
    });
  }

  if (input.isRecorder && input.isPublished && input.hrAttachEnabled) {
    reviewItems.push({
      id: 'hr_attach',
      group: 'governance',
      anchorId: 'handoff-hr',
      status: input.hrAttached ? 'done' : 'ready',
      aiAssisted: false,
    });
  }

  const completedNoteStep = hasPublishedSummary && input.hasNotesModule && savedNote ? 1 : 0;
  const completedTasksStep = canSeeActions && totalActionCount > 0 && openActionCount === 0 && batchCleanCount === 0 ? 1 : 0;
  const completedReviewCount = reviewItems.filter((item) => item.status === 'done').length;
  const pendingReviewCount = reviewItems.length - completedReviewCount;

  const completedCount = completedNoteStep + completedTasksStep + completedReviewCount;
  const remainingCount = batchActions.length + pendingReviewCount;
  const totalCount = completedCount + remainingCount;
  const percent = totalCount === 0 ? 0 : Math.round((completedCount / totalCount) * 100);

  return {
    aiEnabled,
    batchActions,
    reviewItems,
    progress: {
      completedCount,
      totalCount,
      remainingCount,
      percent,
    },
    allDone: totalCount > 0 && remainingCount === 0,
    isEmpty: totalCount === 0,
  };
}

const HUB_HIGHLIGHT_MS = 1800;
const highlightTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();

type AnchorFocusableLike = {
  disabled?: boolean | undefined;
  hidden?: boolean | undefined;
  type?: string | undefined;
  tabIndex?: number | undefined;
  getAttribute?: ((name: string) => string | null) | undefined;
  setAttribute?: ((name: string, value: string) => void) | undefined;
  removeAttribute?: ((name: string) => void) | undefined;
  focus?: ((options?: { preventScroll?: boolean }) => void) | undefined;
  scrollIntoView?: ((options?: { behavior?: 'auto' | 'smooth'; block?: 'center' | 'start' | 'end' | 'nearest' }) => void) | undefined;
  querySelectorAll?: ((selector: string) => Iterable<AnchorFocusableLike> | ArrayLike<AnchorFocusableLike>) | undefined;
  querySelector?: ((selector: string) => AnchorFocusableLike | null) | undefined;
};

function isElementFocusable(el: AnchorFocusableLike): boolean {
  if (el.disabled === true || el.hidden === true) return false;
  if (el.type === 'hidden' || el.getAttribute?.('type') === 'hidden') return false;
  if (el.getAttribute?.('disabled') !== null && el.getAttribute?.('disabled') !== undefined) return false;
  if (el.getAttribute?.('hidden') !== null && el.getAttribute?.('hidden') !== undefined) return false;
  if (el.getAttribute?.('aria-disabled') === 'true') return false;
  if (el.getAttribute?.('aria-hidden') === 'true') return false;
  const rawTabIndex = el.getAttribute?.('tabindex');
  if (rawTabIndex !== null && rawTabIndex !== undefined && Number(rawTabIndex) < 0) return false;
  return true;
}

function findFirstFocusable(container: AnchorFocusableLike): AnchorFocusableLike | null {
  const candidates = container.querySelectorAll?.('button, a[href], input, select, textarea, [tabindex]');
  if (!candidates) return null;
  for (const node of Array.from(candidates)) {
    if (isElementFocusable(node)) return node;
  }
  return null;
}

/**
 * Scrolls smoothly (respecting `prefers-reduced-motion`) to a post-meeting handoff anchor,
 * highlights it temporarily via `data-hub-highlight="true"` for 1800ms, and moves keyboard focus
 * to the first focusable control or heading inside the target. Safe in SSR environments.
 */
export function scrollToMeetingHandoffAnchor(anchorId: PostMeetingHubAnchor): boolean {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') {
    return false;
  }
  const target = document.getElementById(anchorId) as unknown as AnchorFocusableLike | null;
  if (!target) return false;

  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  target.scrollIntoView?.({
    behavior: prefersReducedMotion ? 'auto' : 'smooth',
    block: 'center',
  });

  const existingTimer = highlightTimers.get(target);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
  }
  target.setAttribute?.('data-hub-highlight', 'true');
  const nextTimer = setTimeout(() => {
    target.removeAttribute?.('data-hub-highlight');
    highlightTimers.delete(target);
  }, HUB_HIGHLIGHT_MS);
  highlightTimers.set(target, nextTimer);

  const focusable = findFirstFocusable(target);
  if (focusable) {
    focusable.focus?.({ preventScroll: true });
    return true;
  }

  const heading = target.querySelector?.('h1, h2, h3, h4, [role="heading"]') ?? target;
  if (heading.getAttribute?.('tabindex') === null || heading.getAttribute?.('tabindex') === undefined) {
    heading.tabIndex = -1;
    heading.setAttribute?.('tabindex', '-1');
  }
  heading.focus?.({ preventScroll: true });
  return true;
}
