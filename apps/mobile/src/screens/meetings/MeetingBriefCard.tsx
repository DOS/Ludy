// SPDX-License-Identifier: AGPL-3.0-only
// Meeting-Level Pre-Meeting Context Brief card (issue #9756, Refs #4889, Slice 3u):
// Backed by `meetings.brief.facts` (deterministic, zero AI, works 100% with AI off) plus optional
// lazy opt-in Vy 2-3 sentence recap (`meetings.brief.status` + `meetings.brief.write`, completely
// skipped when AI is off). Displays numbered prior series decisions, open items, CRM deals,
// supplier payables/bills, customer receivables/invoices, and eSign contracts/obligations, with
// 1-tap Copy/Share deterministic prep brief (omitting stale Vy recaps and zero raw UUIDs).

import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  LinkButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingBriefFacts,
  loadMeetingBriefStatus,
  writeMeetingBrief,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  briefRunErrorCodeKey,
  buildMeetingBriefLines,
  canViewMeetingBrief,
  digestItemDueDate,
  formatAskEstimateCost,
  formatBriefMoneyDisplay,
  formatIsoDayForLocale,
  formatMeetingBriefPrepPlainText,
  meetingBriefBlockedReason,
  meetingBriefPageFactsKey,
  resolveMeetingBriefItemOwnerLabel,
  safeMeetingErrorKey,
  type MeetingBriefAnswer,
  type MeetingBriefFacts,
  type MeetingBriefLineKind,
  type MeetingBriefStatus,
  type OrgMemberSummary,
} from './model.ts';

export interface MeetingBriefCardProps {
  meetingId: string;
  meetingTitle: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  aiEnabled: boolean;
  orgMembers: readonly OrgMemberSummary[];
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  onOpenMeeting?: (meetingId: string) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

function formatNumberForLocale(value: number, locale: Locale): string {
  try {
    return new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US').format(value);
  } catch {
    return String(value);
  }
}

function formatBriefActionError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (
    (outcome.reason === 'rate-limited' || outcome.reason === 'brief-busy') &&
    typeof outcome.retryAfterSeconds === 'number' &&
    Number.isFinite(outcome.retryAfterSeconds) &&
    outcome.retryAfterSeconds > 0
  ) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(Math.ceil(outcome.retryAfterSeconds)),
    });
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

