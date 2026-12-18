// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Owner/HR Action Feed (12 categories, 6 bucket chips, weekly brief, safe in-app routing)
// and Executive HR Pulse (6m/12m KPIs, department breakdown, zero-PII Ly executive digest) (issue #9663).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  FlatList,
  RefreshControl,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadHrOpsActionFeed,
  loadHrOpsExecutiveDashboard,
  requestHrOpsExecutiveDigest,
} from './ops-pulse-actions.ts';
import {
  actionFeedBucketBadgeMessageKey,
  actionFeedBucketFilterMessageKey,
  actionFeedItemTitleKey,
  actionFeedSeverityMessageKey,
  actionFeedSeverityTone,
  buildDeterministicExecutiveDigest,
  canOpenHrOpsSubTab,
  countForActionFeedBucket,
  executiveDigestAiReasonMessageKey,
  executiveDigestAiReasonTone,
  executiveRunStatusMessageKey,
  executiveRunStatusTone,
  filterActionFeedItems,
  formatActionFeedBriefBullet,
  formatActionFeedDaysHint,
  formatExecutiveDecimal,
  formatExecutivePct,
  formatExecutiveVnd,
  HR_ACTION_FEED_FILTER_BUCKETS,
  HR_ACTION_FEED_WINDOW_DEFAULT,
  HR_ACTION_FEED_WINDOW_PRESETS,
  HR_EXECUTIVE_WINDOW_MONTHS,
  hrOpsActionFeedQueryKey,
  hrOpsActionFeedScopeKey,
  hrOpsExecutiveQueryKey,
  hrOpsExecutiveScopeKey,
  opsPulseFailureMessageKey,
  resolveActionFeedNavigation,
  type HrActionFeedFilterBucket,
  type HrActionFeedItem,
  type HrActionFeedResult,
  type HrExecutiveDashboardResult,
  type HrExecutiveDepartmentSummary,
  type HrExecutiveDigestResult,
  type HrExecutiveWindowMonths,
  type OpsPulseFailureReason,
} from './ops-pulse-model.ts';

export interface HrOpsPulseSectionProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  canOpenTeam: boolean;
  isActive: boolean;
  isReadOnly: boolean;
  headerContent?: ReactNode;
  onNavigateHrTab?: (tab: 'team') => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

function RowSeparator() {
  return <View style={{ height: 10 }} />;
}

interface ActionFeedCardProps {
  item: HrActionFeedItem;
  locale: Locale;
  canOpenTeam: boolean;
  onNavigateHrTab?: (tab: 'team') => void;
}

