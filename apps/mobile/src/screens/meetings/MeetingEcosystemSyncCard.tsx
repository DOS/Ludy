// SPDX-License-Identifier: AGPL-3.0-only
// Mobile post-meeting ecosystem sync card (issue #12117):
// CRM Deal Update (manual AI-off + optional Vy proposal with reviewed & orgVisibleAck gates),
// CRM Care Activity log, Project Task sync, and SERVER_POLICY-enforced Quote/Contract Web handoffs.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Text, TextInput, View } from 'react-native';
import { normalizeServerUrl } from '../../config.ts';
import { externalBrowser } from '../../platform/browser.ts';
import { deviceCrypto } from '../../platform/crypto.ts';
import { clientFor, meetingsCache, SERVER_POLICY, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { createIdempotencyKey } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  attachMeetingTaskToProject,
  confirmMeetingDealUpdate,
  createMeetingCrmActivity,
  loadMeetingDealUpdateStatus,
  loadMeetingLinks,
  proposeMeetingDealUpdate,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  applyDealStepEdit,
  buildContractTemplatesWebUrl,
  buildCrmCareActivityPrefill,
  buildDealQuoteWebUrl,
  CRM_ACTIVITY_CHANNELS,
  CRM_ACTIVITY_NEXT_STEP_MAX,
  CRM_ACTIVITY_OUTCOMES,
  CRM_ACTIVITY_SUMMARY_MAX,
  CRM_ACTIVITY_TITLE_MAX,
  DEAL_UPDATE_NOTE_MAX,
  DEAL_UPDATE_STEP_MAX,
  detectMeetingCommercialSignals,
  evaluateDealUpdateDraft,
  isAudienceUnconfirmedCode,
  isMeetingOrgVisible,
  isStaleDealUpdateCode,
  selectSyncableProjectActionItems,
  type CrmActivityChannel,
  type CrmActivityOutcome,
  type MeetingDealUpdateStatus,
} from './ecosystem-sync-model.ts';
import {
  buildMeetingLinksScope,
  isStaleSessionQueryError,
  isStrictMeetingLinksUserMatch,
  safeMeetingLinksRetrySeconds,
  safeMeetingLinkText,
} from './MeetingLinksCard.tsx';
import {
  canViewMeetingLinks,
  safeMeetingErrorKey,
  type MeetingActionItem,
  type MeetingLinksSnapshot,
} from './model.ts';

export interface MeetingEcosystemSyncCardProps {
  meetingId: string;
  meetingTitle: string | null | undefined;
  meetingVisibility: string | null | undefined;
  meetingStartedAt: string | null | undefined;
  meetingDurationSeconds: number | null | undefined;
  publishedSummary: string | null | undefined;
  publishedDecisions: readonly string[] | null | undefined;
  actionItems: readonly MeetingActionItem[];
  hasPublishedMinutes: boolean;
  aiEnabled: boolean;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  isReadOnly: boolean;
  isDetailPending: boolean;
  hasLiveDetail: boolean;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  scope?: string;
  epoch?: number;
};

const BIND_WAIT_INTERVAL_MS = 250;
const BIND_WAIT_ATTEMPTS = 40;

const ALERT_A11Y = {
  accessibilityRole: 'alert',
  accessibilityLiveRegion: 'assertive',
} as const;

type FeedbackBanner = { tone: 'info' | 'warn' | 'danger'; text: string };

/**
 * React Query filters for cache entries owned solely by this card under one tenant and user.
 * The shared `['meetings', 'links', ...]` cache is managed by MeetingLinksCard so switching
 * tabs never wipes shared link data unexpectedly.
 */
export function meetingEcosystemSyncPurgeFilters(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
): { queryKey: readonly string[]; exact: boolean }[] {
  const tenant = [serverUrl, orgSlug, userId ?? ''];
  return [{ queryKey: ['meetings', 'deal-update-status', ...tenant], exact: false }];
}

function channelLabelKey(channel: CrmActivityChannel) {
  switch (channel) {
    case 'video':
      return 'meetings.detail.ecosystemSync.care.channel.video' as const;
    case 'in_person':
      return 'meetings.detail.ecosystemSync.care.channel.in_person' as const;
    case 'phone':
      return 'meetings.detail.ecosystemSync.care.channel.phone' as const;
    case 'zalo':
      return 'meetings.detail.ecosystemSync.care.channel.zalo' as const;
    case 'other':
      return 'meetings.detail.ecosystemSync.care.channel.other' as const;
  }
}

function outcomeLabelKey(outcome: CrmActivityOutcome) {
  switch (outcome) {
    case 'completed':
      return 'meetings.detail.ecosystemSync.care.outcome.completed' as const;
    case 'follow_up_needed':
      return 'meetings.detail.ecosystemSync.care.outcome.follow_up_needed' as const;
    case 'rescheduled':
      return 'meetings.detail.ecosystemSync.care.outcome.rescheduled' as const;
    case 'no_show':
      return 'meetings.detail.ecosystemSync.care.outcome.no_show' as const;
  }
}

function dealUnavailableKey(reason: MeetingDealUpdateStatus['reason']) {
  switch (reason) {
    case 'deal_closed':
      return 'meetings.detail.ecosystemSync.deal.unavailable.deal_closed' as const;
    case 'no_crm':
      return 'meetings.detail.ecosystemSync.deal.unavailable.no_crm' as const;
    case 'no_deal':
      return 'meetings.detail.ecosystemSync.deal.unavailable.no_deal' as const;
    case 'no_minutes':
      return 'meetings.detail.ecosystemSync.deal.unavailable.no_minutes' as const;
    case 'not_recorder':
      return 'meetings.detail.ecosystemSync.deal.unavailable.not_recorder' as const;
    default:
      return 'meetings.detail.ecosystemSync.deal.unavailable.generic' as const;
  }
}

function dealVyDisabledKey(reason: MeetingDealUpdateStatus['reason']) {
  switch (reason) {
    case 'forbidden':
      return 'meetings.detail.ecosystemSync.deal.vyReason.forbidden' as const;
    case 'paused':
    case 'budget':
      return 'meetings.detail.ecosystemSync.deal.vyReason.budget' as const;
    default:
      return 'meetings.detail.ecosystemSync.deal.vyReason.off' as const;
  }
}

