// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Project Alerts view for the Teamwork tab (issue #10128):
// surfaces projects.today risk signals, manager-scoped pending client deliverables/feedback,
// retainer burn/renewal warnings, team overload flags, and 1-tap navigation to Approvals
// (preserving MFA / biometric step-up for money and external actions).

import type { ReactNode } from 'react';
import { RefreshControl, ScrollView, Text, View } from 'react-native';
import { t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import {
  formatDateShort,
  formatDateTimeShort,
  formatMoney,
  isPositiveMoney,
  type Locale,
} from '../approvals/format.ts';
import type {
  CachedOnboardingSopAlert,
  CachedProjectAlertUrgency,
  CachedProjectAlertsSnapshot,
  CachedProjectDeliverableAlert,
  CachedProjectRetainerAlert,
  CachedProjectTodayAlert,
  CachedTeamOverloadAlert,
} from './cache.ts';
import { countProjectAlerts, formatProjectTodayAlertTitle } from './model.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';

export interface ProjectsAlertsViewProps {
  locale: Locale;
  snapshot: CachedProjectAlertsSnapshot | null;
  isManagerScoped: boolean;
  refreshing: boolean;
  isOfflineOrReadOnly: boolean;
  acknowledgingSopKey?: string | null | undefined;
  feedback?: TeamworkFeedbackBanner | null | undefined;
  errorBannerText?: string | null;
  dailyBriefSlot?: ReactNode;
  onRefresh: () => void;
  onOpenApprovals?: () => void;
  onOpenMyWork: () => void;
  onAcknowledgeSop?: ((item: { noteId: string; title: string; currentRevision: number }) => void) | undefined;
}

function urgencyTone(urgency: CachedProjectAlertUrgency): 'danger' | 'warn' | 'info' {
  if (urgency === 'urgent') return 'danger';
  if (urgency === 'soon') return 'warn';
  return 'info';
}

function urgencyLabel(urgency: CachedProjectAlertUrgency): string {
  if (urgency === 'urgent') return t('teamwork.alerts.urgency.urgent');
  if (urgency === 'soon') return t('teamwork.alerts.urgency.soon');
  return t('teamwork.alerts.urgency.info');
}

export function ProjectsAlertsView(props: ProjectsAlertsViewProps) {
  const {
    locale,
    snapshot,
    isManagerScoped,
    refreshing,
    isOfflineOrReadOnly,
    acknowledgingSopKey = null,
    feedback = null,
    errorBannerText = null,
    dailyBriefSlot,
    onRefresh,
    onOpenApprovals,
    onOpenMyWork,
    onAcknowledgeSop,
  } = props;
  const palette = usePalette();

  // Defense-in-depth: never render manager-only financial, retainer, or deliverable data for non-managers.
  const canRenderManagerData = isManagerScoped && snapshot?.isManagerScoped === true;

  const todayAlerts: CachedProjectTodayAlert[] = (snapshot?.todayAlerts ?? []).filter(
    (item) => canRenderManagerData || !item.managerOnly,
  );
  const deliverableAlerts: CachedProjectDeliverableAlert[] = canRenderManagerData
    ? (snapshot?.deliverableAlerts ?? [])
    : [];
  const retainerAlerts: CachedProjectRetainerAlert[] = canRenderManagerData
    ? (snapshot?.retainerAlerts ?? [])
    : [];
  const overloadAlerts: CachedTeamOverloadAlert[] = canRenderManagerData
    ? (snapshot?.overloadAlerts ?? [])
    : [];
  const onboardingSopAlerts: CachedOnboardingSopAlert[] = snapshot?.onboardingSopAlerts ?? [];

  const totalAlerts = countProjectAlerts({
    todayAlerts,
    deliverableAlerts,
    retainerAlerts,
    overloadAlerts,
    onboardingSopAlerts,
  });

  function renderTodayCard(alert: CachedProjectTodayAlert) {
    const titleText = formatProjectTodayAlertTitle(alert.titleKey, alert.titleParams, t);
    const amountFormatted =
      canRenderManagerData && alert.amount
        ? formatMoney(alert.amount, alert.currency ?? 'VND', locale)
        : '';
    const dueFormatted = alert.dueAt ? formatDateShort(alert.dueAt, locale) : '';
    return (
      <View
        key={alert.id}
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor: alert.urgency === 'urgent' ? palette.danger : palette.border,
          },
        ]}
      >
        <View style={styles.row}>
          <View style={styles.actionsRow}>
            <Badge label={urgencyLabel(alert.urgency)} tone={urgencyTone(alert.urgency)} />
            {alert.managerOnly ? (
              <Badge label={t('teamwork.alerts.managerOnlyBadge')} tone="info" />
            ) : null}
          </View>
        </View>
        <Text style={[styles.cardTitle, { color: palette.text }]}>{titleText}</Text>
        {amountFormatted ? (
          <Text style={[styles.meta, { color: palette.text }]}>{amountFormatted}</Text>
        ) : null}
        {dueFormatted ? (
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.item.dueOn', { date: dueFormatted })}
          </Text>
        ) : null}
      </View>
    );
  }

  function renderDeliverableCard(alert: CachedProjectDeliverableAlert) {
    const isUrgent = alert.changesRequestedCount > 0;
    return (
      <View
        key={alert.id}
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor: isUrgent ? palette.danger : palette.border,
          },
        ]}
      >
        <View style={styles.row}>
          <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
            {alert.projectName}
          </Text>
          <Badge label={t('teamwork.alerts.managerOnlyBadge')} tone="info" />
        </View>
        <Text style={[styles.meta, { color: palette.muted }]}>{alert.portalLabel}</Text>
        <View style={styles.actionsRow}>
          {alert.pendingCount > 0 ? (
            <Badge
              label={t('teamwork.alerts.deliverable.pending', {
                count: String(alert.pendingCount),
              })}
              tone="warn"
            />
          ) : null}
          {alert.changesRequestedCount > 0 ? (
            <Badge
              label={t('teamwork.alerts.deliverable.changesRequested', {
                count: String(alert.changesRequestedCount),
              })}
              tone="danger"
            />
          ) : null}
          {alert.openFeedbackCount > 0 ? (
            <Badge
              label={t('teamwork.alerts.deliverable.openFeedback', {
                count: String(alert.openFeedbackCount),
              })}
              tone="info"
            />
          ) : null}
        </View>
        {alert.latestAuthorName ? (
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.alerts.deliverable.latestAuthor', { author: alert.latestAuthorName })}
          </Text>
        ) : null}
      </View>
    );
  }

  function renderRetainerCard(alert: CachedProjectRetainerAlert) {
    const burnUrgent = alert.burnStatus === 'over_100';
    const burnWarn = alert.burnStatus === 'warning_80';
    const renewalUrgent = alert.renewalStatus === 'expired' || alert.renewalStatus === 'urgent_7';
    const renewalUpcoming = alert.renewalStatus === 'upcoming_30';
    const borderColor = burnUrgent || renewalUrgent ? palette.danger : palette.border;
    const cadenceLabel =
      alert.cadence === 'quarterly'
        ? t('teamwork.alerts.retainer.cadenceQuarterly')
        : t('teamwork.alerts.retainer.cadenceMonthly');
    const feeFormatted =
      alert.feeAmount && alert.feeCurrency
        ? formatMoney(alert.feeAmount, alert.feeCurrency, locale)
        : '';

    return (
      <View
        key={alert.id}
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor,
          },
        ]}
      >
        <View style={styles.row}>
          <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
            {alert.projectName}
          </Text>
          <Badge label={cadenceLabel} tone="info" />
        </View>

        <View style={styles.actionsRow}>
          {burnUrgent ? (
            <Badge
              label={t('teamwork.alerts.retainer.burnOver', { pct: alert.burnPct ?? '100' })}
              tone="danger"
            />
          ) : burnWarn ? (
            <Badge
              label={t('teamwork.alerts.retainer.burnWarning', { pct: alert.burnPct ?? '80' })}
              tone="warn"
            />
          ) : null}

          {alert.renewalStatus === 'expired' && alert.renewalOn ? (
            <Badge
              label={t('teamwork.alerts.retainer.renewalExpired', {
                date: formatDateShort(alert.renewalOn, locale),
              })}
              tone="danger"
            />
          ) : alert.renewalStatus === 'urgent_7' && alert.renewalOn ? (
            <Badge
              label={t('teamwork.alerts.retainer.renewalUrgent', {
                days: String(Math.max(0, alert.daysUntilRenewal ?? 0)),
                date: formatDateShort(alert.renewalOn, locale),
              })}
              tone="danger"
            />
          ) : renewalUpcoming && alert.renewalOn ? (
            <Badge
              label={t('teamwork.alerts.retainer.renewalUpcoming', {
                days: String(Math.max(0, alert.daysUntilRenewal ?? 0)),
                date: formatDateShort(alert.renewalOn, locale),
              })}
              tone="warn"
            />
          ) : null}
        </View>

        <Text style={[styles.meta, { color: palette.muted }]}>
          {burnUrgent && isPositiveMoney(alert.overageHours)
            ? t('teamwork.alerts.retainer.burnOverHours', {
                used: alert.usedBillableHours,
                overage: alert.overageHours,
              })
            : alert.effectiveCapHours
              ? t('teamwork.alerts.retainer.burnUsage', {
                  used: alert.usedBillableHours,
                  cap: alert.effectiveCapHours,
                  period: alert.periodKey,
                })
              : t('teamwork.alerts.retainer.burnUsageUncapped', {
                  used: alert.usedBillableHours,
                  period: alert.periodKey,
                })}
        </Text>

        {feeFormatted ? (
          <Text style={[styles.meta, { color: palette.text }]}>
            {t('teamwork.alerts.retainer.feeLabel', { amount: feeFormatted })}
          </Text>
        ) : null}
      </View>
    );
  }

  function renderOverloadCard(alert: CachedTeamOverloadAlert) {
    return (
      <View
        key={alert.userId}
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor: alert.overdueTaskCount > 0 ? palette.warning : palette.border,
          },
        ]}
      >
        <Text style={[styles.cardTitle, { color: palette.text }]}>{alert.displayName}</Text>
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.alerts.overload.stats', {
            active: String(alert.activeTaskCount),
            overdue: String(alert.overdueTaskCount),
            projects: String(alert.projectCount),
          })}
        </Text>
      </View>
    );
  }

  function renderOnboardingSopCard(alert: CachedOnboardingSopAlert) {
    const key = `${alert.noteId}:${alert.currentRevision}`;
    const isAcking = acknowledgingSopKey === key;
    return (
      <View
        key={alert.id}
        style={[
          styles.card,
          {
            backgroundColor: palette.surface,
            borderColor: alert.status === 'outdated' ? palette.warning : palette.border,
          },
        ]}
      >
        <View style={styles.actionsRow}>
          <Badge
            label={
              alert.status === 'outdated'
                ? t('teamwork.onboarding.statusOutdated', { rev: String(alert.currentRevision) })
                : t('teamwork.onboarding.statusPending')
            }
            tone={alert.status === 'outdated' ? 'warn' : 'info'}
          />
          {alert.roleLabel ? <Badge label={alert.roleLabel} tone="info" /> : null}
          <Badge
            label={
              alert.required
                ? t('teamwork.onboarding.requiredBadge')
                : t('teamwork.onboarding.optionalBadge')
            }
            tone={alert.required ? 'warn' : 'info'}
          />
        </View>
        <Text style={[styles.cardTitle, { color: palette.text }]}>{alert.noteTitle}</Text>
        <View style={styles.row}>
          <Text style={[styles.meta, { color: palette.muted }]}>{alert.packTitle}</Text>
          {alert.dueOn ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.onboarding.dueOn', { date: formatDateShort(alert.dueOn, locale) })}
            </Text>
          ) : null}
        </View>
        {onAcknowledgeSop ? (
          <PrimaryButton
            label={
              isAcking
                ? t('teamwork.onboarding.acking')
                : t('teamwork.onboarding.ackButton', { rev: String(alert.currentRevision) })
            }
            accessibilityLabel={t('teamwork.onboarding.ackA11y', {
              rev: String(alert.currentRevision),
              title: alert.noteTitle,
            })}
            busy={isAcking}
            disabled={isOfflineOrReadOnly || acknowledgingSopKey !== null}
            onPress={() =>
              onAcknowledgeSop({
                noteId: alert.noteId,
                title: alert.noteTitle,
                currentRevision: alert.currentRevision,
              })
            }
          />
        ) : null}
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.scrollContainer}
      contentContainerStyle={styles.scrollContent}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={onRefresh}
          tintColor={palette.primary}
        />
      }
    >
      {dailyBriefSlot}

      {errorBannerText ? (
        <Banner tone="warn">
          <Body tone="warning">{errorBannerText}</Body>
          <SecondaryButton label={t('teamwork.refresh')} onPress={onRefresh} />
        </Banner>
      ) : null}

      {feedback ? (
        <Banner tone={feedback.tone}>
          <Body
            tone={
              feedback.tone === 'danger'
                ? 'danger'
                : feedback.tone === 'warn'
                  ? 'warning'
                  : 'normal'
            }
          >
            {feedback.text}
          </Body>
        </Banner>
      ) : null}

      {isOfflineOrReadOnly && snapshot ? (
        <Banner tone="warn">
          <Body tone="warning">
            {t('teamwork.alerts.offlineBanner', {
              time: formatDateTimeShort(snapshot.savedAt, locale),
            })}
          </Body>
        </Banner>
      ) : null}

      <View style={styles.actionsRow}>
        <View
          style={[
            styles.card,
            { flex: 1, minWidth: 100, backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.alerts.summaryTotal')}
          </Text>
          <Text
            style={[
              styles.amount,
              { color: totalAlerts > 0 ? palette.danger : palette.text },
            ]}
          >
            {String(totalAlerts)}
          </Text>
        </View>

        {canRenderManagerData ? (
          <View
            style={[
              styles.card,
              { flex: 1, minWidth: 100, backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.alerts.summaryDeliverables')}
            </Text>
            <Text style={[styles.amount, { color: palette.text }]}>
              {String(deliverableAlerts.length)}
            </Text>
          </View>
        ) : null}

        {canRenderManagerData ? (
          <View
            style={[
              styles.card,
              { flex: 1, minWidth: 100, backgroundColor: palette.surface, borderColor: palette.border },
            ]}
          >
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.alerts.summaryRetainers')}
            </Text>
            <Text style={[styles.amount, { color: palette.text }]}>
              {String(retainerAlerts.length)}
            </Text>
          </View>
        ) : null}

        <View
          style={[
            styles.card,
            { flex: 1, minWidth: 100, backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.alerts.summaryOverload')}
          </Text>
          <Text style={[styles.amount, { color: palette.text }]}>
            {String(overloadAlerts.length)}
          </Text>
        </View>
      </View>

      {onOpenApprovals ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.alerts.approvalsCardTitle')}
          </Text>
          <Body tone="muted">{t('teamwork.alerts.approvalsCardBody')}</Body>
          <PrimaryButton
            label={t('teamwork.alerts.openApprovals')}
            accessibilityLabel={t('teamwork.alerts.openApprovalsA11y')}
            onPress={onOpenApprovals}
          />
        </View>
      ) : null}

      {totalAlerts === 0 ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.alerts.emptyTitle')}
          </Text>
          <Body tone="muted">{t('teamwork.alerts.emptyBody')}</Body>
          <SecondaryButton
            label={t('teamwork.alerts.backToMyWork')}
            onPress={onOpenMyWork}
          />
        </View>
      ) : (
        <>
          {onboardingSopAlerts.length > 0 ? (
            <View style={{ gap: 8 }}>
              <SectionHeading>
                {t('teamwork.alerts.sectionOnboardingSops', {
                  count: String(onboardingSopAlerts.length),
                })}
              </SectionHeading>
              {onboardingSopAlerts.map(renderOnboardingSopCard)}
            </View>
          ) : null}

          {deliverableAlerts.length > 0 ? (
            <View style={{ gap: 8 }}>
              <SectionHeading>
                {t('teamwork.alerts.sectionDeliverables', {
                  count: String(deliverableAlerts.length),
                })}
              </SectionHeading>
              {deliverableAlerts.map(renderDeliverableCard)}
            </View>
          ) : null}

          {retainerAlerts.length > 0 ? (
            <View style={{ gap: 8 }}>
              <SectionHeading>
                {t('teamwork.alerts.sectionRetainers', {
                  count: String(retainerAlerts.length),
                })}
              </SectionHeading>
              {retainerAlerts.map(renderRetainerCard)}
            </View>
          ) : null}

          {todayAlerts.length > 0 ? (
            <View style={{ gap: 8 }}>
              <SectionHeading>
                {t('teamwork.alerts.sectionToday', {
                  count: String(todayAlerts.length),
                })}
              </SectionHeading>
              {todayAlerts.map(renderTodayCard)}
            </View>
          ) : null}

          {overloadAlerts.length > 0 ? (
            <View style={{ gap: 8 }}>
              <SectionHeading>
                {t('teamwork.alerts.sectionOverload', {
                  count: String(overloadAlerts.length),
                })}
              </SectionHeading>
              {overloadAlerts.map(renderOverloadCard)}
            </View>
          ) : null}
        </>
      )}

      {snapshot?.truncated ? (
        <Body tone="muted">{t('teamwork.alerts.truncatedHint')}</Body>
      ) : null}

      {snapshot && !isOfflineOrReadOnly ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('teamwork.alerts.cachedHint', {
            time: formatDateTimeShort(snapshot.savedAt, locale),
          })}
        </Text>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('teamwork.alerts.aiOffHint')}
      </Text>
    </ScrollView>
  );
}