function FactNumberPill(props: { n: number }) {
  const palette = usePalette();
  return (
    <View
      style={{
        minWidth: 26,
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 6,
        backgroundColor: palette.badgeBg,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text style={{ fontSize: 12, fontWeight: '700', color: palette.badgeText }}>
        {`[${props.n}]`}
      </Text>
    </View>
  );
}

export function MeetingBriefCard(props: MeetingBriefCardProps) {
  const {
    meetingId,
    meetingTitle,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    aiEnabled,
    orgMembers,
    isReadOnly,
    hasLiveDetail,
    accessRevoked,
    sharePort,
    onOpenMeeting,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [vyLoading, setVyLoading] = useState(false);
  const [vyAnswer, setVyAnswer] = useState<MeetingBriefAnswer | null>(null);
  const [vyError, setVyError] = useState<string | null>(null);
  const [copyShareMode, setCopyShareMode] = useState<'copy' | 'share' | null>(null);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const copyShareBusyRef = useRef(false);
  const requestSeqRef = useRef(0);
  const shareSeqRef = useRef(0);
  const sessionEpochRef = useRef(meetingsCache.epoch());
  const scopeRef = useRef(currentScope);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const factsRevokedErrRef = useRef<Error | null>(null);
  const factsNotFoundErrRef = useRef<Error | null>(null);
  const statusRevokedErrRef = useRef<Error | null>(null);
  const statusNotFoundErrRef = useRef<Error | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      copyShareBusyRef.current = false;
      requestSeqRef.current += 1;
      shareSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    sessionEpochRef.current = meetingsCache.epoch();
    actingRef.current = false;
    copyShareBusyRef.current = false;
    requestSeqRef.current += 1;
    shareSeqRef.current += 1;
    factsRevokedErrRef.current = null;
    factsNotFoundErrRef.current = null;
    statusRevokedErrRef.current = null;
    statusNotFoundErrRef.current = null;
    setVyLoading(false);
    setCopyShareMode(null);
    setVyAnswer(null);
    setVyError(null);
    setShareFeedback(null);
  }, [currentScope]);

  useEffect(() => {
    if (!aiEnabled) {
      actingRef.current = false;
      requestSeqRef.current += 1;
      setVyLoading(false);
      setVyAnswer(null);
      setVyError(null);
    }
  }, [aiEnabled]);

  useEffect(() => {
    if (isReadOnly) {
      actingRef.current = false;
      requestSeqRef.current += 1;
      setVyLoading(false);
      setVyAnswer(null);
      setVyError(null);
    }
  }, [isReadOnly]);

  useEffect(() => {
    if (accessRevoked) {
      actingRef.current = false;
      copyShareBusyRef.current = false;
      requestSeqRef.current += 1;
      shareSeqRef.current += 1;
      setVyLoading(false);
      setCopyShareMode(null);
      setVyAnswer(null);
      setVyError(null);
      setShareFeedback(null);
    }
  }, [accessRevoked]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    sessionEpochRef.current = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== sessionEpochRef.current;
      sessionEpochRef.current = curEpoch;
      const sameOnlineTenant =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        userId !== null &&
        bound === userId;
      if (!sameOnlineTenant) {
        actingRef.current = false;
        copyShareBusyRef.current = false;
        requestSeqRef.current += 1;
        shareSeqRef.current += 1;
        if (mountedRef.current) {
          setVyLoading(false);
          setCopyShareMode(null);
          setVyAnswer(null);
          setVyError(null);
          setShareFeedback(null);
        }
      }
    });
  }, [serverUrl, orgSlug, userId]);

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      userId !== null &&
      bound === userId
    );
  }

  function isStillValidCopyShare(activeScope: string, startEpoch: number, seq: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      shareSeqRef.current === seq &&
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      userId !== null &&
      bound === userId
    );
  }

  const eligible = canViewMeetingBrief({ role, accessRevoked });

  const factsQueryKey = useMemo(
    () => ['meetings', 'brief-facts', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const statusQueryKey = useMemo(
    () => ['meetings', 'brief-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const factsQuery = useQuery<MeetingBriefFacts, QueryReasonError>({
    queryKey: factsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      if (signal.aborted || !isSameOnlineTenantEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingBriefFacts(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameOnlineTenantEpoch(startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          accessRevoked,
        },
      );
      if (signal.aborted || !isSameOnlineTenantEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }
      return outcome.value;
    },
    enabled: eligible && !isReadOnly && hasLiveDetail && userId !== null,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const facts = factsQuery.data ?? null;
  const lines = useMemo(() => buildMeetingBriefLines(facts), [facts]);
  const pageKey = useMemo(() => meetingBriefPageFactsKey(facts), [facts]);

  // Lazy opt-in Vy status check: completely skipped when AI is off or when facts are empty.
  const canQueryBriefStatus =
    eligible &&
    !isReadOnly &&
    aiEnabled &&
    userId !== null &&
    facts !== null &&
    !facts.empty &&
    lines.length > 0;

  const statusQuery = useQuery<MeetingBriefStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      if (signal.aborted || !isSameOnlineTenantEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingBriefStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameOnlineTenantEpoch(startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          role,
          aiEnabled,
          accessRevoked,
        },
      );
      if (signal.aborted || !isSameOnlineTenantEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }
      return outcome.value;
    },
    enabled: canQueryBriefStatus,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = factsQuery.error;
    if (!err) {
      factsRevokedErrRef.current = null;
      factsNotFoundErrRef.current = null;
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      factsNotFoundErrRef.current = null;
      if (factsRevokedErrRef.current !== err) {
        factsRevokedErrRef.current = err;
        onScopeRevokedRef.current();
      }
      return;
    }
    factsRevokedErrRef.current = null;
    if (err.reason === 'not-found') {
      if (factsNotFoundErrRef.current !== err) {
        factsNotFoundErrRef.current = err;
        onMeetingNotFoundRef.current();
      }
      return;
    }
    factsNotFoundErrRef.current = null;
  }, [factsQuery.error]);

  useEffect(() => {
    const err = statusQuery.error;
    if (!err) {
      statusRevokedErrRef.current = null;
      statusNotFoundErrRef.current = null;
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      statusNotFoundErrRef.current = null;
      if (statusRevokedErrRef.current !== err) {
        statusRevokedErrRef.current = err;
        onScopeRevokedRef.current();
      }
      return;
    }
    statusRevokedErrRef.current = null;
    if (err.reason === 'not-found') {
      if (statusNotFoundErrRef.current !== err) {
        statusNotFoundErrRef.current = err;
        onMeetingNotFoundRef.current();
      }
      return;
    }
    statusNotFoundErrRef.current = null;
  }, [statusQuery.error]);

  const prepText = useMemo(
    () =>
      facts && !facts.empty
        ? formatMeetingBriefPrepPlainText(facts, {
            locale,
            orgMembers,
            vyAnswer: aiEnabled ? vyAnswer : null,
            meetingTitle,
          })
        : '',
    [facts, locale, orgMembers, aiEnabled, vyAnswer, meetingTitle],
  );

  useEffect(() => {
    setShareFeedback(null);
  }, [prepText]);

  async function handleRunVyBrief() {
    if (!canQueryBriefStatus || actingRef.current || !statusQuery.data?.enabled) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (
      !mountedRef.current ||
      scopeRef.current !== activeScope ||
      !isSameOnlineTenantEpoch(startEpoch)
    ) {
      return;
    }
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setVyLoading(true);
    setVyError(null);
    setVyAnswer((prev) => (prev?.state === 'written' ? prev : null));

    try {
      const outcome = await writeMeetingBrief(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              mountedRef.current &&
              scopeRef.current === activeScope &&
              requestSeqRef.current === seq &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          aiEnabled,
          accessRevoked,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        requestSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
          return;
        }
        setVyError(formatBriefActionError(outcome));
        return;
      }
      if (outcome.value.state === 'failed') {
        if (vyAnswer?.state === 'written') {
          setVyError(t(briefRunErrorCodeKey(outcome.value.errorCode)));
        } else {
          setVyAnswer(outcome.value);
        }
        return;
      }
      setVyAnswer(outcome.value);
    } catch {
      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        requestSeqRef.current === seq &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        setVyError(t(safeMeetingErrorKey('network')));
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        if (mountedRef.current) {
          setVyLoading(false);
        }
      }
    }
  }

  async function handleCopyPrep() {
    if (!eligible || !prepText || copyShareBusyRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const cur = session.state();
    const bound = session.boundUserId();
    if (
      !mountedRef.current ||
      scopeRef.current !== activeScope ||
      cur.status !== 'active' ||
      cur.serverUrl !== serverUrl ||
      cur.orgSlug !== orgSlug ||
      userId === null ||
      bound !== userId
    ) {
      return;
    }
    const seq = ++shareSeqRef.current;
    copyShareBusyRef.current = true;
    setCopyShareMode('copy');
    setShareFeedback(null);

    try {
      const ok = await sharePort.copyText(prepText);
      if (!isStillValidCopyShare(activeScope, startEpoch, seq)) return;
      setShareFeedback(
        ok
          ? { tone: 'info', text: t('meetings.detail.brief.copiedPrep') }
          : { tone: 'danger', text: t('meetings.detail.brief.copyPrepFailed') },
      );
    } catch {
      if (isStillValidCopyShare(activeScope, startEpoch, seq)) {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.brief.copyPrepFailed') });
      }
    } finally {
      if (scopeRef.current === activeScope && shareSeqRef.current === seq) {
        copyShareBusyRef.current = false;
        if (mountedRef.current) {
          setCopyShareMode(null);
        }
      }
    }
  }

  async function handleSharePrep() {
    if (!eligible || !prepText || copyShareBusyRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const cur = session.state();
    const bound = session.boundUserId();
    if (
      !mountedRef.current ||
      scopeRef.current !== activeScope ||
      cur.status !== 'active' ||
      cur.serverUrl !== serverUrl ||
      cur.orgSlug !== orgSlug ||
      userId === null ||
      bound !== userId
    ) {
      return;
    }
    const seq = ++shareSeqRef.current;
    copyShareBusyRef.current = true;
    setCopyShareMode('share');
    setShareFeedback(null);

    try {
      const outcome = await sharePort.shareText({
        title: meetingTitle || t('meetings.detail.brief.title'),
        message: prepText,
      });
      if (!isStillValidCopyShare(activeScope, startEpoch, seq)) return;
      if (outcome === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.detail.brief.sharedPrep') });
        return;
      }
      if (outcome === 'dismissed') {
        setShareFeedback(null);
        return;
      }
      const ok = await sharePort.copyText(prepText);
      if (!isStillValidCopyShare(activeScope, startEpoch, seq)) return;
      setShareFeedback(
        ok
          ? { tone: 'info', text: t('meetings.detail.brief.copiedPrep') }
          : { tone: 'danger', text: t('meetings.detail.brief.copyPrepFailed') },
      );
    } catch {
      if (isStillValidCopyShare(activeScope, startEpoch, seq)) {
        setShareFeedback({ tone: 'danger', text: t('meetings.detail.brief.copyPrepFailed') });
      }
    } finally {
      if (scopeRef.current === activeScope && shareSeqRef.current === seq) {
        copyShareBusyRef.current = false;
        if (mountedRef.current) {
          setCopyShareMode(null);
        }
      }
    }
  }

  // No fact, no card (matches web MeetingBrief behavior).
  if (!eligible || !facts || facts.empty || lines.length === 0) {
    return null;
  }

  const ofKind = (kind: MeetingBriefLineKind) => lines.filter((line) => line.kind === kind);
  const decisionLines = ofKind('decision');
  const itemLines = ofKind('item');
  const dealLines = ofKind('deal');
  const supplierPayable = ofKind('supplier_payable');
  const supplierBills = ofKind('supplier_bill');
  const hasSupplier =
    facts.supplier !== null && (supplierPayable.length > 0 || supplierBills.length > 0);
  const receivableOpen = ofKind('customer_receivable');
  const receivableInvoices = ofKind('customer_invoice');
  const hasReceivable =
    facts.receivable !== null && (receivableOpen.length > 0 || receivableInvoices.length > 0);
  const signContracts = ofKind('sign_contract');
  const signObligations = ofKind('sign_obligation');
  const hasSign =
    facts.sign !== null && (signContracts.length > 0 || signObligations.length > 0);

  const briefStatus = aiEnabled ? statusQuery.data ?? null : null;
  const blocked = meetingBriefBlockedReason(briefStatus, aiEnabled);
  const estimate = briefStatus?.estimate ?? null;
  const estimateTokens = estimate ? estimate.inputTokens + estimate.outputTokens : null;
  const formattedCost = estimate ? formatAskEstimateCost(estimate.cost, locale) : null;
  const isVyStale =
    vyAnswer !== null &&
    vyAnswer.state === 'written' &&
    vyAnswer.factsKey !== undefined &&
    vyAnswer.factsKey !== pageKey;

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 12 },
      ]}
    >
      <View style={{ gap: 4 }}>
        <SectionHeading>{t('meetings.detail.brief.title')}</SectionHeading>
        {facts.previous ? (
          <View style={{ gap: 4 }}>
            <Body tone="muted">
              {t('meetings.detail.brief.from', {
                title: facts.previous.title,
                date: formatIsoDayForLocale(facts.previous.startedAt, locale),
              })}
            </Body>
            {onOpenMeeting ? (
              <View style={{ alignSelf: 'flex-start' }}>
                <LinkButton
                  label={t('meetings.detail.brief.openPrevious')}
                  onPress={() => {
                    const prevId = facts.previous?.meetingId;
                    if (prevId) onOpenMeeting(prevId);
                  }}
                />
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      {decisionLines.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.brief.decisions')}
          </Text>
          {decisionLines.map((line, idx) => {
            const text = facts.decisions[idx];
            if (!text) return null;
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} />
                <View style={{ flex: 1 }}>
                  <Body>{text}</Body>
                </View>
              </View>
            );
          })}
          {facts.omitted && facts.omitted.decisions > 0 ? (
            <Body tone="muted">
              {t('meetings.detail.brief.moreDecisions', {
                count: String(facts.omitted.decisions),
              })}
            </Body>
          ) : null}
        </View>
      ) : null}

      {itemLines.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.brief.items')}
          </Text>
          {itemLines.map((line, idx) => {
            const item = facts.items[idx];
            if (!item) return null;
            const owner = resolveMeetingBriefItemOwnerLabel(item, orgMembers);
            const due = digestItemDueDate(item);
            const taskLabel =
              item.assigned && item.taskStatus !== null
                ? t(
                    `meetings.detail.brief.taskStatus.${item.taskStatus}` as
                      | 'meetings.detail.brief.taskStatus.todo'
                      | 'meetings.detail.brief.taskStatus.in_progress'
                      | 'meetings.detail.brief.taskStatus.waiting'
                      | 'meetings.detail.brief.taskStatus.in_review',
                  )
                : !item.assigned
                  ? t('meetings.detail.brief.unassigned')
                  : null;
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Body>{item.title}</Body>
                  <View style={styles.actionsRow}>
                    {owner !== '' ? <Badge label={owner} tone="info" /> : null}
                    {taskLabel ? <Badge label={taskLabel} tone="info" /> : null}
                    {due !== null ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.dueOn', {
                          date: formatIsoDayForLocale(due, locale),
                        })}
                      </Body>
                    ) : null}
                  </View>
                </View>
              </View>
            );
          })}
          {facts.omitted && facts.omitted.items > 0 ? (
            <Body tone="muted">
              {t('meetings.detail.brief.moreItems', {
                count: String(facts.omitted.items),
              })}
            </Body>
          ) : null}
        </View>
      ) : null}

      {dealLines.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {facts.customer
              ? t('meetings.detail.brief.deals', { name: facts.customer.name })
              : t('meetings.detail.brief.dealsNoName')}
          </Text>
          {dealLines.map((line, idx) => {
            const deal = facts.deals[idx];
            if (!deal) return null;
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {deal.title}
                  </Text>
                  <View style={styles.actionsRow}>
                    {deal.stage !== '' ? <Badge label={deal.stage} tone="info" /> : null}
                    {deal.amount !== null ? (
                      <Body>{formatBriefMoneyDisplay(deal.amount, 'VND')}</Body>
                    ) : null}
                    {deal.expectedClose !== null ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.closeOn', {
                          date: formatIsoDayForLocale(deal.expectedClose, locale),
                        })}
                      </Body>
                    ) : null}
                  </View>
                </View>
              </View>
            );
          })}
          {facts.omitted?.moreDeals ? (
            <Body tone="muted">{t('meetings.detail.brief.moreDeals')}</Body>
          ) : null}
        </View>
      ) : null}

      {hasSupplier && facts.supplier ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {facts.customer
              ? t('meetings.detail.brief.supplier', { name: facts.customer.name })
              : t('meetings.detail.brief.supplierNoName')}
          </Text>
          {facts.supplier.payableCount === 0 ? (
            <Body tone="muted">{t('meetings.detail.brief.supplierNoPayable')}</Body>
          ) : null}
          {supplierPayable[0] ? (
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
              <FactNumberPill n={supplierPayable[0].n} />
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.brief.supplierPayable', {
                    totals: facts.supplier.payableTotals
                      .map((total) => formatBriefMoneyDisplay(total.amount, total.currency))
                      .join(', '),
                    count: String(facts.supplier.payableCount),
                  })}
                </Text>
                <View style={styles.actionsRow}>
                  {facts.supplier.omittedCurrencyCount > 0 ? (
                    <Badge
                      label={t('meetings.detail.brief.supplierOmittedCurrencies', {
                        count: String(facts.supplier.omittedCurrencyCount),
                      })}
                      tone="info"
                    />
                  ) : null}
                  {facts.supplier.oldestPayableDate !== null ? (
                    <Body tone="muted">
                      {t('meetings.detail.brief.supplierSince', {
                        date: formatIsoDayForLocale(facts.supplier.oldestPayableDate, locale),
                      })}
                    </Body>
                  ) : null}
                </View>
              </View>
            </View>
          ) : null}
          {supplierBills.map((line, idx) => {
            const bill = facts.supplier?.recentBills[idx];
            if (!bill) return null;
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {bill.number !== '' ? bill.number : t('meetings.detail.brief.supplierBillNoNumber')}
                  </Text>
                  <View style={styles.actionsRow}>
                    <Body tone="muted">{formatIsoDayForLocale(bill.date, locale)}</Body>
                    <Body>{formatBriefMoneyDisplay(bill.total, bill.currency)}</Body>
                    <Badge
                      label={
                        bill.paid
                          ? t('meetings.detail.brief.billPaid')
                          : t('meetings.detail.brief.billUnpaid')
                      }
                      tone={bill.paid ? 'success' : 'info'}
                    />
                  </View>
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      {hasReceivable && facts.receivable ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {facts.customer
              ? t('meetings.detail.brief.receivable', { name: facts.customer.name })
              : t('meetings.detail.brief.receivableNoName')}
          </Text>
          {facts.receivable.openCount === 0 ? (
            <Body tone="muted">
              {facts.receivable.lastPaidDate !== null
                ? `${t('meetings.detail.brief.receivableNoOpen')} (${t('meetings.detail.brief.receivableLastPaid', {
                    date: formatIsoDayForLocale(facts.receivable.lastPaidDate, locale),
                  })})`
                : t('meetings.detail.brief.receivableNoOpen')}
            </Body>
          ) : null}
          {receivableOpen[0] ? (
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
              <FactNumberPill n={receivableOpen[0].n} />
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.brief.receivableOpen', {
                    totals: facts.receivable.openTotals
                      .map((total) => formatBriefMoneyDisplay(total.amount, total.currency))
                      .join(', '),
                    count: String(facts.receivable.openCount),
                  })}
                </Text>
                <View style={styles.actionsRow}>
                  {facts.receivable.omittedCurrencyCount > 0 ? (
                    <Badge
                      label={t('meetings.detail.brief.receivableOmittedCurrencies', {
                        count: String(facts.receivable.omittedCurrencyCount),
                      })}
                      tone="info"
                    />
                  ) : null}
                  {facts.receivable.overdueCount > 0 && facts.receivable.overdueTotals.length > 0 ? (
                    <Badge
                      label={t('meetings.detail.brief.receivableOverdue', {
                        count: String(facts.receivable.overdueCount),
                        totals: facts.receivable.overdueTotals
                          .map((total) => formatBriefMoneyDisplay(total.amount, total.currency))
                          .join(', '),
                      })}
                      tone="warn"
                    />
                  ) : null}
                  {facts.receivable.oldestOverdueDate !== null ? (
                    <Body tone="muted">
                      {t('meetings.detail.brief.receivableOldestOverdue', {
                        date: formatIsoDayForLocale(facts.receivable.oldestOverdueDate, locale),
                      })}
                    </Body>
                  ) : null}
                  {facts.receivable.lastPaidDate !== null ? (
                    <Body tone="muted">
                      {t('meetings.detail.brief.receivableLastPaid', {
                        date: formatIsoDayForLocale(facts.receivable.lastPaidDate, locale),
                      })}
                    </Body>
                  ) : null}
                </View>
              </View>
            </View>
          ) : null}
          {receivableInvoices.map((line, idx) => {
            const inv = facts.receivable?.recentInvoices[idx];
            if (!inv) return null;
            const statusTone =
              inv.status === 'paid' ? 'success' : inv.status === 'overdue' ? 'warn' : 'info';
            const statusLabel =
              inv.status === 'paid'
                ? t('meetings.detail.brief.invoicePaid')
                : inv.status === 'overdue'
                  ? t('meetings.detail.brief.invoiceOverdue')
                  : t('meetings.detail.brief.invoiceOpen');
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {inv.number !== ''
                      ? inv.number
                      : t('meetings.detail.brief.receivableInvoiceNoNumber')}
                  </Text>
                  <View style={styles.actionsRow}>
                    <Body>{formatBriefMoneyDisplay(inv.total, inv.currency)}</Body>
                    <Body tone="muted">
                      {t('meetings.detail.brief.receivableDueOn', {
                        date: formatIsoDayForLocale(inv.dueOn, locale),
                      })}
                    </Body>
                    <Badge label={statusLabel} tone={statusTone} />
                  </View>
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      {hasSign && facts.sign ? (
        <View style={{ gap: 6 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {facts.customer
              ? t('meetings.detail.brief.sign', { name: facts.customer.name })
              : t('meetings.detail.brief.signNoName')}
          </Text>
          {signContracts.map((line, idx) => {
            const contract = facts.sign?.contracts[idx];
            if (!contract) return null;
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {contract.title}
                  </Text>
                  <View style={styles.actionsRow}>
                    <Badge
                      label={t(
                        `meetings.detail.brief.signStatus.${contract.status}` as
                          | 'meetings.detail.brief.signStatus.sent'
                          | 'meetings.detail.brief.signStatus.in_progress'
                          | 'meetings.detail.brief.signStatus.completed',
                      )}
                      tone={contract.status === 'completed' ? 'success' : 'info'}
                    />
                    <Body tone="muted">
                      {t('meetings.detail.brief.signProgress', {
                        signed: String(contract.signedCount),
                        total: String(contract.signerCount),
                      })}
                    </Body>
                    {contract.expiresAt !== null && contract.status !== 'completed' ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.signExpires', {
                          date: formatIsoDayForLocale(contract.expiresAt, locale),
                        })}
                      </Body>
                    ) : null}
                    {contract.completedAt !== null && contract.status === 'completed' ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.signCompleted', {
                          date: formatIsoDayForLocale(contract.completedAt, locale),
                        })}
                      </Body>
                    ) : null}
                  </View>
                </View>
              </View>
            );
          })}
          {signObligations.map((line, idx) => {
            const obl = facts.sign?.obligations[idx];
            if (!obl) return null;
            return (
              <View key={line.n} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <FactNumberPill n={line.n} />
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                    {obl.title}
                  </Text>
                  <View style={styles.actionsRow}>
                    {obl.contractValue !== null ? (
                      <Body>{formatBriefMoneyDisplay(obl.contractValue, obl.currency)}</Body>
                    ) : null}
                    {obl.expiryDate !== null ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.signObligationExpiry', {
                          date: formatIsoDayForLocale(obl.expiryDate, locale),
                        })}
                      </Body>
                    ) : null}
                    {obl.renewalNoticeDate !== null ? (
                      <Body tone="muted">
                        {t('meetings.detail.brief.signObligationNotice', {
                          date: formatIsoDayForLocale(obl.renewalNoticeDate, locale),
                        })}
                      </Body>
                    ) : null}
                    {obl.autoRenew ? (
                      <Badge label={t('meetings.detail.brief.signAutoRenew')} tone="info" />
                    ) : null}
                    {obl.pendingCount > 0 ? (
                      <Badge
                        label={
                          obl.overdueCount > 0
                            ? `${t('meetings.detail.brief.signObligationPending', {
                                count: String(obl.pendingCount),
                              })} (${t('meetings.detail.brief.signObligationOverdue', {
                                count: String(obl.overdueCount),
                              })})`
                            : t('meetings.detail.brief.signObligationPending', {
                                count: String(obl.pendingCount),
                              })
                        }
                        tone={obl.overdueCount > 0 ? 'warn' : 'info'}
                      />
                    ) : null}
                  </View>
                  {obl.pendingItems.map((item) => (
                    <Body key={item.id} tone="muted">
                      {item.dueDate !== null
                        ? `- ${item.title} (${t('meetings.detail.brief.signObligationDue', {
                            date: formatIsoDayForLocale(item.dueDate, locale),
                          })})`
                        : `- ${item.title}`}
                    </Body>
                  ))}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      {prepText !== '' ? (
        <View style={{ gap: 8 }}>
          <View style={styles.actionsRow}>
            <SecondaryButton
              label={t('meetings.detail.brief.copyPrep')}
              busy={copyShareMode === 'copy'}
              disabled={copyShareMode !== null}
              onPress={() => void handleCopyPrep()}
            />
            <SecondaryButton
              label={t('meetings.detail.brief.sharePrep')}
              busy={copyShareMode === 'share'}
              disabled={copyShareMode !== null}
              onPress={() => void handleSharePrep()}
            />
          </View>
          {shareFeedback ? (
            <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
              <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                {shareFeedback.text}
              </Body>
            </Banner>
          ) : null}
        </View>
      ) : null}

      {aiEnabled && !isReadOnly && briefStatus !== null && blocked !== 'off' ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: palette.border,
            paddingTop: 10,
            gap: 8,
          }}
        >
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.brief.vyHeading')}
          </Text>

          {blocked !== null ? (
            <Body tone="muted">
              {blocked === 'forbidden'
                ? t('meetings.detail.brief.vyBlocked.forbidden')
                : blocked === 'paused'
                  ? t('meetings.detail.brief.vyBlocked.paused')
                  : t('meetings.detail.brief.vyBlocked.budget')}
            </Body>
          ) : (
            <View style={{ gap: 8 }}>
              <View style={{ alignSelf: 'flex-start' }}>
                <SecondaryButton
                  label={
                    vyLoading
                      ? t('meetings.detail.brief.vyRunning')
                      : vyAnswer
                        ? t('meetings.detail.brief.vyRetry')
                        : t('meetings.detail.brief.vySubmit')
                  }
                  busy={vyLoading}
                  disabled={vyLoading}
                  onPress={() => void handleRunVyBrief()}
                />
              </View>

              {estimateTokens !== null ? (
                <Body tone="muted">
                  {formattedCost
                    ? t('meetings.detail.brief.vyEstimateCost', {
                        tokens: formatNumberForLocale(estimateTokens, locale),
                        cost: formattedCost,
                      })
                    : t('meetings.detail.brief.vyEstimateTokens', {
                        tokens: formatNumberForLocale(estimateTokens, locale),
                      })}
                </Body>
              ) : null}

              {vyLoading ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <ActivityIndicator color={palette.primary} />
                  <Body tone="muted">{t('meetings.detail.brief.vyRunning')}</Body>
                </View>
              ) : null}

              {vyError ? (
                <Banner tone="danger">
                  <Body tone="danger">{vyError}</Body>
                </Banner>
              ) : null}

              {!vyLoading && !vyError && vyAnswer?.state === 'failed' ? (
                <Banner tone="danger">
                  <Body tone="danger">{t(briefRunErrorCodeKey(vyAnswer.errorCode))}</Body>
                </Banner>
              ) : null}

              {!vyLoading && vyAnswer?.state === 'none' ? (
                <Body tone="muted">{t('meetings.detail.brief.vyNone')}</Body>
              ) : null}

              {vyAnswer?.state === 'written' ? (
                <View
                  style={{
                    borderWidth: 1,
                    borderColor: palette.border,
                    borderRadius: 10,
                    padding: 10,
                    backgroundColor: palette.background,
                    gap: 8,
                  }}
                >
                  <View style={styles.row}>
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                      {t('meetings.detail.brief.vyAnswerTitle')}
                    </Text>
                    <Badge label={t('meetings.detail.brief.vyDraftBadge')} tone="warn" />
                  </View>

                  {vyAnswer.sentences.map((sentence, idx) => (
                    <View key={`brief-sent-${idx}`} style={{ gap: 2 }}>
                      <Body>{sentence.text}</Body>
                      <Body tone="muted">
                        {t('meetings.detail.brief.vyCites', {
                          numbers: sentence.facts.join(', '),
                        })}
                      </Body>
                    </View>
                  ))}

                  {vyAnswer.dropped > 0 ? (
                    <Body tone="muted">
                      {t('meetings.detail.brief.vyDropped', {
                        count: String(vyAnswer.dropped),
                      })}
                    </Body>
                  ) : null}

                  {isVyStale ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.detail.brief.vyStale')}</Body>
                    </Banner>
                  ) : null}

                  <Body tone="muted">{t('meetings.detail.brief.vyPrivate')}</Body>
                </View>
              ) : null}
            </View>
          )}
        </View>
      ) : null}
    </View>
  );
}