export function MeetingEcosystemSyncCard(props: MeetingEcosystemSyncCardProps) {
  const {
    meetingId,
    meetingTitle,
    meetingVisibility,
    meetingStartedAt,
    meetingDurationSeconds,
    publishedSummary,
    publishedDecisions,
    actionItems,
    hasPublishedMinutes,
    aiEnabled,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    isReadOnly,
    isDetailPending,
    hasLiveDetail,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  // Deal update state
  const [dealStep, setDealStep] = useState('');
  const [dealNote, setDealNote] = useState('');
  const [dealDueOn, setDealDueOn] = useState<string | null>(null);
  const [dealDueItemTitle, setDealDueItemTitle] = useState<string | null>(null);
  const [dealProposalKey, setDealProposalKey] = useState<string | null>(null);
  const [dealFromVy, setDealFromVy] = useState(false);
  const [dealReviewed, setDealReviewed] = useState(false);
  const [dealOrgVisibleAck, setDealOrgVisibleAck] = useState(false);
  const [dealProposing, setDealProposing] = useState(false);
  const [dealSaving, setDealSaving] = useState(false);
  const [dealVyNotice, setDealVyNotice] = useState<FeedbackBanner | null>(null);
  const [dealVyDroppedCount, setDealVyDroppedCount] = useState(0);
  const [dealFeedback, setDealFeedback] = useState<FeedbackBanner | null>(null);

  // CRM care activity state
  const [careExpanded, setCareExpanded] = useState(false);
  const [careDirty, setCareDirty] = useState(false);
  const [selectedCarePartyId, setSelectedCarePartyId] = useState<string | null>(null);
  const [careChannel, setCareChannel] = useState<CrmActivityChannel>('video');
  const [careOutcome, setCareOutcome] = useState<CrmActivityOutcome>('completed');
  const [careTitle, setCareTitle] = useState('');
  const [careSummary, setCareSummary] = useState('');
  const [careNextStep, setCareNextStep] = useState('');
  const [careNextStepDueOn, setCareNextStepDueOn] = useState('');
  const [careCreateTask, setCareCreateTask] = useState(false);
  const [careOrgVisibleAck, setCareOrgVisibleAck] = useState(false);
  const [careSaving, setCareSaving] = useState(false);
  const [careFeedback, setCareFeedback] = useState<FeedbackBanner | null>(null);

  // Project task sync state
  const [projectAddingTaskId, setProjectAddingTaskId] = useState<string | null>(null);
  const [projectSyncedTaskIds, setProjectSyncedTaskIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [projectFeedback, setProjectFeedback] = useState<FeedbackBanner | null>(null);

  // Web handoff state
  const [handoffOpening, setHandoffOpening] = useState(false);
  const [handoffFeedback, setHandoffFeedback] = useState<FeedbackBanner | null>(null);

  // Re-renders the card when session binding changes underneath it.
  const [, setSessionRevision] = useState(0);

  const mountedRef = useRef(true);
  const currentScope = buildMeetingLinksScope(serverUrl, orgSlug, userId, meetingId);
  const scopeRef = useRef(currentScope);
  const dealOpSeqRef = useRef(0);
  const careOpSeqRef = useRef(0);
  const projectOpSeqRef = useRef(0);
  const handoffOpSeqRef = useRef(0);
  const dealProposingRef = useRef(false);
  const dealSavingRef = useRef(false);
  const careSavingRef = useRef(false);
  const projectAddingRef = useRef(false);
  const handoffOpeningRef = useRef(false);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  const dealIdempotencyKeyRef = useRef<string>(createIdempotencyKey(deviceCrypto));
  const projectIdempotencyKeysRef = useRef<Map<string, string>>(new Map());

  const unnamed = t('meetings.detail.links.unnamed');
  const canView = canViewMeetingLinks({ role });
  const hasUserId = typeof userId === 'string' && userId.trim() !== '';

  function isBoundSessionActive(): boolean {
    const cur = session.state();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictMeetingLinksUserMatch(session.boundUserId(), userId)
    );
  }

  const hasStrictUserBinding = isBoundSessionActive();

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isBoundSessionActive();
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function purgeCardQueries() {
    for (const filter of meetingEcosystemSyncPurgeFilters(serverUrl, orgSlug, userId)) {
      try {
        void Promise.resolve(qc.cancelQueries(filter)).catch(() => undefined);
      } catch {
        // Never block teardown on cancel failure.
      }
      try {
        qc.removeQueries(filter);
      } catch {
        // Never block teardown on remove failure.
      }
    }
  }

  function rotateDealIdempotencyKey() {
    dealIdempotencyKeyRef.current = createIdempotencyKey(deviceCrypto);
  }

  function getOrCreateProjectIdempotencyKey(projectId: string, taskId: string): string {
    const mapKey = `${projectId}\0${taskId}`;
    const existing = projectIdempotencyKeysRef.current.get(mapKey);
    if (existing) return existing;
    const created = createIdempotencyKey(deviceCrypto);
    projectIdempotencyKeysRef.current.set(mapKey, created);
    return created;
  }

  function resetCardState() {
    dealOpSeqRef.current += 1;
    careOpSeqRef.current += 1;
    projectOpSeqRef.current += 1;
    handoffOpSeqRef.current += 1;
    dealProposingRef.current = false;
    dealSavingRef.current = false;
    careSavingRef.current = false;
    projectAddingRef.current = false;
    handoffOpeningRef.current = false;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    rotateDealIdempotencyKey();
    projectIdempotencyKeysRef.current.clear();

    if (!mountedRef.current) return;
    setDealStep('');
    setDealNote('');
    setDealDueOn(null);
    setDealDueItemTitle(null);
    setDealProposalKey(null);
    setDealFromVy(false);
    setDealReviewed(false);
    setDealOrgVisibleAck(false);
    setDealProposing(false);
    setDealSaving(false);
    setDealVyNotice(null);
    setDealVyDroppedCount(0);
    setDealFeedback(null);

    setCareExpanded(false);
    setCareDirty(false);
    setSelectedCarePartyId(null);
    setCareChannel('video');
    setCareOutcome('completed');
    setCareTitle('');
    setCareSummary('');
    setCareNextStep('');
    setCareNextStepDueOn('');
    setCareCreateTask(false);
    setCareOrgVisibleAck(false);
    setCareSaving(false);
    setCareFeedback(null);

    setProjectAddingTaskId(null);
    setProjectSyncedTaskIds((prev) => (prev.size === 0 ? prev : new Set()));
    setProjectFeedback(null);

    setHandoffOpening(false);
    setHandoffFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      dealOpSeqRef.current += 1;
      careOpSeqRef.current += 1;
      projectOpSeqRef.current += 1;
      handoffOpSeqRef.current += 1;
      dealProposingRef.current = false;
      dealSavingRef.current = false;
      careSavingRef.current = false;
      projectAddingRef.current = false;
      handoffOpeningRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    resetCardState();
  }, [currentScope]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    let wasBound = isBoundSessionActive();
    const unsubscribe = session.subscribe(() => {
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const isBound = isBoundSessionActive();
      const stillValid = !epochChanged && isBound;
      if (!stillValid) {
        resetCardState();
        purgeCardQueries();
      }
      if (mountedRef.current && (!stillValid || isBound !== wasBound)) {
        setSessionRevision((n) => n + 1);
      }
      wasBound = isBound;
    });
    return () => {
      unsubscribe();
      if (!isBoundSessionActive()) purgeCardQueries();
    };
  }, [serverUrl, orgSlug, userId, qc]);

  const awaitingBind =
    canView && !isReadOnly && hasLiveDetail && hasUserId && !hasStrictUserBinding;

  useEffect(() => {
    if (!awaitingBind) return;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      timer = null;
      if (!mountedRef.current || scopeRef.current !== currentScope) return;
      if (isBoundSessionActive()) {
        setSessionRevision((n) => n + 1);
        return;
      }
      attempts += 1;
      if (attempts < BIND_WAIT_ATTEMPTS) {
        timer = setTimeout(check, BIND_WAIT_INTERVAL_MS);
      }
    };
    timer = setTimeout(check, 0);
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [awaitingBind, currentScope]);

  // Share the exact React Query cache key populated by MeetingLinksCard (zero redundant link fetches).
  const linksQueryKey = useMemo(
    () => ['meetings', 'links', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const linksQuery = useQuery<MeetingLinksSnapshot, QueryReasonError>({
    queryKey: linksQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingLinks(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantEpoch(currentScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        { meetingId, role },
      );
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          scope: currentScope,
          epoch: startEpoch,
        });
      }
      return outcome.value;
    },
    enabled: hasStrictUserBinding && canView && !isReadOnly && hasLiveDetail,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const links = useMemo(() => linksQuery.data?.links ?? [], [linksQuery.data]);
  const linkedPartyLinks = useMemo(
    () => links.filter((link) => link.kind === 'party'),
    [links],
  );
  const linkedDealLink = useMemo(
    () => links.find((link) => link.kind === 'deal') ?? null,
    [links],
  );
  const linkedProjectLink = useMemo(
    () => links.find((link) => link.kind === 'project') ?? null,
    [links],
  );

  // Clear selectedCarePartyId if that party link was removed.
  useEffect(() => {
    if (
      selectedCarePartyId &&
      !linkedPartyLinks.some((link) => link.targetId === selectedCarePartyId)
    ) {
      setSelectedCarePartyId(null);
    }
  }, [linkedPartyLinks, selectedCarePartyId]);

  // Reset per-deal draft and invalidate any in-flight deal op if the linked deal changes.
  const linkedDealId = linkedDealLink?.targetId ?? null;
  const prevDealIdRef = useRef<string | null>(linkedDealId);
  useEffect(() => {
    if (prevDealIdRef.current !== linkedDealId) {
      prevDealIdRef.current = linkedDealId;
      dealOpSeqRef.current += 1;
      dealProposingRef.current = false;
      dealSavingRef.current = false;
      rotateDealIdempotencyKey();
      setDealStep('');
      setDealNote('');
      setDealDueOn(null);
      setDealDueItemTitle(null);
      setDealProposalKey(null);
      setDealFromVy(false);
      setDealReviewed(false);
      setDealOrgVisibleAck(false);
      setDealProposing(false);
      setDealSaving(false);
      setDealVyNotice(null);
      setDealVyDroppedCount(0);
      setDealFeedback(null);
    }
  }, [linkedDealId]);

  const linkedProjectId = linkedProjectLink?.targetId ?? null;
  const prevProjectIdRef = useRef<string | null>(linkedProjectId);
  useEffect(() => {
    if (prevProjectIdRef.current !== linkedProjectId) {
      prevProjectIdRef.current = linkedProjectId;
      projectOpSeqRef.current += 1;
      projectAddingRef.current = false;
      projectIdempotencyKeysRef.current.clear();
      setProjectAddingTaskId(null);
      setProjectSyncedTaskIds((prev) => (prev.size === 0 ? prev : new Set()));
      setProjectFeedback(null);
    }
  }, [linkedProjectId]);

  const dealStatusQueryKey = useMemo(
    () =>
      [
        'meetings',
        'deal-update-status',
        serverUrl,
        orgSlug,
        userId ?? '',
        meetingId,
        linkedDealId ?? '',
      ] as const,
    [serverUrl, orgSlug, userId, meetingId, linkedDealId],
  );

  const dealStatusQuery = useQuery<MeetingDealUpdateStatus, QueryReasonError>({
    queryKey: dealStatusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingDealUpdateStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantEpoch(currentScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        { meetingId, role },
      );
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          scope: currentScope,
          epoch: startEpoch,
        });
      }
      return outcome.value;
    },
    enabled:
      hasStrictUserBinding &&
      canView &&
      !isReadOnly &&
      hasLiveDetail &&
      Boolean(linkedDealId) &&
      isRecorder &&
      hasPublishedMinutes,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Escalate terminal scope/meeting errors once per error instance.
  useEffect(() => {
    const err = linksQuery.error ?? dealStatusQuery.error;
    if (!err || isStaleSessionQueryError(err)) return;
    if (err.scope !== currentScope || err.epoch !== meetingsCache.epoch()) return;
    if (err.reason === 'auth' && revokedErrRef.current !== err) {
      revokedErrRef.current = err;
      onScopeRevoked();
    } else if (err.reason === 'not-found' && notFoundErrRef.current !== err) {
      notFoundErrRef.current = err;
      onMeetingNotFound();
    }
  }, [linksQuery.error, dealStatusQuery.error, currentScope, onScopeRevoked, onMeetingNotFound]);

  const dealStatus = dealStatusQuery.data ?? null;

  // Invalidate cached deal-update-status (and its minutesKey) whenever published minutes or action items change
  // (e.g. after accept, dismiss, publish, or republish on MeetingDetailScreen).
  const publishedMinutesSignature = useMemo(
    () =>
      [
        hasPublishedMinutes ? '1' : '0',
        publishedSummary ?? '',
        (publishedDecisions ?? []).join('\x1f'),
        actionItems
          .map(
            (item) =>
              `${item.id}:${item.stage}:${item.status}:${item.taskId ?? ''}:${item.whenDate ?? ''}:${item.updatedAt ?? ''}`,
          )
          .join('\x1e'),
      ].join('\x1d'),
    [hasPublishedMinutes, publishedSummary, publishedDecisions, actionItems],
  );
  const prevMinutesSigRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      prevMinutesSigRef.current !== null &&
      prevMinutesSigRef.current !== publishedMinutesSignature
    ) {
      void qc.invalidateQueries({
        queryKey: ['meetings', 'deal-update-status', serverUrl, orgSlug, userId ?? '', meetingId],
        exact: false,
      });
    }
    prevMinutesSigRef.current = publishedMinutesSignature;
  }, [publishedMinutesSignature, qc, serverUrl, orgSlug, userId, meetingId]);

  const dealValidation = useMemo(
    () =>
      evaluateDealUpdateDraft({
        status: dealStatus,
        step: dealStep,
        note: dealNote,
        dueOn: dealDueOn,
        proposalKey: dealProposalKey,
        fromVy: dealFromVy,
        reviewed: dealReviewed,
        orgVisibleAck: dealOrgVisibleAck,
        isReadOnly,
        busy: dealSaving || dealProposing || dealStatusQuery.isFetching,
      }),
    [
      dealStatus,
      dealStep,
      dealNote,
      dealDueOn,
      dealProposalKey,
      dealFromVy,
      dealReviewed,
      dealOrgVisibleAck,
      isReadOnly,
      dealSaving,
      dealProposing,
      dealStatusQuery.isFetching,
    ],
  );

  const carePrefill = useMemo(
    () =>
      buildCrmCareActivityPrefill({
        meetingTitle,
        summary: publishedSummary,
        decisions: publishedDecisions,
        actionItems,
        startedAt: meetingStartedAt,
        durationSeconds: meetingDurationSeconds,
        fallbackTitle: t('meetings.detail.ecosystemSync.care.heading'),
      }),
    [
      meetingTitle,
      publishedSummary,
      publishedDecisions,
      actionItems,
      meetingStartedAt,
      meetingDurationSeconds,
    ],
  );

  const syncableProjectTasks = useMemo(
    () => selectSyncableProjectActionItems(actionItems),
    [actionItems],
  );

  const commercialSignals = useMemo(
    () =>
      detectMeetingCommercialSignals({
        title: meetingTitle,
        summary: publishedSummary,
        decisions: publishedDecisions,
        actionItems,
      }),
    [meetingTitle, publishedSummary, publishedDecisions, actionItems],
  );

  function formatFailureMessage(
    outcome: { reason: MeetingActionFailureReason; retryAfterSeconds?: number | null },
    fallbackText: string,
  ): string {
    if (outcome.reason === 'rate-limited') {
      const wait = safeMeetingLinksRetrySeconds(outcome.retryAfterSeconds);
      if (wait !== null) {
        return t('meetings.detail.error.rateLimitedWait', { seconds: String(wait) });
      }
      return t(safeMeetingErrorKey('rate-limited'));
    }
    if (outcome.reason === 'offline') {
      return t('meetings.detail.ecosystemSync.offlineNotice');
    }
    if (outcome.reason === 'refused') {
      return fallbackText;
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  function handleDealStepChange(next: string) {
    const edited = applyDealStepEdit(next);
    setDealStep(edited.step);
    setDealDueOn(edited.dueOn);
    setDealDueItemTitle(edited.dueItemTitle);
    rotateDealIdempotencyKey();
    setDealFeedback(null);
  }

  function handleDealNoteChange(next: string) {
    setDealNote(next);
    rotateDealIdempotencyKey();
    setDealFeedback(null);
  }

  function handleClearDealDraft() {
    rotateDealIdempotencyKey();
    setDealStep('');
    setDealNote('');
    setDealDueOn(null);
    setDealDueItemTitle(null);
    setDealProposalKey(null);
    setDealFromVy(false);
    setDealReviewed(false);
    setDealOrgVisibleAck(false);
    setDealVyNotice(null);
    setDealVyDroppedCount(0);
    setDealFeedback(null);
  }

  async function handleProposeDealUpdate() {
    if (isReadOnly || !isRecorder || !dealStatus?.available || !dealStatus.enabled) return;
    if (dealProposingRef.current || dealSavingRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;

    const seq = ++dealOpSeqRef.current;
    dealProposingRef.current = true;
    setDealProposing(true);
    setDealVyNotice(null);
    setDealVyDroppedCount(0);
    setDealFeedback(null);

    try {
      const outcome = await proposeMeetingDealUpdate(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isSameTenantEpoch(activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        { meetingId, isRecorder, role },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || dealOpSeqRef.current !== seq) return;

      if (!outcome.ok) {
        if (outcome.reason === 'auth') {
          onScopeRevoked();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFound();
          return;
        }
        setDealVyNotice({
          tone: 'warn',
          text: formatFailureMessage(outcome, t('meetings.detail.ecosystemSync.deal.vyState.failed')),
        });
        return;
      }

      const answer = outcome.value;
      if (answer.dealId && dealStatus.deal && answer.dealId !== dealStatus.deal.id) {
        rotateDealIdempotencyKey();
        setDealProposalKey(null);
        setDealDueOn(null);
        setDealDueItemTitle(null);
        setDealReviewed(false);
        setDealFeedback({
          tone: 'warn',
          text: t('meetings.detail.ecosystemSync.deal.error.stale'),
        });
        void dealStatusQuery.refetch();
        return;
      }
      if (answer.ai === 'used') {
        rotateDealIdempotencyKey();
        setDealStep(answer.nextStep?.text ?? '');
        setDealDueOn(answer.nextStep?.dueOn ?? null);
        setDealDueItemTitle(answer.nextStep?.dueItemTitle ?? null);
        setDealNote(answer.note ?? '');
        setDealProposalKey(answer.minutesKey);
        setDealFromVy(true);
        // Always require an explicit human tick after Vy fills the fields.
        setDealReviewed(false);
        setDealVyDroppedCount(answer.dropped);
        setDealVyNotice({
          tone: 'info',
          text: t('meetings.detail.ecosystemSync.deal.vyState.used'),
        });
        return;
      }

      if (answer.errorCode === 'DEAL_UPDATE_TOO_LONG') {
        setDealVyNotice({
          tone: 'warn',
          text: t('meetings.detail.ecosystemSync.deal.vyState.tooLong'),
        });
      } else if (answer.ai === 'none') {
        setDealVyNotice({
          tone: 'info',
          text: t('meetings.detail.ecosystemSync.deal.vyState.none'),
        });
      } else if (answer.ai === 'off') {
        setDealVyNotice({
          tone: 'info',
          text: t('meetings.detail.ecosystemSync.deal.vyState.off'),
        });
      } else if (answer.ai === 'busy') {
        setDealVyNotice({
          tone: 'warn',
          text: t('meetings.detail.ecosystemSync.deal.vyState.busy'),
        });
      } else if (answer.ai === 'budget') {
        setDealVyNotice({
          tone: 'warn',
          text: t('meetings.detail.ecosystemSync.deal.vyState.budget'),
        });
      } else {
        setDealVyNotice({
          tone: 'warn',
          text: t('meetings.detail.ecosystemSync.deal.vyState.failed'),
        });
      }
    } finally {
      if (scopeRef.current === activeScope && dealOpSeqRef.current === seq) {
        dealProposingRef.current = false;
        if (mountedRef.current) setDealProposing(false);
      }
    }
  }

  async function handleConfirmDealUpdate() {
    if (
      !dealStatus?.available ||
      !dealStatus.deal ||
      !dealValidation.canConfirm ||
      !dealValidation.minutesKey
    ) {
      return;
    }
    if (dealSavingRef.current || dealProposingRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;

    const seq = ++dealOpSeqRef.current;
    dealSavingRef.current = true;
    setDealSaving(true);
    setDealFeedback(null);

    try {
      const outcome = await confirmMeetingDealUpdate(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isSameTenantEpoch(activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          dealId: dealStatus.deal.id,
          minutesKey: dealValidation.minutesKey,
          step: dealStep,
          note: dealNote,
          dueOn: dealValidation.validDueOn,
          orgVisible: dealStatus.orgVisible,
          orgVisibleAck: dealOrgVisibleAck,
          fromVy: dealFromVy,
          reviewed: dealReviewed,
          idempotencyKey: dealIdempotencyKeyRef.current,
          isRecorder,
          role,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || dealOpSeqRef.current !== seq) return;

      if (!outcome.ok) {
        if (outcome.reason === 'auth') {
          onScopeRevoked();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFound();
          return;
        }
        if (isStaleDealUpdateCode(outcome.code)) {
          rotateDealIdempotencyKey();
          setDealProposalKey(null);
          setDealDueOn(null);
          setDealDueItemTitle(null);
          setDealReviewed(false);
          setDealFeedback({
            tone: 'warn',
            text: t('meetings.detail.ecosystemSync.deal.error.stale'),
          });
          void dealStatusQuery.refetch();
          return;
        }
        if (isAudienceUnconfirmedCode(outcome.code)) {
          setDealOrgVisibleAck(false);
          setDealFeedback({
            tone: 'warn',
            text: t('meetings.detail.ecosystemSync.deal.error.audienceUnconfirmed'),
          });
          void dealStatusQuery.refetch();
          return;
        }
        if (outcome.code === 'DEAL_CLOSED') {
          setDealFeedback({
            tone: 'warn',
            text: t(dealUnavailableKey('deal_closed')),
          });
          void dealStatusQuery.refetch();
          return;
        }
        if (outcome.code === 'MEETING_NO_DEAL') {
          setDealFeedback({
            tone: 'warn',
            text: t(dealUnavailableKey('no_deal')),
          });
          void dealStatusQuery.refetch();
          return;
        }
        if (outcome.code === 'NO_PUBLISHED_SUMMARY' || outcome.reason === 'followup-no-published') {
          setDealFeedback({
            tone: 'warn',
            text: t(dealUnavailableKey('no_minutes')),
          });
          void dealStatusQuery.refetch();
          return;
        }
        if (outcome.code === 'DEAL_UPDATE_TEXT_INVALID') {
          setDealFeedback({
            tone: 'danger',
            text: t('meetings.detail.ecosystemSync.deal.error.textInvalid'),
          });
          return;
        }
        if (outcome.code === 'DEAL_UPDATE_DATE_INVALID') {
          setDealFeedback({
            tone: 'danger',
            text: t('meetings.detail.ecosystemSync.deal.error.dateInvalid'),
          });
          return;
        }
        if (outcome.code === 'DEAL_UPDATE_EMPTY') {
          setDealFeedback({
            tone: 'warn',
            text: t('meetings.detail.ecosystemSync.deal.needText'),
          });
          return;
        }
        setDealFeedback({
          tone: 'danger',
          text: formatFailureMessage(
            outcome,
            t('meetings.detail.ecosystemSync.deal.error.saveFailed'),
          ),
        });
        return;
      }

      rotateDealIdempotencyKey();
      setDealStep('');
      setDealNote('');
      setDealDueOn(null);
      setDealDueItemTitle(null);
      setDealProposalKey(null);
      setDealFromVy(false);
      setDealReviewed(false);
      setDealOrgVisibleAck(false);
      setDealVyNotice(null);
      setDealVyDroppedCount(0);
      setDealFeedback({
        tone: 'info',
        text:
          outcome.value.remindersClosed > 0
            ? t('meetings.detail.ecosystemSync.deal.savedWithReminders', {
                count: String(outcome.value.remindersClosed),
              })
            : t('meetings.detail.ecosystemSync.deal.savedSuccess'),
      });
    } finally {
      if (scopeRef.current === activeScope && dealOpSeqRef.current === seq) {
        dealSavingRef.current = false;
        if (mountedRef.current) setDealSaving(false);
      }
    }
  }

  const careOrgVisible = isMeetingOrgVisible(meetingVisibility);

  function handleToggleCareForm() {
    if (!careExpanded) {
      if (!careDirty) {
        setCareChannel(carePrefill.channel);
        setCareOutcome(carePrefill.outcome);
        setCareTitle(carePrefill.title);
        setCareSummary(carePrefill.summary);
        setCareNextStep(carePrefill.nextStepText);
        setCareNextStepDueOn(carePrefill.nextStepDueOn);
        setCareCreateTask(carePrefill.createNextStepTask);
      }
      setCareOrgVisibleAck(false);
      setCareFeedback(null);
      setCareExpanded(true);
    } else {
      setCareOrgVisibleAck(false);
      setCareExpanded(false);
    }
  }

  async function handleSaveCareActivity() {
    if (isReadOnly || (linkedPartyLinks.length === 0 && !linkedDealLink)) return;
    if (!careOrgVisible && !careOrgVisibleAck) {
      setCareFeedback({
        tone: 'warn',
        text: t('meetings.detail.ecosystemSync.care.needAudience'),
      });
      return;
    }
    if (careSavingRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;

    const seq = ++careOpSeqRef.current;
    careSavingRef.current = true;
    setCareSaving(true);
    setCareFeedback(null);

    const candidatePartyIds = linkedPartyLinks.map((link) => link.targetId);
    const explicitPartyId =
      selectedCarePartyId ?? (linkedDealLink ? null : (linkedPartyLinks[0]?.targetId ?? null));

    try {
      const outcome = await createMeetingCrmActivity(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isSameTenantEpoch(activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          partyId: explicitPartyId,
          candidatePartyIds,
          dealId: linkedDealLink?.targetId ?? null,
          channel: careChannel,
          outcome: careOutcome,
          title: careTitle,
          summary: careSummary,
          nextStepText: careNextStep,
          nextStepDueOn: careNextStepDueOn,
          createNextStepTask: careCreateTask,
          occurredAt: carePrefill.occurredAt,
          durationMin: carePrefill.durationMin,
          orgVisible: careOrgVisible,
          orgVisibleAck: careOrgVisibleAck,
          role,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || careOpSeqRef.current !== seq) return;

      if (!outcome.ok) {
        if (outcome.reason === 'auth') {
          onScopeRevoked();
          return;
        }
        if (outcome.code === 'OUTCOME_UNKNOWN') {
          setCareFeedback({
            tone: 'warn',
            text: t('meetings.detail.ecosystemSync.care.error.outcomeUnknown'),
          });
          return;
        }
        if (outcome.reason === 'crm-module-disabled') {
          setCareFeedback({
            tone: 'warn',
            text: t('meetings.detail.ecosystemSync.care.error.crmDisabled'),
          });
          return;
        }
        if (outcome.reason === 'invalid-input') {
          if (outcome.code === 'need-audience') {
            setCareFeedback({
              tone: 'warn',
              text: t('meetings.detail.ecosystemSync.care.needAudience'),
            });
            return;
          }
          if (outcome.code === 'title-empty') {
            setCareFeedback({
              tone: 'warn',
              text: t('meetings.detail.ecosystemSync.care.error.titleEmpty'),
            });
            return;
          }
          if (outcome.code === 'next-step-required') {
            setCareFeedback({
              tone: 'warn',
              text: t('meetings.detail.ecosystemSync.care.error.nextStepRequired'),
            });
            return;
          }
          if (outcome.code === 'due-invalid') {
            setCareFeedback({
              tone: 'warn',
              text: t('meetings.detail.ecosystemSync.care.error.dueInvalid'),
            });
            return;
          }
        }
        setCareFeedback({
          tone: 'danger',
          text: formatFailureMessage(
            outcome,
            t('meetings.detail.ecosystemSync.care.error.saveFailed'),
          ),
        });
        return;
      }

      setCareDirty(false);
      setCareOrgVisibleAck(false);
      setCareExpanded(false);
      setCareFeedback({
        tone: outcome.value.dealOmitted ? 'warn' : 'info',
        text: outcome.value.dealOmitted
          ? t('meetings.detail.ecosystemSync.care.savedWithoutDeal')
          : outcome.value.linkedTaskId
            ? t('meetings.detail.ecosystemSync.care.savedWithTask')
            : t('meetings.detail.ecosystemSync.care.savedSuccess'),
      });
    } finally {
      if (scopeRef.current === activeScope && careOpSeqRef.current === seq) {
        careSavingRef.current = false;
        if (mountedRef.current) setCareSaving(false);
      }
    }
  }

  async function handleAttachTaskToProject(taskId: string, taskTitle: string) {
    if (isReadOnly || !linkedProjectLink) return;
    if (projectAddingRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;

    const seq = ++projectOpSeqRef.current;
    projectAddingRef.current = true;
    setProjectAddingTaskId(taskId);
    setProjectFeedback(null);

    try {
      const idempotencyKey = getOrCreateProjectIdempotencyKey(linkedProjectLink.targetId, taskId);
      const outcome = await attachMeetingTaskToProject(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isSameTenantEpoch(activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          projectId: linkedProjectLink.targetId,
          taskId,
          idempotencyKey,
          role,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || projectOpSeqRef.current !== seq) return;

      if (!outcome.ok) {
        if (outcome.reason === 'auth') {
          onScopeRevoked();
          return;
        }
        if (outcome.reason === 'projects-module-disabled') {
          setProjectFeedback({
            tone: 'warn',
            text: t('meetings.detail.ecosystemSync.project.error.disabled'),
          });
          return;
        }
        if (outcome.code === 'TASK_ALREADY_IN_PROJECT') {
          setProjectFeedback({
            tone: 'warn',
            text: t('meetings.detail.ecosystemSync.project.error.alreadyInOther'),
          });
          return;
        }
        if (outcome.code === 'PROJECT_ARCHIVED') {
          setProjectFeedback({
            tone: 'warn',
            text: t('meetings.detail.ecosystemSync.project.error.archived'),
          });
          return;
        }
        setProjectFeedback({
          tone: 'danger',
          text: formatFailureMessage(
            outcome,
            t('meetings.detail.ecosystemSync.project.error.failed'),
          ),
        });
        return;
      }

      setProjectSyncedTaskIds((prev) => {
        const next = new Set(prev);
        next.add(taskId);
        return next;
      });
      setProjectFeedback({
        tone: 'info',
        text: outcome.value.added
          ? t('meetings.detail.ecosystemSync.project.addedSuccess', { title: taskTitle })
          : t('meetings.detail.ecosystemSync.project.alreadyInThis', { title: taskTitle }),
      });
    } finally {
      if (scopeRef.current === activeScope && projectOpSeqRef.current === seq) {
        projectAddingRef.current = false;
        if (mountedRef.current) setProjectAddingTaskId(null);
      }
    }
  }

  async function handleOpenWebHandoff(kind: 'quote' | 'contract') {
    if (isReadOnly || handoffOpeningRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;

    const seq = ++handoffOpSeqRef.current;
    handoffOpeningRef.current = true;
    setHandoffOpening(true);
    setHandoffFeedback(null);

    try {
      const url =
        kind === 'quote'
          ? buildDealQuoteWebUrl(serverUrl, orgSlug, linkedDealLink?.targetId ?? null, SERVER_POLICY)
          : buildContractTemplatesWebUrl(serverUrl, orgSlug, SERVER_POLICY);
      const allowedOrigin = normalizeServerUrl(serverUrl);
      if (!url || !allowedOrigin) {
        setHandoffFeedback({
          tone: 'danger',
          text: t('meetings.detail.ecosystemSync.handoff.openError'),
        });
        return;
      }
      const ok = await externalBrowser.openWeb(url, allowedOrigin);
      if (!isSameTenantEpoch(activeScope, startEpoch) || handoffOpSeqRef.current !== seq) return;
      if (!ok) {
        setHandoffFeedback({
          tone: 'danger',
          text: t('meetings.detail.ecosystemSync.handoff.openError'),
        });
      }
    } catch {
      if (isSameTenantEpoch(activeScope, startEpoch) && handoffOpSeqRef.current === seq) {
        setHandoffFeedback({
          tone: 'danger',
          text: t('meetings.detail.ecosystemSync.handoff.openError'),
        });
      }
    } finally {
      if (scopeRef.current === activeScope && handoffOpSeqRef.current === seq) {
        handoffOpeningRef.current = false;
        if (mountedRef.current) setHandoffOpening(false);
      }
    }
  }

  if (!canView) return null;
  if (isDetailPending && !hasLiveDetail) return null;

  const hasCrmTarget = linkedPartyLinks.length > 0 || Boolean(linkedDealLink);
  const showHandoffs =
    commercialSignals.quote || commercialSignals.contract || Boolean(linkedDealLink);
  const hasAnySection = hasCrmTarget || Boolean(linkedProjectLink) || showHandoffs;

  const activePartyLink =
    (selectedCarePartyId
      ? linkedPartyLinks.find((link) => link.targetId === selectedCarePartyId)
      : null) ?? (!linkedDealLink ? (linkedPartyLinks[0] ?? null) : null);

  const crmTargetDisplay = activePartyLink
    ? safeMeetingLinkText(activePartyLink.displayName, unnamed)
    : linkedDealLink
      ? safeMeetingLinkText(linkedDealLink.displayName, unnamed)
      : linkedPartyLinks[0]
        ? safeMeetingLinkText(linkedPartyLinks[0].displayName, unnamed)
        : unnamed;
  const projectTargetDisplay = linkedProjectLink
    ? safeMeetingLinkText(linkedProjectLink.displayName, unnamed)
    : unnamed;

  const dealPreviewKey =
    dealValidation.cleanedStep.length > 0 && dealValidation.cleanedNote.length > 0
      ? 'meetings.detail.ecosystemSync.deal.saveWillBoth'
      : dealValidation.cleanedStep.length > 0
        ? 'meetings.detail.ecosystemSync.deal.saveWillStep'
        : dealValidation.cleanedNote.length > 0
          ? 'meetings.detail.ecosystemSync.deal.saveWillNote'
          : null;

  const dealInlineHintKey =
    dealValidation.blockReason === 'step-too-long' || dealValidation.blockReason === 'note-too-long'
      ? 'meetings.detail.ecosystemSync.deal.tooLong'
      : dealValidation.blockReason === 'need-review'
        ? 'meetings.detail.ecosystemSync.deal.needReview'
        : dealValidation.blockReason === 'need-audience'
          ? 'meetings.detail.ecosystemSync.deal.needAudience'
          : dealValidation.blockReason === 'empty'
            ? 'meetings.detail.ecosystemSync.deal.needText'
            : null;

  return (
    <View
      testID="meeting-ecosystem-sync-card"
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 12 },
      ]}
    >
      <View style={{ gap: 4 }}>
        <SectionHeading>{t('meetings.detail.ecosystemSync.heading')}</SectionHeading>
        <Body tone="muted">{t('meetings.detail.ecosystemSync.subtitle')}</Body>
      </View>

      {isReadOnly ? (
        <Banner tone="warn" {...ALERT_A11Y}>
          <Body tone="warning">{t('meetings.detail.ecosystemSync.offlineNotice')}</Body>
        </Banner>
      ) : null}

      {!hasAnySection ? (
        linksQuery.isPending && !isReadOnly ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <ActivityIndicator color={palette.primary} />
            <Body tone="muted">{t('meetings.detail.links.loading')}</Body>
          </View>
        ) : linksQuery.error && !isStaleSessionQueryError(linksQuery.error) ? (
          <View style={{ gap: 8 }}>
            <Banner tone="danger" {...ALERT_A11Y}>
              <Body tone="danger">{t('meetings.detail.links.loadError')}</Body>
            </Banner>
            <SecondaryButton
              label={t('meetings.detail.links.retry')}
              disabled={isReadOnly}
              onPress={() => void linksQuery.refetch()}
            />
          </View>
        ) : (
          <Body tone="muted">{t('meetings.detail.ecosystemSync.emptyHint')}</Body>
        )
      ) : null}

      {/* Section 1: CRM Deal Update */}
      {linkedDealLink ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: palette.border,
            paddingTop: 12,
            gap: 10,
          }}
        >
          <SectionHeading>{t('meetings.detail.ecosystemSync.deal.heading')}</SectionHeading>

          {!isRecorder ? (
            <Body tone="muted">{t('meetings.detail.ecosystemSync.deal.recorderOnly')}</Body>
          ) : !hasPublishedMinutes ? (
            <Body tone="muted">{t('meetings.detail.ecosystemSync.deal.needPublished')}</Body>
          ) : dealStatusQuery.isPending && !isReadOnly ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <ActivityIndicator color={palette.primary} />
              <Body tone="muted">{t('meetings.detail.ecosystemSync.deal.loading')}</Body>
            </View>
          ) : dealStatusQuery.error && !isStaleSessionQueryError(dealStatusQuery.error) ? (
            <View style={{ gap: 8 }}>
              <Banner tone="danger" {...ALERT_A11Y}>
                <Body tone="danger">{t('meetings.detail.ecosystemSync.deal.loadError')}</Body>
              </Banner>
              <SecondaryButton
                label={t('meetings.detail.ecosystemSync.deal.retry')}
                disabled={isReadOnly}
                onPress={() => void dealStatusQuery.refetch()}
              />
            </View>
          ) : dealStatus && !dealStatus.available ? (
            <Banner tone="info">
              <Body tone="muted">{t(dealUnavailableKey(dealStatus.reason))}</Body>
            </Banner>
          ) : dealStatus?.available && dealStatus.deal ? (
            <View style={{ gap: 10 }}>
              <View style={[styles.actionsRow, { alignItems: 'center' }]}>
                <Text style={[styles.cardTitle, { color: palette.text, flexShrink: 1 }]}>
                  {safeMeetingLinkText(dealStatus.deal.title, unnamed)}
                </Text>
                {dealStatus.deal.stage ? <Badge label={dealStatus.deal.stage} tone="info" /> : null}
                {dealFromVy ? (
                  <Badge label={t('meetings.detail.ecosystemSync.deal.vyBadge')} tone="warn" />
                ) : null}
              </View>

              {aiEnabled && dealStatus.enabled ? (
                <SecondaryButton
                  label={
                    dealProposing
                      ? t('meetings.detail.ecosystemSync.deal.vyLoading')
                      : t('meetings.detail.ecosystemSync.deal.vyButton')
                  }
                  busy={dealProposing}
                  disabled={isReadOnly || dealSaving}
                  onPress={() => void handleProposeDealUpdate()}
                />
              ) : (
                <Body tone="muted">{t(dealVyDisabledKey(dealStatus.reason))}</Body>
              )}

              {dealVyNotice ? (
                <Banner
                  tone={dealVyNotice.tone}
                  {...(dealVyNotice.tone === 'warn' || dealVyNotice.tone === 'danger'
                    ? ALERT_A11Y
                    : {})}
                >
                  <Body tone={dealVyNotice.tone === 'warn' ? 'warning' : 'normal'}>
                    {dealVyNotice.text}
                  </Body>
                </Banner>
              ) : null}

              {dealVyDroppedCount > 0 ? (
                <Banner tone="warn" {...ALERT_A11Y}>
                  <Body tone="warning">
                    {t('meetings.detail.ecosystemSync.deal.vyDropped', {
                      count: String(dealVyDroppedCount),
                    })}
                  </Body>
                </Banner>
              ) : null}

              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('meetings.detail.ecosystemSync.deal.stepLabel')}
                  </Text>
                  <Text style={[styles.meta, { color: dealValidation.stepTooLong ? palette.danger : palette.muted }]}>
                    {t('meetings.detail.ecosystemSync.deal.charCount', {
                      used: String(dealValidation.stepCount),
                      max: String(DEAL_UPDATE_STEP_MAX),
                    })}
                  </Text>
                </View>
                <TextInput
                  value={dealStep}
                  onChangeText={handleDealStepChange}
                  editable={!isReadOnly && !dealSaving && !dealProposing}
                  maxLength={DEAL_UPDATE_STEP_MAX + 20}
                  placeholder={t('meetings.detail.ecosystemSync.deal.stepPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('meetings.detail.ecosystemSync.deal.stepLabel')}
                  style={[
                    styles.input,
                    {
                      borderColor: dealValidation.stepTooLong ? palette.danger : palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
                {dealValidation.validDueOn ? (
                  <View style={{ alignSelf: 'flex-start', marginTop: 2 }}>
                    <Badge
                      tone="info"
                      label={
                        dealDueItemTitle
                          ? t('meetings.detail.ecosystemSync.deal.dueFrom', {
                              date: dealValidation.validDueOn,
                              item: dealDueItemTitle,
                            })
                          : t('meetings.detail.ecosystemSync.deal.due', {
                              date: dealValidation.validDueOn,
                            })
                      }
                    />
                  </View>
                ) : null}
              </View>

              <View style={{ gap: 4 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('meetings.detail.ecosystemSync.deal.noteLabel')}
                  </Text>
                  <Text style={[styles.meta, { color: dealValidation.noteTooLong ? palette.danger : palette.muted }]}>
                    {t('meetings.detail.ecosystemSync.deal.charCount', {
                      used: String(dealValidation.noteCount),
                      max: String(DEAL_UPDATE_NOTE_MAX),
                    })}
                  </Text>
                </View>
                <TextInput
                  value={dealNote}
                  onChangeText={handleDealNoteChange}
                  editable={!isReadOnly && !dealSaving && !dealProposing}
                  multiline
                  numberOfLines={3}
                  maxLength={DEAL_UPDATE_NOTE_MAX + 40}
                  placeholder={t('meetings.detail.ecosystemSync.deal.notePlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('meetings.detail.ecosystemSync.deal.noteLabel')}
                  style={[
                    styles.input,
                    {
                      minHeight: 88,
                      textAlignVertical: 'top',
                      borderColor: dealValidation.noteTooLong ? palette.danger : palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
              </View>

              {dealFromVy ? (
                <CheckboxRow
                  label={t('meetings.detail.ecosystemSync.deal.reviewedTick')}
                  checked={dealReviewed}
                  disabled={isReadOnly || dealSaving}
                  onToggle={() => {
                    setDealReviewed((v) => !v);
                    setDealFeedback(null);
                  }}
                />
              ) : null}

              {!dealStatus.orgVisible ? (
                <CheckboxRow
                  label={t('meetings.detail.ecosystemSync.deal.audienceTick')}
                  checked={dealOrgVisibleAck}
                  disabled={isReadOnly || dealSaving}
                  onToggle={() => {
                    setDealOrgVisibleAck((v) => !v);
                    setDealFeedback(null);
                  }}
                />
              ) : null}

              {dealInlineHintKey ? (
                <Body tone={dealValidation.stepTooLong || dealValidation.noteTooLong ? 'danger' : 'muted'}>
                  {t(dealInlineHintKey)}
                </Body>
              ) : dealPreviewKey ? (
                <Body tone="muted">{t(dealPreviewKey)}</Body>
              ) : null}

              {dealFeedback ? (
                <Banner
                  tone={dealFeedback.tone}
                  {...(dealFeedback.tone === 'warn' || dealFeedback.tone === 'danger'
                    ? ALERT_A11Y
                    : {})}
                >
                  <Body
                    tone={
                      dealFeedback.tone === 'danger'
                        ? 'danger'
                        : dealFeedback.tone === 'warn'
                          ? 'warning'
                          : 'normal'
                    }
                  >
                    {dealFeedback.text}
                  </Body>
                </Banner>
              ) : null}

              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={
                    dealSaving
                      ? t('meetings.detail.ecosystemSync.deal.saving')
                      : t('meetings.detail.ecosystemSync.deal.saveButton')
                  }
                  busy={dealSaving}
                  disabled={!dealValidation.canConfirm || isReadOnly}
                  onPress={() => void handleConfirmDealUpdate()}
                />
                {dealStep.length > 0 || dealNote.length > 0 || dealFromVy ? (
                  <SecondaryButton
                    label={t('meetings.detail.ecosystemSync.deal.clearButton')}
                    disabled={dealSaving || dealProposing}
                    onPress={handleClearDealDraft}
                  />
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Section 2: CRM Care Activity Log */}
      {hasCrmTarget ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: palette.border,
            paddingTop: 12,
            gap: 10,
          }}
        >
          <SectionHeading>{t('meetings.detail.ecosystemSync.care.heading')}</SectionHeading>
          <Body tone="muted">
            {t('meetings.detail.ecosystemSync.care.targetLabel', { name: crmTargetDisplay })}
          </Body>

          <SecondaryButton
            label={
              careExpanded
                ? t('meetings.detail.ecosystemSync.care.collapseButton')
                : t('meetings.detail.ecosystemSync.care.expandButton')
            }
            expanded={careExpanded}
            disabled={isReadOnly && !careExpanded}
            onPress={handleToggleCareForm}
          />

          {careExpanded ? (
            <View style={{ gap: 10 }}>
              {linkedPartyLinks.length > 1 ? (
                <View style={{ gap: 6 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('meetings.detail.ecosystemSync.care.partyPickerLabel')}
                  </Text>
                  <View style={styles.actionsRow}>
                    {linkedPartyLinks.map((party) => {
                      const isSelected =
                        selectedCarePartyId !== null
                          ? selectedCarePartyId === party.targetId
                          : !linkedDealLink && linkedPartyLinks[0]?.targetId === party.targetId;
                      return (
                        <ChoiceChip
                          key={party.targetId}
                          label={safeMeetingLinkText(party.displayName, unnamed)}
                          selected={isSelected}
                          disabled={isReadOnly || careSaving}
                          onPress={() => {
                            setSelectedCarePartyId(
                              selectedCarePartyId === party.targetId && linkedDealLink
                                ? null
                                : party.targetId,
                            );
                            setCareFeedback(null);
                          }}
                        />
                      );
                    })}
                  </View>
                </View>
              ) : null}

              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.ecosystemSync.care.channelLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {CRM_ACTIVITY_CHANNELS.map((ch) => (
                    <ChoiceChip
                      key={ch}
                      label={t(channelLabelKey(ch))}
                      selected={careChannel === ch}
                      disabled={isReadOnly || careSaving}
                      onPress={() => {
                        setCareChannel(ch);
                        setCareDirty(true);
                      }}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.ecosystemSync.care.outcomeLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {CRM_ACTIVITY_OUTCOMES.map((out) => (
                    <ChoiceChip
                      key={out}
                      label={t(outcomeLabelKey(out))}
                      selected={careOutcome === out}
                      disabled={isReadOnly || careSaving}
                      onPress={() => {
                        setCareOutcome(out);
                        setCareDirty(true);
                      }}
                    />
                  ))}
                </View>
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.ecosystemSync.care.titleLabel')}
                </Text>
                <TextInput
                  value={careTitle}
                  onChangeText={(next) => {
                    setCareTitle(next);
                    setCareDirty(true);
                    setCareFeedback(null);
                  }}
                  editable={!isReadOnly && !careSaving}
                  maxLength={CRM_ACTIVITY_TITLE_MAX}
                  placeholder={t('meetings.detail.ecosystemSync.care.titlePlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('meetings.detail.ecosystemSync.care.titleLabel')}
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.ecosystemSync.care.summaryLabel')}
                </Text>
                <TextInput
                  value={careSummary}
                  onChangeText={(next) => {
                    setCareSummary(next);
                    setCareDirty(true);
                    setCareFeedback(null);
                  }}
                  editable={!isReadOnly && !careSaving}
                  multiline
                  numberOfLines={4}
                  maxLength={CRM_ACTIVITY_SUMMARY_MAX}
                  placeholder={t('meetings.detail.ecosystemSync.care.summaryPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('meetings.detail.ecosystemSync.care.summaryLabel')}
                  style={[
                    styles.input,
                    {
                      minHeight: 96,
                      textAlignVertical: 'top',
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.ecosystemSync.care.nextStepLabel')}
                </Text>
                <TextInput
                  value={careNextStep}
                  onChangeText={(next) => {
                    setCareNextStep(next);
                    setCareDirty(true);
                    setCareFeedback(null);
                  }}
                  editable={!isReadOnly && !careSaving}
                  maxLength={CRM_ACTIVITY_NEXT_STEP_MAX}
                  placeholder={t('meetings.detail.ecosystemSync.care.nextStepPlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('meetings.detail.ecosystemSync.care.nextStepLabel')}
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
              </View>

              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.ecosystemSync.care.dueLabel')}
                </Text>
                <TextInput
                  value={careNextStepDueOn}
                  onChangeText={(next) => {
                    setCareNextStepDueOn(next);
                    setCareDirty(true);
                    setCareFeedback(null);
                  }}
                  editable={!isReadOnly && !careSaving}
                  maxLength={10}
                  placeholder={t('meetings.detail.ecosystemSync.care.duePlaceholder')}
                  placeholderTextColor={palette.muted}
                  accessibilityLabel={t('meetings.detail.ecosystemSync.care.dueLabel')}
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.background,
                    },
                  ]}
                />
              </View>

              <CheckboxRow
                label={t('meetings.detail.ecosystemSync.care.createTaskTick')}
                checked={careCreateTask}
                disabled={isReadOnly || careSaving}
                onToggle={() => {
                  setCareCreateTask((v) => !v);
                  setCareDirty(true);
                  setCareFeedback(null);
                }}
              />

              {!careOrgVisible ? (
                <CheckboxRow
                  label={t('meetings.detail.ecosystemSync.care.audienceTick')}
                  checked={careOrgVisibleAck}
                  disabled={isReadOnly || careSaving}
                  onToggle={() => {
                    setCareOrgVisibleAck((v) => !v);
                    setCareFeedback(null);
                  }}
                />
              ) : null}

              {!careOrgVisible && !careOrgVisibleAck ? (
                <Body tone="muted">{t('meetings.detail.ecosystemSync.care.needAudience')}</Body>
              ) : null}

              <PrimaryButton
                label={
                  careSaving
                    ? t('meetings.detail.ecosystemSync.care.saving')
                    : t('meetings.detail.ecosystemSync.care.saveButton')
                }
                busy={careSaving}
                disabled={
                  isReadOnly ||
                  careTitle.trim().length === 0 ||
                  (!careOrgVisible && !careOrgVisibleAck)
                }
                onPress={() => void handleSaveCareActivity()}
              />
            </View>
          ) : null}

          {careFeedback ? (
            <Banner
              tone={careFeedback.tone}
              {...(careFeedback.tone === 'warn' || careFeedback.tone === 'danger'
                ? ALERT_A11Y
                : {})}
            >
              <Body
                tone={
                  careFeedback.tone === 'danger'
                    ? 'danger'
                    : careFeedback.tone === 'warn'
                      ? 'warning'
                      : 'normal'
                }
              >
                {careFeedback.text}
              </Body>
            </Banner>
          ) : null}
        </View>
      ) : null}

      {/* Section 3: Sync accepted tasks to linked Project */}
      {linkedProjectLink ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: palette.border,
            paddingTop: 12,
            gap: 10,
          }}
        >
          <SectionHeading>{t('meetings.detail.ecosystemSync.project.heading')}</SectionHeading>
          <Body tone="muted">
            {t('meetings.detail.ecosystemSync.project.targetLabel', { name: projectTargetDisplay })}
          </Body>

          {syncableProjectTasks.length === 0 ? (
            <Body tone="muted">{t('meetings.detail.ecosystemSync.project.empty')}</Body>
          ) : (
            <View style={{ gap: 8 }}>
              {syncableProjectTasks.map((item) => {
                const isSynced = projectSyncedTaskIds.has(item.taskId);
                const isAdding = projectAddingTaskId === item.taskId;
                return (
                  <View
                    key={item.taskId}
                    style={{
                      borderWidth: 1,
                      borderColor: palette.border,
                      borderRadius: 10,
                      padding: 12,
                      backgroundColor: palette.background,
                      gap: 8,
                    }}
                  >
                    <Text style={[styles.cardTitle, { color: palette.text }]}>{item.title}</Text>
                    {item.who || item.whenDate ? (
                      <Body tone="muted">
                        {[item.who, item.whenDate].filter(Boolean).join(' · ')}
                      </Body>
                    ) : null}
                    {isSynced ? (
                      <View style={{ alignSelf: 'flex-start' }}>
                        <Badge
                          tone="success"
                          label={t('meetings.detail.ecosystemSync.project.addedBadge')}
                        />
                      </View>
                    ) : (
                      <SecondaryButton
                        label={
                          isAdding
                            ? t('meetings.detail.ecosystemSync.project.adding')
                            : t('meetings.detail.ecosystemSync.project.addButton')
                        }
                        busy={isAdding}
                        disabled={isReadOnly || projectAddingTaskId !== null}
                        accessibilityLabel={t('meetings.detail.ecosystemSync.project.addA11y', {
                          title: item.title,
                          project: projectTargetDisplay,
                        })}
                        onPress={() => void handleAttachTaskToProject(item.taskId, item.title)}
                      />
                    )}
                  </View>
                );
              })}
            </View>
          )}

          {projectFeedback ? (
            <Banner
              tone={projectFeedback.tone}
              {...(projectFeedback.tone === 'warn' || projectFeedback.tone === 'danger'
                ? ALERT_A11Y
                : {})}
            >
              <Body
                tone={
                  projectFeedback.tone === 'danger'
                    ? 'danger'
                    : projectFeedback.tone === 'warn'
                      ? 'warning'
                      : 'normal'
                }
              >
                {projectFeedback.text}
              </Body>
            </Banner>
          ) : null}
        </View>
      ) : null}

      {/* Section 4: Contextual Quote & Contract Web handoffs */}
      {showHandoffs ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: palette.border,
            paddingTop: 12,
            gap: 10,
          }}
        >
          <SectionHeading>{t('meetings.detail.ecosystemSync.handoff.heading')}</SectionHeading>

          {commercialSignals.quote || commercialSignals.contract ? (
            <View style={styles.actionsRow}>
              {commercialSignals.quote ? (
                <Badge
                  tone="info"
                  label={t('meetings.detail.ecosystemSync.handoff.quoteSignalBadge')}
                />
              ) : null}
              {commercialSignals.contract ? (
                <Badge
                  tone="info"
                  label={t('meetings.detail.ecosystemSync.handoff.contractSignalBadge')}
                />
              ) : null}
            </View>
          ) : null}

          <Body tone="muted">{t('meetings.detail.ecosystemSync.handoff.note')}</Body>

          <View style={styles.actionsRow}>
            {commercialSignals.quote || linkedDealLink ? (
              <SecondaryButton
                label={t('meetings.detail.ecosystemSync.handoff.quoteButton')}
                accessibilityLabel={t('meetings.detail.ecosystemSync.handoff.quoteButtonA11y')}
                disabled={isReadOnly || handoffOpening}
                onPress={() => void handleOpenWebHandoff('quote')}
              />
            ) : null}
            {commercialSignals.contract || linkedDealLink ? (
              <SecondaryButton
                label={t('meetings.detail.ecosystemSync.handoff.contractButton')}
                accessibilityLabel={t('meetings.detail.ecosystemSync.handoff.contractButtonA11y')}
                disabled={isReadOnly || handoffOpening}
                onPress={() => void handleOpenWebHandoff('contract')}
              />
            ) : null}
          </View>

          {handoffFeedback ? (
            <Banner tone={handoffFeedback.tone} {...ALERT_A11Y}>
              <Body tone="danger">{handoffFeedback.text}</Body>
            </Banner>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