const ActionFeedCard = memo(function ActionFeedCard(props: ActionFeedCardProps) {
  const { item, locale, canOpenTeam, onNavigateHrTab } = props;
  const palette = usePalette();
  const daysHint = formatActionFeedDaysHint(item.daysRemaining, t);
  const navTarget = resolveActionFeedNavigation(item, { canOpenTeam });
  const dueParts = [
    item.dueDate ? t('hr.ops.feed.dueDate', { date: formatDateShort(item.dueDate, locale) }) : null,
    daysHint,
  ].filter((part): part is string => Boolean(part));

  return (
    <View
      style={[
        styles.card,
        {
          borderColor: item.severity === 'critical' ? palette.danger : palette.border,
          backgroundColor: palette.surface,
          gap: 8,
        },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
          {t(actionFeedItemTitleKey(item.id))}
        </Text>
        <Badge
          tone={actionFeedSeverityTone(item.severity)}
          label={t(actionFeedSeverityMessageKey(item.severity))}
        />
      </View>

      <View style={styles.actionsRow}>
        <Badge tone="info" label={t(actionFeedBucketBadgeMessageKey(item.bucket))} />
        <Badge
          tone="info"
          label={t('hr.ops.feed.itemCount', { count: String(item.count) })}
        />
        {navTarget.kind === 'web-only' ? (
          <Badge tone="info" label={t('hr.ops.feed.guidance.webOnlyBadge')} />
        ) : null}
      </View>

      {dueParts.length > 0 ? (
        <Text style={[styles.meta, { color: palette.muted }]}>{dueParts.join(' · ')}</Text>
      ) : null}

      {navTarget.kind === 'in-app' && onNavigateHrTab ? (
        <SecondaryButton
          label={t(navTarget.buttonLabelKey)}
          onPress={() => onNavigateHrTab(navTarget.targetTab)}
        />
      ) : (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t(
            navTarget.kind === 'web-only'
              ? navTarget.guidanceKey
              : 'hr.ops.feed.guidance.general',
          )}
        </Text>
      )}
    </View>
  );
});

const DepartmentPulseCard = memo(function DepartmentPulseCard(props: {
  dept: HrExecutiveDepartmentSummary;
  months: HrExecutiveWindowMonths;
  locale: Locale;
}) {
  const { dept, months, locale } = props;
  const palette = usePalette();
  const deptName =
    dept.departmentId === null ? t('hr.ops.exec.departments.unassigned') : dept.departmentName;

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
      ]}
    >
      <View style={styles.row}>
        <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>{deptName}</Text>
        <Badge
          tone="info"
          label={t('hr.ops.exec.departments.headcountBadge', {
            count: String(dept.activeHeadcount),
          })}
        />
      </View>

      <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
        {t('hr.ops.exec.departments.latestCost', {
          amount: formatExecutiveVnd(dept.latestEmployerCost, locale),
        })}
      </Text>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('hr.ops.exec.departments.latestGrossNet', {
          gross: formatExecutiveVnd(dept.latestGross, locale),
          net: formatExecutiveVnd(dept.latestNet, locale),
        })}
      </Text>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('hr.ops.exec.departments.windowCost', {
          months: String(months),
          employer: formatExecutiveVnd(dept.windowEmployerCost, locale),
          gross: formatExecutiveVnd(dept.windowGross, locale),
        })}
      </Text>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('hr.ops.exec.departments.windowActivity', {
          hours: formatExecutiveDecimal(dept.windowOvertimeHours, locale),
          hires: String(dept.windowNewHires),
          leavers: String(dept.windowLeavers),
        })}
      </Text>
    </View>
  );
});

