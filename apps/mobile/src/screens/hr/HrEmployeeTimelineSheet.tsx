// SPDX-License-Identifier: AGPL-3.0-only
// Unified Employee Lifecycle Timeline sheet for Stage 43 S43-4 (issue #12521):
// Category filters, upcoming scheduled changes banner (Cancel / Apply Due for owner/admin),
// org baseCurrency BigInt formatting (zero hardcoded VND), salary-free enforcement when
// allowSalary is false, gcTime: 0, and minHeight: 48 shared primitives only.

import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, View } from 'react-native';
import { clientFor, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { DEFAULT_HR_CURRENCY, resolveHrCurrency } from './currency.ts';
import {
  HR_JOB_PAY_CHANGE_GC_TIME_MS,
  hrJobPayChangeTimelineQueryKey,
} from './hr-query-cache.ts';
import { loadEmployeeLifecycleTimeline } from './job-pay-change-actions.ts';
import {
  canManageJobPayChanges,
  collectJobPayChangeRateLines,
  extractUpcomingScheduledChanges,
  filterTimelineEvents,
  formatJobPayOptionalMoney,
  HR_TIMELINE_FILTER_CATEGORIES,
  isClosedJobPayTimelineEvent,
  isHrJobPayChangeStatus,
  jobPayBasisMessageKey,
  jobPayChangeFailureMessageKey,
  jobPayChangeKindMessageKey,
  jobPayChangeStatusMessageKey,
  jobPayChangeStatusTone,
  projectSalaryFreeTimelineEvents,
  resolveTimelineEventTitleKey,
  timelineFilterCategoryMessageKey,
  type HrJobPayChangeView,
  type HrTimelineEvent,
  type HrTimelineFilterCategory,
  type HrTimelineResult,
  type JobPayChangeFailureReason,
} from './job-pay-change-model.ts';
import { vietnamTodayDate } from './model.ts';

export interface HrEmployeeTimelineSheetProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  employeeId: string;
  employeeName: string;
  allowSalary?: boolean;
  isActive: boolean;
  isReadOnly: boolean;
  upcomingScheduledChanges?: readonly HrJobPayChangeView[];
  knownChanges?: readonly HrJobPayChangeView[];
  upcomingScheduledErrorReason?: JobPayChangeFailureReason | null;
  onRetryUpcomingScheduled?: () => void;
  busyChangeId?: string | null;
  onCancelScheduled?: (change: HrJobPayChangeView) => void;
  onApplyDueScheduled?: (change: HrJobPayChangeView) => void;
  onClose?: () => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

export function HrEmployeeTimelineSheet(props: HrEmployeeTimelineSheetProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    employeeId,
    employeeName,
    allowSalary = true,
    isActive,
    isReadOnly,
    upcomingScheduledChanges = [],
    knownChanges = [],
    upcomingScheduledErrorReason = null,
    onRetryUpcomingScheduled,
    busyChangeId = null,
    onCancelScheduled,
    onApplyDueScheduled,
    onClose,
    onScopeRevoked,
  } = props;

  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const canManage = canManageJobPayChanges(role);
  const includeSalary = canManage && allowSalary;
  const todayIso = vietnamTodayDate();

  const [categoryFilter, setCategoryFilter] = useState<HrTimelineFilterCategory>('all');
  const [showClosedChanges, setShowClosedChanges] = useState(false);
  const revokedNotifiedRef = useRef<string | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${employeeId}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;

  useEffect(() => {
    setCategoryFilter('all');
    setShowClosedChanges(false);
    revokedNotifiedRef.current = null;
  }, [serverUrl, orgSlug, userId, employeeId]);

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

  const notifyScopeRevokedOnce = useCallback(
    (reason: 'module-disabled' | 'auth') => {
      const token = `${scopeRef.current}:${reason}`;
      if (revokedNotifiedRef.current === token) return;
      revokedNotifiedRef.current = token;
      onScopeRevoked?.(reason);
    },
    [onScopeRevoked],
  );

  const timelineQueryKey = useMemo(
    () =>
      hrJobPayChangeTimelineQueryKey(serverUrl, orgSlug, userId, employeeId, includeSalary),
    [serverUrl, orgSlug, userId, employeeId, includeSalary],
  );

  const timelineQuery = useQuery<
    HrTimelineResult,
    Error & { reason?: JobPayChangeFailureReason }
  >({
    queryKey: timelineQueryKey,
    queryFn: async ({ signal }) => {
      const outcome = await loadEmployeeLifecycleTimeline(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { employeeId, includeSalary },
        role,
      );
      if (signal.aborted || !isTenantScopeCurrent()) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          notifyScopeRevokedOnce(outcome.reason);
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), {
          reason: outcome.reason,
        });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActive && canManage && employeeId.trim().length > 0,
    retry: false,
    staleTime: 0,
    gcTime: HR_JOB_PAY_CHANGE_GC_TIME_MS,
  });

  const isStaleError =
    timelineQuery.isError && timelineQuery.error.message === 'stale-session';
  const errorReason =
    timelineQuery.isError && !isStaleError ? (timelineQuery.error.reason ?? 'refused') : null;

  const displayCurrency = resolveHrCurrency(timelineQuery.data?.currency, baseCurrency);
  const salaryShown = Boolean(includeSalary && timelineQuery.data?.salaryVisible);

  const knownChangesById = useMemo(() => {
    const map = new Map<string, HrJobPayChangeView>();
    for (const ch of knownChanges) {
      map.set(ch.id, ch);
    }
    for (const ch of upcomingScheduledChanges) {
      map.set(ch.id, ch);
    }
    return map;
  }, [knownChanges, upcomingScheduledChanges]);

  const scheduledForEmployee = useMemo(
    () => extractUpcomingScheduledChanges(upcomingScheduledChanges, employeeId),
    [upcomingScheduledChanges, employeeId],
  );

  const closedJobPayCount = useMemo(() => {
    const rawEvents: readonly HrTimelineEvent[] = timelineQuery.data?.events ?? [];
    const base = salaryShown ? rawEvents : projectSalaryFreeTimelineEvents(rawEvents);
    return base.filter((ev) => isClosedJobPayTimelineEvent(ev)).length;
  }, [timelineQuery.data?.events, salaryShown]);

  const visibleEvents = useMemo(() => {
    const rawEvents: readonly HrTimelineEvent[] = timelineQuery.data?.events ?? [];
    const base = salaryShown
      ? filterTimelineEvents(rawEvents, categoryFilter)
      : (() => {
          const safe = projectSalaryFreeTimelineEvents(rawEvents);
          return categoryFilter === 'all' ? safe : safe.filter((ev) => ev.kind === categoryFilter);
        })();
    if (showClosedChanges) return base;
    return base.filter((ev) => !isClosedJobPayTimelineEvent(ev));
  }, [timelineQuery.data?.events, salaryShown, categoryFilter, showClosedChanges]);

  if (!canManage) {
    return (
      <Banner tone="warn">
        <Body tone="warning">{t('hr.jobPay.forbidden')}</Body>
      </Banner>
    );
  }

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.primary, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <SectionHeading>{t('hr.jobPay.timeline.title')}</SectionHeading>
          <Text style={[styles.cardTitle, { color: palette.text }]}>{employeeName}</Text>
          <Body tone="muted">{t('hr.jobPay.timeline.subtitle')}</Body>
        </View>
        {onClose ? (
          <SecondaryButton
            label={t('hr.jobPay.timeline.close')}
            onPress={onClose}
          />
        ) : null}
      </View>

      <View style={styles.actionsRow}>
        <Badge
          tone={salaryShown ? 'warn' : 'info'}
          label={
            salaryShown
              ? t('hr.jobPay.timeline.salaryVisibleBadge')
              : t('hr.jobPay.timeline.salaryHiddenBadge')
          }
        />
      </View>

      {upcomingScheduledErrorReason && upcomingScheduledErrorReason !== 'kernel-step-up' ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.jobPay.timeline.upcomingError')}</Body>
          {onRetryUpcomingScheduled ? (
            <SecondaryButton label={t('home.retry')} onPress={onRetryUpcomingScheduled} />
          ) : null}
        </Banner>
      ) : null}

      {scheduledForEmployee.length > 0 ? (
        <View
          style={[
            styles.card,
            { borderColor: palette.warning, backgroundColor: palette.warningBg, gap: 8 },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.jobPay.timeline.upcomingTitle', {
              count: String(scheduledForEmployee.length),
            })}
          </Text>

          {scheduledForEmployee.map((item) => {
            const itemCurrency = resolveHrCurrency(item.currency, displayCurrency);
            const previousBasis = item.previousPayBasis ?? 'monthly';
            const nextBasis = item.newPayBasis ?? previousBasis;
            const payBasisChanged = Boolean(
              item.newPayBasis &&
                item.previousPayBasis &&
                item.newPayBasis !== item.previousPayBasis,
            );
            const rateLines = salaryShown ? collectJobPayChangeRateLines(item) : [];
            const isDue = item.effectiveOn <= todayIso;
            const isBusy = busyChangeId === item.id;

            return (
              <View
                key={`scheduled:${item.id}`}
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface, gap: 6 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '700', flex: 1 }]}>
                    {t(jobPayChangeKindMessageKey(item.changeKind))}
                  </Text>
                  <Badge
                    tone="info"
                    label={t('hr.jobPay.queue.effectiveOn', {
                      date: formatDateShort(item.effectiveOn, locale),
                    })}
                  />
                </View>

                {item.newJobTitle ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.jobPay.queue.jobTitleLine', {
                      before: item.previousJobTitle ?? t('hr.jobPay.queue.unassigned'),
                      after: item.newJobTitle,
                    })}
                  </Text>
                ) : null}

                {salaryShown && payBasisChanged ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.jobPay.queue.payBasisLine', {
                      before: t(jobPayBasisMessageKey(previousBasis)),
                      after: t(jobPayBasisMessageKey(nextBasis)),
                    })}
                  </Text>
                ) : null}

                {salaryShown
                  ? rateLines.map((line) => {
                      const formattedBefore = formatJobPayOptionalMoney(
                        line.beforeRaw,
                        itemCurrency,
                        locale,
                      );
                      const formattedAfter = formatJobPayOptionalMoney(
                        line.afterRaw,
                        itemCurrency,
                        locale,
                      );
                      if (!formattedAfter && !line.inheritedAfter) return null;
                      const sameBasis = line.beforeBasis === line.afterBasis;
                      return (
                        <Text
                          key={`sched-rate:${line.beforeBasis}:${line.afterBasis}:${line.inheritedAfter ? 'inh' : 'new'}`}
                          style={[styles.meta, { color: palette.text }]}
                        >
                          {line.inheritedAfter
                            ? t('hr.jobPay.queue.payChangeInheritedLine', {
                                before: formattedBefore ?? t('hr.jobPay.queue.unassigned'),
                                beforeBasis: t(jobPayBasisMessageKey(line.beforeBasis)),
                                after: formattedAfter ?? t('hr.jobPay.queue.unassigned'),
                                afterBasis: t(jobPayBasisMessageKey(line.afterBasis)),
                              })
                            : sameBasis
                              ? t('hr.jobPay.queue.payChangeLine', {
                                  basis: t(jobPayBasisMessageKey(line.afterBasis)),
                                  before: formattedBefore ?? t('hr.jobPay.queue.unassigned'),
                                  after: formattedAfter ?? t('hr.jobPay.queue.unassigned'),
                                })
                              : t('hr.jobPay.queue.payChangeCrossBasisLine', {
                                  before: formattedBefore ?? t('hr.jobPay.queue.unassigned'),
                                  beforeBasis: t(jobPayBasisMessageKey(line.beforeBasis)),
                                  after: formattedAfter ?? t('hr.jobPay.queue.unassigned'),
                                  afterBasis: t(jobPayBasisMessageKey(line.afterBasis)),
                                })}
                        </Text>
                      );
                    })
                  : null}

                <View style={styles.actionsRow}>
                  {isDue && onApplyDueScheduled ? (
                    <PrimaryButton
                      label={
                        isBusy
                          ? t('hr.jobPay.actions.applying')
                          : t('hr.jobPay.actions.applyDue')
                      }
                      busy={isBusy}
                      disabled={isReadOnly || busyChangeId !== null}
                      onPress={() => onApplyDueScheduled(item)}
                    />
                  ) : null}
                  {onCancelScheduled ? (
                    <DangerButton
                      label={
                        isBusy
                          ? t('hr.jobPay.actions.cancelling')
                          : t('hr.jobPay.actions.cancelScheduled')
                      }
                      busy={isBusy}
                      disabled={isReadOnly || busyChangeId !== null}
                      onPress={() => onCancelScheduled(item)}
                    />
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tablist"
        accessibilityLabel={t('hr.jobPay.timeline.filterA11y')}
        style={{ flexGrow: 0 }}
        contentContainerStyle={styles.actionsRow}
      >
        {HR_TIMELINE_FILTER_CATEGORIES.map((category) => (
          <ChoiceChip
            key={category}
            accessibilityRole="tab"
            label={t(timelineFilterCategoryMessageKey(category))}
            selected={categoryFilter === category}
            onPress={() => setCategoryFilter(category)}
          />
        ))}
      </ScrollView>

      {closedJobPayCount > 0 ? (
        <View style={styles.actionsRow}>
          <ChoiceChip
            label={
              showClosedChanges
                ? t('hr.jobPay.timeline.hideClosed', { count: String(closedJobPayCount) })
                : t('hr.jobPay.timeline.showClosed', { count: String(closedJobPayCount) })
            }
            selected={showClosedChanges}
            onPress={() => setShowClosedChanges((prev) => !prev)}
          />
        </View>
      ) : null}

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.jobPay.offlineNotice')}</Body>
        </Banner>
      ) : timelineQuery.isPending ? (
        <View style={{ paddingVertical: 16, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.jobPay.timeline.loading')} />
          <Body tone="muted">{t('hr.jobPay.timeline.loading')}</Body>
        </View>
      ) : errorReason ? (
        <Banner tone={errorReason === 'kernel-step-up' ? 'warn' : 'danger'}>
          <Body tone={errorReason === 'kernel-step-up' ? 'warning' : 'danger'}>
            {t(jobPayChangeFailureMessageKey(errorReason))}
          </Body>
          <SecondaryButton
            label={t('home.retry')}
            disabled={isReadOnly}
            onPress={() => void timelineQuery.refetch()}
          />
        </Banner>
      ) : visibleEvents.length === 0 ? (
        <Body tone="muted">{t('hr.jobPay.timeline.empty')}</Body>
      ) : (
        <View style={{ gap: 8 }}>
          {visibleEvents.map((ev) => {
            const rawMeta = salaryShown ? (ev as HrTimelineEvent).metadata : null;
            const evCurrency = resolveHrCurrency(rawMeta?.currency, displayCurrency);
            const matchedChange =
              salaryShown && ev.kind === 'job_pay_change'
                ? (knownChangesById.get(ev.refId) ?? null)
                : null;
            const matchedRateLines = matchedChange
              ? collectJobPayChangeRateLines(matchedChange)
              : [];
            const prevPayFormatted =
              salaryShown && rawMeta?.previousPayRate
                ? formatJobPayOptionalMoney(rawMeta.previousPayRate, evCurrency, locale)
                : null;
            const nextPayFormatted =
              salaryShown && rawMeta?.newPayRate
                ? formatJobPayOptionalMoney(rawMeta.newPayRate, evCurrency, locale)
                : null;
            const hasPayRateMetadata = Boolean(prevPayFormatted || nextPayFormatted);
            const baseWage =
              salaryShown && rawMeta?.baseWage
                ? formatJobPayOptionalMoney(rawMeta.baseWage, evCurrency, locale)
                : null;

            const titleKey = resolveTimelineEventTitleKey(ev);
            const displayTitle = titleKey ? t(titleKey) : ev.title;
            const jobPayStatus =
              ev.kind === 'job_pay_change' && isHrJobPayChangeStatus(ev.status)
                ? ev.status
                : null;
            // Hide duplicate raw server subtitles when structured localized lines already
            // display the job title or formatted pay change.
            const hideRawSubtitle =
              (ev.kind === 'employment_started' && Boolean(baseWage)) ||
              (ev.kind === 'job_pay_change' &&
                Boolean(ev.metadata.newTitle || matchedRateLines.length > 0 || hasPayRateMetadata)) ||
              (ev.kind === 'addendum_issued' && hasPayRateMetadata);

            return (
              <View
                key={ev.id}
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.background, gap: 4 },
                ]}
              >
                <View style={styles.row}>
                  <Text style={[styles.body, { color: palette.text, fontWeight: '700', flex: 1 }]}>
                    {displayTitle}
                  </Text>
                  <Badge tone="info" label={formatDateShort(ev.occurredOn, locale)} />
                </View>

                {jobPayStatus ? (
                  <View style={styles.actionsRow}>
                    <Badge
                      tone={jobPayChangeStatusTone(jobPayStatus)}
                      label={t(jobPayChangeStatusMessageKey(jobPayStatus))}
                    />
                  </View>
                ) : null}

                {ev.subtitle && !hideRawSubtitle ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>{ev.subtitle}</Text>
                ) : null}

                {ev.metadata.newTitle ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.jobPay.queue.jobTitleLine', {
                      before: ev.metadata.previousTitle ?? t('hr.jobPay.queue.unassigned'),
                      after: ev.metadata.newTitle,
                    })}
                  </Text>
                ) : null}

                {salaryShown && matchedRateLines.length > 0
                  ? matchedRateLines.map((line, idx) => {
                      const beforeStr =
                        formatJobPayOptionalMoney(line.beforeRaw, evCurrency, locale) ??
                        t('hr.jobPay.queue.unassigned');
                      const afterStr =
                        formatJobPayOptionalMoney(line.afterRaw, evCurrency, locale) ??
                        t('hr.jobPay.queue.unassigned');
                      const beforeBasisLabel = t(jobPayBasisMessageKey(line.beforeBasis));
                      const afterBasisLabel = t(jobPayBasisMessageKey(line.afterBasis));
                      return (
                        <Text
                          key={`ev-rate:${ev.id}:${line.beforeBasis}:${line.afterBasis}:${idx}`}
                          style={[styles.meta, { color: palette.text }]}
                        >
                          {line.inheritedAfter
                            ? t('hr.jobPay.queue.payChangeInheritedLine', {
                                beforeBasis: beforeBasisLabel,
                                afterBasis: afterBasisLabel,
                                before: beforeStr,
                                after: afterStr,
                              })
                            : line.beforeBasis === line.afterBasis
                              ? t('hr.jobPay.queue.payChangeLine', {
                                  basis: afterBasisLabel,
                                  before: beforeStr,
                                  after: afterStr,
                                })
                              : t('hr.jobPay.queue.payChangeCrossBasisLine', {
                                  beforeBasis: beforeBasisLabel,
                                  afterBasis: afterBasisLabel,
                                  before: beforeStr,
                                  after: afterStr,
                                })}
                        </Text>
                      );
                    })
                  : salaryShown && hasPayRateMetadata ? (
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.jobPay.timeline.payDetail', {
                          before: prevPayFormatted ?? t('hr.jobPay.queue.unassigned'),
                          after: nextPayFormatted ?? t('hr.jobPay.queue.unassigned'),
                        })}
                      </Text>
                    ) : null}

                {salaryShown && baseWage ? (
                  <Text style={[styles.meta, { color: palette.text }]}>
                    {t('hr.jobPay.timeline.baseWageDetail', { amount: baseWage })}
                  </Text>
                ) : null}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}