export function HrOpsPulseSection(props: HrOpsPulseSectionProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    canOpenTeam,
    isActive,
    isReadOnly,
    headerContent,
    onNavigateHrTab,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const canAccessOps = canOpenHrOpsSubTab(role);

  const [windowDays, setWindowDays] = useState<number>(HR_ACTION_FEED_WINDOW_DEFAULT);
  const [bucketFilter, setBucketFilter] = useState<HrActionFeedFilterBucket>('total');
  const [months, setMonths] = useState<HrExecutiveWindowMonths>(6);
  const [opsForbidden, setOpsForbidden] = useState(false);

  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);

  const [digestBusy, setDigestBusy] = useState(false);
  const [digestError, setDigestError] = useState<string | null>(null);
  const [digestNeedsMfa, setDigestNeedsMfa] = useState(false);
  const [digestState, setDigestState] = useState<{
    scopeKey: string;
    dataUpdatedAt: number;
    data: HrExecutiveDigestResult;
  } | null>(null);

  const mountedRef = useRef(true);
  const digestReqRef = useRef(0);
  const revokedNotifiedRef = useRef<string | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  const digestScopeKey = `${currentScope}:${months}:${locale}`;
  const digestScopeRef = useRef(digestScopeKey);
  digestScopeRef.current = digestScopeKey;

  const notifyScopeRevokedOnce = useCallback(
    (reason: 'module-disabled' | 'auth') => {
      const token = `${scopeRef.current}:${reason}`;
      if (revokedNotifiedRef.current === token) return;
      revokedNotifiedRef.current = token;
      onScopeRevoked?.(reason);
    },
    [onScopeRevoked],
  );

  const isTenantScopeCurrent = useCallback((): boolean => {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (!userId || bound === null || bound === userId)
    );
  }, [serverUrl, orgSlug, userId]);

  const isScopeActive = useCallback(
    (expectedScope: string): boolean => {
      return mountedRef.current && scopeRef.current === expectedScope && isTenantScopeCurrent();
    },
    [isTenantScopeCurrent],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    digestReqRef.current += 1;
    revokedNotifiedRef.current = null;
    setWindowDays(HR_ACTION_FEED_WINDOW_DEFAULT);
    setBucketFilter('total');
    setMonths(6);
    setOpsForbidden(false);
    setVerifyingMfa(false);
    setMfaFeedback(null);
    setDigestBusy(false);
    setDigestError(null);
    setDigestNeedsMfa(false);
    setDigestState(null);
  }, [serverUrl, orgSlug, userId]);

  useEffect(() => {
    if (!opsForbidden) return;
    digestReqRef.current += 1;
    setDigestBusy(false);
    setDigestState(null);
    setDigestNeedsMfa(false);
    void qc.cancelQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
    void qc.cancelQueries({ queryKey: hrOpsExecutiveScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
    qc.removeQueries({ queryKey: hrOpsExecutiveScopeKey(serverUrl, orgSlug) });
  }, [opsForbidden, qc, serverUrl, orgSlug]);

  useEffect(() => {
    digestReqRef.current += 1;
    setDigestBusy(false);
    setDigestError(null);
    setDigestNeedsMfa(false);
    setDigestState(null);
  }, [months, locale]);

  const actionFeedQueryKey = useMemo(
    () => hrOpsActionFeedQueryKey(serverUrl, orgSlug, userId, windowDays),
    [serverUrl, orgSlug, userId, windowDays],
  );

  const actionFeedQuery = useQuery<
    HrActionFeedResult,
    Error & { reason?: OpsPulseFailureReason }
  >({
    queryKey: actionFeedQueryKey,
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrOpsActionFeed(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { windowDays },
      );

      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
        } else if (outcome.reason === 'forbidden' && isScopeActive(callScope)) {
          setOpsForbidden(true);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }

      if (!canOpenHrOpsSubTab(outcome.value.callerRole)) {
        if (isScopeActive(callScope)) {
          setOpsForbidden(true);
        }
        throw Object.assign(new Error('forbidden'), { reason: 'forbidden' as const });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && canAccessOps && !opsForbidden,
    retry: false,
    staleTime: 30_000,
  });

  const executiveQueryKey = useMemo(
    () => hrOpsExecutiveQueryKey(serverUrl, orgSlug, userId, months),
    [serverUrl, orgSlug, userId, months],
  );

  const executiveQuery = useQuery<
    HrExecutiveDashboardResult,
    Error & { reason?: OpsPulseFailureReason }
  >({
    queryKey: executiveQueryKey,
    queryFn: async ({ signal }) => {
      const callScope = scopeRef.current;
      const outcome = await loadHrOpsExecutiveDashboard(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { months },
      );

      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
        } else if (outcome.reason === 'forbidden' && isScopeActive(callScope)) {
          setOpsForbidden(true);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && canAccessOps && !opsForbidden,
    retry: false,
    staleTime: 30_000,
  });

  const isStaleFeedError =
    actionFeedQuery.isError && actionFeedQuery.error.message === 'stale-session';
  const feedErrorReason =
    actionFeedQuery.isError && !isStaleFeedError ? (actionFeedQuery.error.reason ?? 'refused') : null;

  const isStaleExecError =
    executiveQuery.isError && executiveQuery.error.message === 'stale-session';
  const execErrorReason =
    executiveQuery.isError && !isStaleExecError ? (executiveQuery.error.reason ?? 'refused') : null;

  const accessDeniedReason: 'forbidden' | 'auth' | 'module-disabled' | null =
    !canAccessOps || opsForbidden
      ? 'forbidden'
      : ([feedErrorReason, execErrorReason].find(
          (reason): reason is 'forbidden' | 'auth' | 'module-disabled' =>
            reason === 'forbidden' || reason === 'auth' || reason === 'module-disabled',
        ) ?? null);
  const isAccessDenied = accessDeniedReason !== null;

  const feedData = isAccessDenied ? null : (actionFeedQuery.data ?? null);
  const execData = isAccessDenied ? null : (executiveQuery.data ?? null);

  const needsMfa =
    !isAccessDenied &&
    (feedErrorReason === 'kernel-step-up' || execErrorReason === 'kernel-step-up');

  const filteredFeedItems = useMemo(() => {
    if (!feedData) return [];
    return filterActionFeedItems(feedData.items, bucketFilter);
  }, [feedData, bucketFilter]);

  const visibleDigest =
    !isAccessDenied &&
    digestState &&
    digestState.scopeKey === digestScopeKey &&
    digestState.dataUpdatedAt === executiveQuery.dataUpdatedAt
      ? digestState.data
      : null;

  const handleRefresh = useCallback(() => {
    if (isReadOnly || !canAccessOps || opsForbidden) return;
    setMfaFeedback(null);
    setDigestError(null);
    setDigestNeedsMfa(false);
    void actionFeedQuery.refetch();
    void executiveQuery.refetch();
  }, [isReadOnly, canAccessOps, opsForbidden, actionFeedQuery.refetch, executiveQuery.refetch]);

  const handleVerifyMfa = useCallback(async () => {
    if (isReadOnly || verifyingMfa || !canAccessOps || opsForbidden) return;
    const callScope = scopeRef.current;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const mfa = await session.stepUpMfa();
      if (!isScopeActive(callScope)) return;
      if (!mfa.ok) {
        setMfaFeedback(
          mfa.reason === 'cancelled'
            ? t('stepUp.mfaCancelled')
            : mfa.reason === 'account-mismatch'
              ? t('stepUp.accountMismatch')
              : t('stepUp.mfaFailed'),
        );
        return;
      }
      setDigestNeedsMfa(false);
      await qc.invalidateQueries({ queryKey: hrOpsActionFeedScopeKey(serverUrl, orgSlug) });
      await qc.invalidateQueries({ queryKey: hrOpsExecutiveScopeKey(serverUrl, orgSlug) });
    } finally {
      if (mountedRef.current && scopeRef.current === callScope) {
        setVerifyingMfa(false);
      }
    }
  }, [isReadOnly, verifyingMfa, canAccessOps, opsForbidden, isScopeActive, qc, serverUrl, orgSlug]);

  const handleRequestDigest = useCallback(async () => {
    if (!canAccessOps || opsForbidden || isReadOnly || digestBusy || !execData) return;
    const callScope = scopeRef.current;
    const callDigestScope = digestScopeRef.current;
    const snapshotUpdatedAt = executiveQuery.dataUpdatedAt;
    const reqId = digestReqRef.current + 1;
    digestReqRef.current = reqId;

    setDigestBusy(true);
    setDigestError(null);
    setDigestNeedsMfa(false);

    try {
      const outcome = await requestHrOpsExecutiveDigest(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          legalEntityId: execData.legalEntityId,
          months,
          asOfMonth: execData.asOfMonth,
          lang: locale,
        },
      );

      if (
        !isScopeActive(callScope) ||
        digestReqRef.current !== reqId ||
        digestScopeRef.current !== callDigestScope
      ) {
        return;
      }

      if (outcome.ok) {
        setDigestState({
          scopeKey: callDigestScope,
          dataUpdatedAt: snapshotUpdatedAt,
          data: outcome.value,
        });
        return;
      }

      if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
        notifyScopeRevokedOnce(outcome.reason);
        return;
      }
      if (outcome.reason === 'kernel-step-up') {
        setDigestNeedsMfa(true);
        return;
      }
      if (outcome.reason === 'forbidden') {
        setOpsForbidden(true);
        setDigestState(null);
        setDigestError(t('hr.ops.error.forbidden'));
        return;
      }
      if (outcome.reason === 'offline') {
        setDigestError(t('hr.error.offline'));
        return;
      }
      if (outcome.reason === 'validation') {
        setDigestError(t('hr.ops.error.validation'));
        return;
      }

      const fallbackReason = outcome.reason === 'rate-limited' ? 'rate_limited' : 'unavailable';
      setDigestState({
        scopeKey: callDigestScope,
        dataUpdatedAt: snapshotUpdatedAt,
        data: buildDeterministicExecutiveDigest(execData, locale, fallbackReason),
      });
    } finally {
      if (mountedRef.current && digestReqRef.current === reqId) {
        setDigestBusy(false);
      }
    }
  }, [
    canAccessOps,
    opsForbidden,
    isReadOnly,
    digestBusy,
    execData,
    executiveQuery.dataUpdatedAt,
    client,
    months,
    locale,
    isScopeActive,
    notifyScopeRevokedOnce,
  ]);

  const renderFeedItem = useCallback(
    ({ item }: { item: HrActionFeedItem }) => (
      <ActionFeedCard
        item={item}
        locale={locale}
        canOpenTeam={canOpenTeam}
        onNavigateHrTab={onNavigateHrTab}
      />
    ),
    [locale, canOpenTeam, onNavigateHrTab],
  );

  const feedKeyExtractor = useCallback((item: HrActionFeedItem) => item.id, []);

  if (!canAccessOps) {
    return (
      <ScrollView
        style={[styles.scrollContainer, { backgroundColor: palette.background }]}
        contentContainerStyle={styles.scrollContent}
      >
        {headerContent}
        <Banner tone="warn">
          <Body tone="warning">{t('hr.ops.error.forbidden')}</Body>
        </Banner>
      </ScrollView>
    );
  }

  const isRefreshing =
    (actionFeedQuery.isFetching && !actionFeedQuery.isPending) ||
    (executiveQuery.isFetching && !executiveQuery.isPending);

  const listHeader = (
    <View style={{ gap: 12, marginBottom: 12 }}>
      {headerContent}

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.error.offline')}</Body>
        </Banner>
      ) : null}

      {isAccessDenied ? (
        <Banner tone="warn">
          <Body tone="warning">{t(opsPulseFailureMessageKey(accessDeniedReason))}</Body>
        </Banner>
      ) : null}

      {needsMfa ? (
        <Banner tone="warn">
          <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
          {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
          <PrimaryButton
            label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
            busy={verifyingMfa}
            onPress={() => void handleVerifyMfa()}
          />
        </Banner>
      ) : null}

      {!isAccessDenied && !isReadOnly ? (
        <View style={{ gap: 10 }}>
          <View style={styles.row}>
            <View style={{ flex: 1, gap: 2 }}>
              <SectionHeading>{t('hr.ops.feed.title')}</SectionHeading>
              <Body tone="muted">
                {t('hr.ops.feed.subtitle', { days: String(feedData?.windowDays ?? windowDays) })}
              </Body>
            </View>
            <Badge tone="info" label={t('hr.ops.feed.zeroCostBadge')} />
          </View>

          <View style={styles.row}>
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('hr.ops.feed.windowLabel')}
            </Text>
            <View style={styles.actionsRow}>
              {HR_ACTION_FEED_WINDOW_PRESETS.map((days) => (
                <ChoiceChip
                  key={days}
                  label={t('hr.ops.feed.windowOption', { days: String(days) })}
                  selected={windowDays === days}
                  onPress={() => setWindowDays(days)}
                />
              ))}
            </View>
          </View>

          {actionFeedQuery.isPending ? (
            <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
              <ActivityIndicator accessibilityLabel={t('hr.ops.loading')} />
              <Body tone="muted">{t('hr.ops.loading')}</Body>
            </View>
          ) : feedErrorReason && feedErrorReason !== 'kernel-step-up' ? (
            <Banner tone="danger">
              <Body tone="danger">{t(opsPulseFailureMessageKey(feedErrorReason))}</Body>
              <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
            </Banner>
          ) : feedData ? (
            <View style={{ gap: 10 }}>
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                    {t('hr.ops.feed.brief.heading')}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.ops.feed.asOfDate', {
                      date: formatDateShort(feedData.todayVn, locale),
                    })}
                  </Text>
                </View>

                {feedData.weeklyBrief.length === 0 ? (
                  <Body tone="muted">{t('hr.ops.feed.brief.empty')}</Body>
                ) : (
                  <View style={{ gap: 4 }}>
                    {feedData.weeklyBrief.map((bullet) => (
                      <Text
                        key={`${bullet.key}:${bullet.bucket}`}
                        style={[styles.body, { color: palette.text }]}
                      >
                        {`• ${formatActionFeedBriefBullet(bullet, locale, t)}`}
                      </Text>
                    ))}
                  </View>
                )}
              </View>

              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                accessibilityRole="tablist"
                accessibilityLabel={t('hr.ops.feed.bucketFilterA11y')}
                style={{ flexGrow: 0 }}
                contentContainerStyle={styles.actionsRow}
              >
                {HR_ACTION_FEED_FILTER_BUCKETS.map((bucket) => (
                  <ChoiceChip
                    key={bucket}
                    accessibilityRole="tab"
                    label={t(actionFeedBucketFilterMessageKey(bucket), {
                      count: String(countForActionFeedBucket(feedData.bucketCounts, bucket)),
                    })}
                    selected={bucketFilter === bucket}
                    onPress={() => setBucketFilter(bucket)}
                  />
                ))}
              </ScrollView>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );

  const listEmpty =
    !isAccessDenied && !isReadOnly && feedData !== null && filteredFeedItems.length === 0 ? (
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
        ]}
      >
        <Body tone="muted">
          {bucketFilter === 'total'
            ? t('hr.ops.feed.emptyAll')
            : t('hr.ops.feed.emptyBucket')}
        </Body>
        {bucketFilter !== 'total' ? (
          <SecondaryButton
            label={t('hr.ops.feed.buckets.total', {
              count: String(feedData.bucketCounts.total),
            })}
            onPress={() => setBucketFilter('total')}
          />
        ) : null}
      </View>
    ) : undefined;

  const listFooter =
    !isAccessDenied && !isReadOnly ? (
      <View style={{ gap: 12, marginTop: 18 }}>
        <View style={[styles.divider, { backgroundColor: palette.border }]} />

        <View style={styles.row}>
          <View style={{ flex: 1, gap: 2 }}>
            <SectionHeading>{t('hr.ops.exec.title')}</SectionHeading>
            <Body tone="muted">{t('hr.ops.exec.subtitle')}</Body>
          </View>
          <Badge tone="info" label={t('hr.ops.exec.deterministicBadge')} />
        </View>

        <View style={styles.row}>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.ops.exec.windowLabel')}
          </Text>
          <View style={styles.actionsRow}>
            {HR_EXECUTIVE_WINDOW_MONTHS.map((m) => (
              <ChoiceChip
                key={m}
                label={m === 6 ? t('hr.ops.exec.window6m') : t('hr.ops.exec.window12m')}
                selected={months === m}
                onPress={() => setMonths(m)}
              />
            ))}
          </View>
        </View>

        {executiveQuery.isPending ? (
          <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
            <ActivityIndicator accessibilityLabel={t('hr.ops.exec.loading')} />
            <Body tone="muted">{t('hr.ops.exec.loading')}</Body>
          </View>
        ) : execErrorReason && execErrorReason !== 'kernel-step-up' ? (
          <Banner tone="danger">
            <Body tone="danger">{t(opsPulseFailureMessageKey(execErrorReason))}</Body>
            <SecondaryButton label={t('home.retry')} onPress={handleRefresh} />
          </Banner>
        ) : execData ? (
          <View style={{ gap: 12 }}>
            <View style={styles.actionsRow}>
              <Badge tone="info" label={execData.legalEntityName} />
              <Badge
                tone="info"
                label={t('hr.ops.exec.asOfBadge', { month: execData.asOfMonth })}
              />
            </View>

            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.headcount')}
              </Text>
              <Text style={[styles.amount, { color: palette.text }]}>
                {String(execData.kpis.activeHeadcount)}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.headcountMeta', {
                  hires: String(execData.kpis.newHiresCount),
                  leavers: String(execData.kpis.leaversCount),
                })}
              </Text>
            </View>

            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.turnover')}
              </Text>
              <Text style={[styles.amount, { color: palette.text }]}>
                {formatExecutivePct(execData.kpis.turnoverRatePct, locale)}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.turnoverMeta', {
                  leavers: String(execData.kpis.leaversCount),
                  start: String(execData.kpis.startHeadcount),
                })}
              </Text>
            </View>

            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
                  {t('hr.ops.exec.kpi.payroll')}
                </Text>
                <Badge
                  tone={executiveRunStatusTone(execData.kpis.latestPayrollStatus)}
                  label={t(executiveRunStatusMessageKey(execData.kpis.latestPayrollStatus))}
                />
              </View>
              <Text style={[styles.amount, { color: palette.text }]}>
                {formatExecutiveVnd(execData.kpis.payrollEmployerCostTotal, locale)}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {execData.kpis.latestPayrollMonth
                  ? t('hr.ops.exec.kpi.payrollMonth', { month: execData.kpis.latestPayrollMonth })
                  : t('hr.ops.exec.kpi.payrollNoRun')}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.payrollGross', {
                  amount: formatExecutiveVnd(execData.kpis.payrollGrossTotal, locale),
                })}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.payrollNet', {
                  amount: formatExecutiveVnd(execData.kpis.payrollNetTotal, locale),
                })}
              </Text>
            </View>

            <View
              style={[
                styles.card,
                { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.leave')}
              </Text>
              <Text style={[styles.amount, { color: palette.text }]}>
                {formatExecutiveVnd(execData.kpis.leaveLiabilityAmount, locale)}
              </Text>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.ops.exec.kpi.leaveMeta', {
                  days: formatExecutiveDecimal(execData.kpis.remainingLeaveDaysTotal, locale),
                  employees: String(execData.kpis.leaveLiabilityEmployees),
                })}
              </Text>
            </View>

            <View style={{ gap: 8 }}>
              <SectionHeading>
                {t('hr.ops.exec.departments.title', { months: String(execData.windowMonths) })}
              </SectionHeading>
              {execData.departments.length === 0 ? (
                <View
                  style={[
                    styles.card,
                    { borderColor: palette.border, backgroundColor: palette.surface },
                  ]}
                >
                  <Body tone="muted">{t('hr.ops.exec.departments.empty')}</Body>
                </View>
              ) : (
                execData.departments.map((dept) => (
                  <DepartmentPulseCard
                    key={dept.departmentId ?? 'unassigned'}
                    dept={dept}
                    months={execData.windowMonths}
                    locale={locale}
                  />
                ))
              )}
            </View>

            <View
              style={[
                styles.card,
                { borderColor: palette.primary, backgroundColor: palette.surface, gap: 10 },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                  {t('hr.ops.digest.title')}
                </Text>
                {visibleDigest ? (
                  <Badge
                    tone={executiveDigestAiReasonTone(visibleDigest.ai.reason)}
                    label={t(executiveDigestAiReasonMessageKey(visibleDigest.ai.reason))}
                  />
                ) : null}
              </View>

              <Badge tone="info" label={t('hr.ops.digest.privacyBadge')} />
              <Body tone="muted">{t('hr.ops.digest.humanNotice')}</Body>

              <PrimaryButton
                label={digestBusy ? t('hr.ops.digest.running') : t('hr.ops.digest.button')}
                busy={digestBusy}
                disabled={isReadOnly || digestBusy}
                onPress={() => void handleRequestDigest()}
              />

              {digestNeedsMfa ? (
                <Banner tone="warn">
                  <Body tone="warning">{t('stepUp.kernelMfaPrompt')}</Body>
                  {mfaFeedback ? <Body tone="danger">{mfaFeedback}</Body> : null}
                  <PrimaryButton
                    label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                    busy={verifyingMfa}
                    onPress={() => void handleVerifyMfa()}
                  />
                </Banner>
              ) : null}

              {digestError ? (
                <Banner tone="danger">
                  <Body tone="danger">{digestError}</Body>
                </Banner>
              ) : null}

              {visibleDigest ? (
                <View
                  accessibilityLiveRegion="polite"
                  style={{ gap: 8, paddingTop: 4 }}
                >
                  <View style={styles.actionsRow}>
                    {visibleDigest.ai.ok ? (
                      <Badge tone="warn" label={t('hr.ops.digest.taintedBadge')} />
                    ) : null}
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.ops.digest.asOfMeta', {
                        month: visibleDigest.asOfMonth,
                        months: String(visibleDigest.windowMonths),
                      })}
                    </Text>
                  </View>

                  {!visibleDigest.ai.ok ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.ops.digest.deterministicNotice')}
                    </Text>
                  ) : null}

                  <Body>{visibleDigest.summary}</Body>

                  {visibleDigest.highlights.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('hr.ops.digest.highlightsTitle')}
                      </Text>
                      {visibleDigest.highlights.map((line, idx) => (
                        <Text
                          key={`${idx}:${line.slice(0, 24)}`}
                          style={[styles.body, { color: palette.text }]}
                        >
                          {`• ${line}`}
                        </Text>
                      ))}
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          </View>
        ) : null}
      </View>
    ) : undefined;

  return (
    <FlatList
      style={[styles.scrollContainer, { backgroundColor: palette.background }]}
      contentContainerStyle={styles.scrollContent}
      data={isAccessDenied || isReadOnly ? [] : filteredFeedItems}
      keyExtractor={feedKeyExtractor}
      renderItem={renderFeedItem}
      ItemSeparatorComponent={RowSeparator}
      ListHeaderComponent={listHeader}
      ListEmptyComponent={listEmpty}
      ListFooterComponent={listFooter}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        !isReadOnly ? (
          <RefreshControl refreshing={isRefreshing} onRefresh={handleRefresh} />
        ) : undefined
      }
    />
  );
}
