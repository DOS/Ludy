// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Stage 42 S42-4: 3-Step Guided Payroll Run Wizard (Step 1 Auto-Gather & Sync All,
// Step 2 MoM Variance & 4 deterministic Ly llmCost:0 risk checks + metered brief,
// Step 3 1-Tap MFA Approve, Batch Payslip Publish with failed-email retry & Payout Handoff).
// Rendered strictly inside the biometric-gated HrPayrollCloseSection (memory-only, 0 offline RPCs).

import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, View } from 'react-native';
import { t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import {
  formatHrMoney,
  isGlobalHrPack,
  type HrLocalizationPack,
} from './currency.ts';
import {
  buildGuidedSourceItems,
  countGuidedRetryableEmailFailures,
  filterGuidedVarianceRows,
  formatSignedPercentDelta,
  formatSignedVndDelta,
  guidedBriefAiReasonMessageKey,
  guidedBriefAiReasonTone,
  guidedCheckLabelKey,
  guidedCheckTone,
  guidedSourceLabelKey,
  guidedSourceStatusTone,
  guidedVarianceReasonLabelKey,
  isGuidedVarianceOutlier,
  payrollCloseFailureMessageKey,
  type HrGuidedPayrollStep,
  type HrGuidedSourceDisplayItem,
  type HrPayrollGuidedAiStatusResult,
  type HrPayrollGuidedBriefResult,
  type HrPayrollGuidedPublishPayslipsResult,
  type HrPayrollGuidedStateResult,
  type HrPayrollGuidedSyncAllResult,
  type PayrollCloseFailureReason,
} from './payroll-close-model.ts';

export interface HrGuidedPayrollWizardCardProps {
  state: HrPayrollGuidedStateResult | null;
  aiStatus: HrPayrollGuidedAiStatusResult | null;
  loading: boolean;
  errorReason: PayrollCloseFailureReason | null;
  locale: Locale;
  currency: string;
  localizationPack: HrLocalizationPack;
  isReadOnly: boolean;
  activeStep: HrGuidedPayrollStep;
  onSelectStep: (step: HrGuidedPayrollStep) => void;
  onReloadState: () => void;
  onFocusOnboardingBlockers?: () => void;
  onFocusScheduledPayChanges?: () => void;
  syncBusy: boolean;
  syncResult: HrPayrollGuidedSyncAllResult | null;
  syncError: string | null;
  onSyncAll: () => void;
  briefBusy: boolean;
  briefResult: HrPayrollGuidedBriefResult | null;
  briefError: string | null;
  onGenerateBrief: () => void;
  acceptFlags: boolean;
  onToggleAcceptFlags: () => void;
  approveBusy: boolean;
  approveError: string | null;
  approveErrorReason: PayrollCloseFailureReason | null;
  approveSuccessMonth: string | null;
  onApproveRun: () => void;
  sendEmails: boolean;
  onToggleSendEmails: () => void;
  notifyChat: boolean;
  onToggleNotifyChat: () => void;
  publishBusy: boolean;
  publishResult: HrPayrollGuidedPublishPayslipsResult | null;
  publishError: string | null;
  onPublishPayslips: () => void;
  onRetryFailedEmails: () => void;
  onOpenVietQr?: () => void;
}

function formatSourceStatusLabel(item: HrGuidedSourceDisplayItem): string {
  if (item.status === 'ready') {
    return t('hr.payrollClose.guided.source.status.ready');
  }
  if (item.status === 'pending') {
    return t('hr.payrollClose.guided.source.status.pending', {
      count: String(item.pendingCount),
    });
  }
  return t('hr.payrollClose.guided.source.status.missing');
}

function formatSourceDetail(
  item: HrGuidedSourceDisplayItem,
  state: HrPayrollGuidedStateResult,
): string {
  const { sources } = state.inputs;
  switch (item.kind) {
    case 'timesheet': {
      const statusKey =
        sources.timesheetStatus === 'locked'
          ? 'hr.payrollClose.timesheet.locked'
          : sources.timesheetStatus === 'published'
            ? 'hr.payrollClose.timesheet.published'
            : sources.timesheetStatus === 'draft'
              ? 'hr.payrollClose.timesheet.draft'
              : 'hr.payrollClose.timesheet.unopened';
      return t(statusKey);
    }
    case 'leave_ot':
      return t('hr.payrollClose.guided.source.leaveOtDetail', {
        leaveApproved: String(sources.leaveApproved),
        leavePending: String(sources.leavePending),
        otApproved: String(sources.overtimeApproved),
        otPending: String(sources.overtimePending),
      });
    case 'expenses_advances':
      return t('hr.payrollClose.guided.source.expensesAdvancesDetail', {
        pending: String(sources.stage6bPendingSync),
        allowances: String(sources.stage8cAllowances),
      });
    case 'scheduled_pay_changes':
      return sources.scheduledPayChangesDue > 0
        ? t('hr.payrollClose.guided.source.scheduledPayDueDetail', {
            count: String(sources.scheduledPayChangesDue),
          })
        : t('hr.payrollClose.guided.source.scheduledPayClearDetail');
    case 'global_deductions':
      return t('hr.payrollClose.guided.source.globalDeductionsDetail', {
        count: String(sources.globalDeductionRulesCount),
      });
    case 'attendance_pay':
      return item.status === 'ready'
        ? t('hr.payrollClose.guided.source.status.ready')
        : t('hr.payrollClose.guided.source.countPending', { count: String(item.pendingCount) });
    case 'commissions':
      return t('hr.payrollClose.guided.source.countPending', {
        count: String(sources.unsyncedCommissions),
      });
  }
}

export function HrGuidedPayrollWizardCard(props: HrGuidedPayrollWizardCardProps) {
  const {
    state,
    aiStatus,
    loading,
    errorReason,
    locale,
    currency,
    localizationPack,
    isReadOnly,
    activeStep,
    onSelectStep,
    onReloadState,
    onFocusOnboardingBlockers,
    onFocusScheduledPayChanges,
    syncBusy,
    syncResult,
    syncError,
    onSyncAll,
    briefBusy,
    briefResult,
    briefError,
    onGenerateBrief,
    acceptFlags,
    onToggleAcceptFlags,
    approveBusy,
    approveError,
    approveErrorReason,
    approveSuccessMonth,
    onApproveRun,
    sendEmails,
    onToggleSendEmails,
    notifyChat,
    onToggleNotifyChat,
    publishBusy,
    publishResult,
    publishError,
    onPublishPayslips,
    onRetryFailedEmails,
    onOpenVietQr,
  } = props;

  const palette = usePalette();
  const [outliersOnly, setOutliersOnly] = useState(true);
  const [expandedRowEmployeeId, setExpandedRowEmployeeId] = useState<string | null>(null);
  const [visibleRowLimit, setVisibleRowLimit] = useState(25);

  const stateRunId = state?.inputs.run.runId ?? '';
  useEffect(() => {
    setExpandedRowEmployeeId(null);
    setOutliersOnly(true);
    setVisibleRowLimit(25);
  }, [stateRunId]);

  const effectivePack = state?.inputs.run.localizationPack ?? localizationPack;
  const isGlobal = isGlobalHrPack(effectivePack);
  const effectiveCurrency = state?.inputs.run.currency || currency;

  const sourceItems = useMemo(
    () => (state ? buildGuidedSourceItems(state.inputs.sources, effectivePack) : []),
    [state, effectivePack],
  );

  const outlierCount = useMemo(
    () => (state ? state.variance.rows.filter(isGuidedVarianceOutlier).length : 0),
    [state],
  );

  const visibleVarianceRows = useMemo(
    () => (state ? filterGuidedVarianceRows(state.variance.rows, outliersOnly) : []),
    [state, outliersOnly],
  );

  const retryableEmailFailures = countGuidedRetryableEmailFailures(publishResult, state);
  const runMeta = state?.inputs.run ?? null;
  const hasRun = Boolean(runMeta?.runId);
  const isRunApproved = runMeta?.status === 'approved';
  const isRunApprovedOrLater =
    runMeta?.status === 'approved' || runMeta?.status === 'paid' || runMeta?.status === 'closed';
  const showStaleReloadBtn =
    approveErrorReason === 'run-changed' ||
    approveErrorReason === 'run-stale' ||
    approveErrorReason === 'conflict' ||
    approveErrorReason === 'invalid-fingerprint';

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.primary, backgroundColor: palette.surface, gap: 12 },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.payrollClose.guided.title')}
          </Text>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {isGlobal
              ? t('hr.payrollClose.guided.globalSubtitle', { currency: effectiveCurrency })
              : t('hr.payrollClose.guided.subtitle')}
          </Text>
        </View>
        {state ? (
          <Badge
            tone="info"
            label={t('hr.payrollClose.guided.recommendedBadge', {
              step: String(state.recommendedStep),
            })}
          />
        ) : null}
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tablist"
        style={{ flexGrow: 0 }}
        contentContainerStyle={styles.actionsRow}
      >
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.payrollClose.guided.step1Chip')}
          selected={activeStep === 1}
          onPress={() => onSelectStep(1)}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.payrollClose.guided.step2Chip')}
          selected={activeStep === 2}
          onPress={() => onSelectStep(2)}
        />
        <ChoiceChip
          accessibilityRole="tab"
          label={t('hr.payrollClose.guided.step3Chip')}
          selected={activeStep === 3}
          onPress={() => onSelectStep(3)}
        />
      </ScrollView>

      {loading && !state ? (
        <View style={{ paddingVertical: 14, alignItems: 'center', gap: 8 }}>
          <ActivityIndicator accessibilityLabel={t('hr.payrollClose.guided.loading')} />
          <Body tone="muted">{t('hr.payrollClose.guided.loading')}</Body>
        </View>
      ) : errorReason && !state ? (
        <Banner tone="danger">
          <Body tone="danger">{t(payrollCloseFailureMessageKey(errorReason))}</Body>
          <SecondaryButton
            label={t('hr.payrollClose.guided.step3.reloadStaleBtn')}
            disabled={isReadOnly}
            onPress={onReloadState}
          />
        </Banner>
      ) : state ? (
        <>
          {errorReason ? (
            <Banner tone="danger">
              <Body tone="danger">{t(payrollCloseFailureMessageKey(errorReason))}</Body>
              <SecondaryButton
                label={t('hr.payrollClose.guided.step3.reloadStaleBtn')}
                disabled={isReadOnly}
                onPress={onReloadState}
              />
            </Banner>
          ) : null}
          {activeStep === 1 ? (
            <View style={{ gap: 10 }}>
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.payrollClose.guided.step1.heading')}
              </Text>

              {!hasRun ? (
                <Banner tone="info">
                  <Body tone="muted">
                    {t('hr.payrollClose.guided.step1.noRunHint', { month: state.month })}
                  </Body>
                </Banner>
              ) : null}

              {state.inputs.sources.scheduledPayChangesDue > 0 ? (
                <Banner tone="danger">
                  <Text style={[styles.body, { color: palette.danger, fontWeight: '600' }]}>
                    {t('hr.payrollClose.guided.step1.scheduledPayTitle', {
                      count: String(state.inputs.sources.scheduledPayChangesDue),
                    })}
                  </Text>
                  <Body tone="muted">
                    {t('hr.payrollClose.guided.step1.scheduledPayHint', {
                      count: String(state.inputs.sources.scheduledPayChangesDue),
                      month: state.month,
                    })}
                  </Body>
                  {onFocusScheduledPayChanges ? (
                    <SecondaryButton
                      label={t('hr.payrollClose.guided.step1.scheduledPayBtn', {
                        count: String(state.inputs.sources.scheduledPayChangesDue),
                      })}
                      onPress={onFocusScheduledPayChanges}
                    />
                  ) : null}
                </Banner>
              ) : null}

              {state.inputs.onboardingBlockersTotal > 0 ? (
                <Banner tone="warn">
                  <Text style={[styles.body, { color: palette.warning, fontWeight: '600' }]}>
                    {t('hr.payrollClose.guided.step1.blockersTitle', {
                      count: String(state.inputs.onboardingBlockersTotal),
                    })}
                  </Text>
                  <Body tone="muted">{t('hr.payrollClose.guided.step1.blockersHint')}</Body>
                  <View style={{ gap: 4 }}>
                    {state.inputs.onboardingBlockers.slice(0, 5).map((blocker) => (
                      <Text
                        key={blocker.employeeId}
                        style={[styles.meta, { color: palette.text }]}
                      >
                        {`- ${blocker.displayName} (${blocker.completenessDone}/${blocker.completenessTotal})`}
                      </Text>
                    ))}
                    {state.inputs.onboardingBlockersTotal > 5 ||
                    state.inputs.onboardingBlockersTruncated ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.payrollClose.guided.step1.blockersMore', {
                          count: String(
                            Math.max(
                              1,
                              state.inputs.onboardingBlockersTotal -
                                Math.min(5, state.inputs.onboardingBlockers.length),
                            ),
                          ),
                        })}
                      </Text>
                    ) : null}
                  </View>
                  {onFocusOnboardingBlockers ? (
                    <SecondaryButton
                      label={t('hr.payrollClose.guided.step1.blockersBtn', {
                        count: String(state.inputs.onboardingBlockersTotal),
                      })}
                      onPress={onFocusOnboardingBlockers}
                    />
                  ) : null}
                </Banner>
              ) : null}

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('hr.payrollClose.guided.step1.sourcesHeading')}
              </Text>
              <View style={{ gap: 8 }}>
                {sourceItems.map((item) => (
                  <View
                    key={item.kind}
                    style={[
                      styles.banner,
                      { borderColor: palette.border, backgroundColor: palette.background, gap: 4 },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                        {t(guidedSourceLabelKey(item.kind))}
                      </Text>
                      <Badge
                        tone={guidedSourceStatusTone(item.status)}
                        label={formatSourceStatusLabel(item)}
                      />
                    </View>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {formatSourceDetail(item, state)}
                    </Text>
                  </View>
                ))}
              </View>

              {isRunApprovedOrLater ? (
                <Body tone="muted">{t('hr.payrollClose.guided.step1.lockedRunNote')}</Body>
              ) : (
                <PrimaryButton
                  label={
                    syncBusy
                      ? t('hr.payrollClose.guided.step1.syncingBtn')
                      : hasRun
                        ? t('hr.payrollClose.guided.step1.syncAllBtn')
                        : t('hr.payrollClose.guided.step1.syncAllOpenBtn')
                  }
                  busy={syncBusy}
                  disabled={isReadOnly || syncBusy}
                  onPress={onSyncAll}
                />
              )}

              {syncError ? (
                <Banner tone="danger">
                  <Body tone="danger">{syncError}</Body>
                </Banner>
              ) : null}

              {syncResult ? (
                <Banner tone="info">
                  {syncResult.openedRun ? (
                    <Body>
                      {t('hr.payrollClose.guided.step1.syncOpenedNote', {
                        month: syncResult.month,
                      })}
                    </Body>
                  ) : null}
                  <Body>
                    {t('hr.payrollClose.guided.step1.syncResult', {
                      updated: String(syncResult.totalUpdatedLines),
                      skipped: String(syncResult.totalSkippedManualOverrides),
                    })}
                  </Body>
                </Banner>
              ) : null}

              <SecondaryButton
                label={t('hr.payrollClose.guided.step1.nextBtn')}
                onPress={() => onSelectStep(2)}
              />
            </View>
          ) : null}

          {activeStep === 2 ? (
            <View style={{ gap: 10 }}>
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.payrollClose.guided.step2.heading')}
              </Text>

              {!state.variance.hasRun ? (
                <View style={{ gap: 8 }}>
                  <Body tone="muted">{t('hr.payrollClose.guided.step2.noRunHint')}</Body>
                  <SecondaryButton
                    label={t('hr.payrollClose.guided.step2.backToStep1Btn')}
                    onPress={() => onSelectStep(1)}
                  />
                </View>
              ) : (
                <>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {state.variance.baselineMonth
                      ? t('hr.payrollClose.guided.step2.baselineLabel', {
                          month: state.variance.baselineMonth,
                        })
                      : t('hr.payrollClose.guided.step2.firstRunLabel')}
                  </Text>

                  <View
                    style={[
                      styles.banner,
                      { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.payrollClose.guided.step2.kpiNet')}
                      </Text>
                      <Text style={[styles.amount, { color: palette.text }]}>
                        {formatHrMoney(state.variance.totals.net.current, effectiveCurrency, locale)}
                      </Text>
                    </View>
                    {state.variance.baselineMonth ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {`${formatSignedVndDelta(state.variance.totals.net.deltaAmount, locale, effectiveCurrency)}${
                          formatSignedPercentDelta(state.variance.totals.net.deltaPercent, locale)
                            ? ` (${formatSignedPercentDelta(state.variance.totals.net.deltaPercent, locale)})`
                            : ''
                        }`}
                      </Text>
                    ) : null}

                    <View style={styles.row}>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.payrollClose.guided.step2.kpiGross')}
                      </Text>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {formatHrMoney(
                          state.variance.totals.gross.current,
                          effectiveCurrency,
                          locale,
                        )}
                      </Text>
                    </View>

                    <View style={styles.row}>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.payrollClose.guided.step2.kpiEmployerCost')}
                      </Text>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {formatHrMoney(
                          state.variance.totals.employerCost.current,
                          effectiveCurrency,
                          locale,
                        )}
                      </Text>
                    </View>

                    <View style={styles.row}>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.payrollClose.guided.step2.kpiHeadcount')}
                      </Text>
                      <Text style={[styles.meta, { color: palette.text }]}>
                        {t('hr.payrollClose.guided.step2.headcountMeta', {
                          current: String(state.variance.headcount.current),
                          prior: String(state.variance.headcount.baseline),
                          newHires: String(state.variance.headcount.joiners),
                          leavers: String(state.variance.headcount.leavers),
                        })}
                      </Text>
                    </View>
                  </View>

                  <View style={[styles.divider, { backgroundColor: palette.border }]} />

                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {t('hr.payrollClose.guided.step2.checksHeading')}
                    </Text>
                    <Badge tone="info" label={t('hr.payrollClose.guided.step2.zeroCostBadge')} />
                  </View>
                  <Body tone="muted">{t('hr.payrollClose.guided.step2.checksParityNote')}</Body>

                  <View style={styles.actionsRow}>
                    {state.variance.checks.map((check) => (
                      <Badge
                        key={check.code}
                        tone={guidedCheckTone(check)}
                        label={t(guidedCheckLabelKey(check.code), { count: String(check.count) })}
                      />
                    ))}
                  </View>

                  <View style={{ gap: 4 }}>
                    {state.variance.checks.map((check) => (
                      <Text
                        key={`guided-check-text:${check.code}`}
                        style={[
                          styles.meta,
                          {
                            color:
                              check.severity === 'block'
                                ? palette.danger
                                : check.severity === 'warn'
                                  ? palette.warning
                                  : palette.muted,
                          },
                        ]}
                      >
                        {`- ${locale === 'en' ? check.summaryEn : check.summaryVi}`}
                      </Text>
                    ))}
                  </View>

                  {state.inputs.sources.scheduledPayChangesDue > 0 && onFocusScheduledPayChanges ? (
                    <SecondaryButton
                      label={t('hr.payrollClose.guided.step1.scheduledPayBtn', {
                        count: String(state.inputs.sources.scheduledPayChangesDue),
                      })}
                      onPress={onFocusScheduledPayChanges}
                    />
                  ) : null}

                  <Badge tone="info" label={t('hr.payrollClose.guided.ly.privacyBadge')} />
                  {aiStatus?.aiStopped || aiStatus?.aiBudgetSpent ? (
                    <Body tone="muted">{t('hr.payrollClose.guided.ly.aiOffNotice')}</Body>
                  ) : null}

                  <PrimaryButton
                    label={
                      briefBusy
                        ? t('hr.payrollClose.guided.ly.busyBtn')
                        : t('hr.payrollClose.guided.ly.btn')
                    }
                    busy={briefBusy}
                    disabled={isReadOnly || briefBusy}
                    onPress={onGenerateBrief}
                  />

                  {briefError ? (
                    <Banner tone="warn">
                      <Body tone="warning">{briefError}</Body>
                    </Banner>
                  ) : null}

                  {briefResult ? (
                    <View
                      style={[
                        styles.banner,
                        { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
                      ]}
                    >
                      <View style={styles.actionsRow}>
                        <Badge
                          tone={briefResult.ai.ok ? 'warn' : 'info'}
                          label={t('hr.payrollClose.guided.ly.taintedBadge')}
                        />
                        <Badge
                          tone={guidedBriefAiReasonTone(briefResult.ai.reason)}
                          label={t(guidedBriefAiReasonMessageKey(briefResult.ai.reason))}
                        />
                      </View>
                      <Body>{briefResult.summary}</Body>
                      {briefResult.highlights.length > 0 ? (
                        <View style={{ gap: 4 }}>
                          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                            {t('hr.payrollClose.guided.ly.highlightsTitle')}
                          </Text>
                          {briefResult.highlights.map((line, idx) => (
                            <Text key={`gb-hl-${idx}`} style={[styles.meta, { color: palette.text }]}>
                              {`- ${line}`}
                            </Text>
                          ))}
                        </View>
                      ) : null}
                      {briefResult.nextActions.length > 0 ? (
                        <View style={{ gap: 4 }}>
                          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                            {t('hr.payrollClose.guided.ly.nextActionsTitle')}
                          </Text>
                          {briefResult.nextActions.map((line, idx) => (
                            <Text
                              key={`gb-act-${idx}`}
                              style={[styles.meta, { color: palette.text }]}
                            >
                              {`- ${line}`}
                            </Text>
                          ))}
                        </View>
                      ) : null}
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.payrollClose.ly.disclaimer')}
                      </Text>
                    </View>
                  ) : null}

                  <View style={[styles.divider, { backgroundColor: palette.border }]} />

                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {t('hr.payrollClose.guided.step2.rowsHeading', {
                      count: String(state.variance.totalRowCount),
                    })}
                  </Text>

                  <View style={styles.actionsRow}>
                    <ChoiceChip
                      label={t('hr.payrollClose.guided.step2.filterOutliers', {
                        count: String(outlierCount),
                      })}
                      selected={outliersOnly}
                      onPress={() => {
                        setOutliersOnly(true);
                        setVisibleRowLimit(25);
                      }}
                    />
                    <ChoiceChip
                      label={t('hr.payrollClose.guided.step2.filterAll', {
                        count: String(state.variance.rows.length),
                      })}
                      selected={!outliersOnly}
                      onPress={() => {
                        setOutliersOnly(false);
                        setVisibleRowLimit(25);
                      }}
                    />
                  </View>

                  {state.variance.truncated ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('hr.payrollClose.guided.step2.truncatedHint', {
                        total: String(state.variance.totalRowCount),
                      })}
                    </Text>
                  ) : null}

                  {visibleVarianceRows.length === 0 ? (
                    <Body tone="muted">
                      {outliersOnly
                        ? t('hr.payrollClose.guided.step2.rowsEmptyOutliers')
                        : t('hr.payrollClose.guided.step2.rowsEmptyAll')}
                    </Body>
                  ) : (
                    <View style={{ gap: 8 }}>
                      {visibleVarianceRows.slice(0, visibleRowLimit).map((row) => {
                        const isExpanded = expandedRowEmployeeId === row.employeeId;
                        const pctText = formatSignedPercentDelta(row.deltaPercent, locale);
                        return (
                          <View
                            key={row.employeeId}
                            style={[
                              styles.banner,
                              {
                                borderColor: isGuidedVarianceOutlier(row)
                                  ? palette.warning
                                  : palette.border,
                                backgroundColor: palette.background,
                                gap: 6,
                              },
                            ]}
                          >
                            <View style={styles.row}>
                              <Text
                                style={[
                                  styles.body,
                                  { color: palette.text, fontWeight: '600', flex: 1 },
                                ]}
                              >
                                {row.employeeName}
                              </Text>
                              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                                {`${formatSignedVndDelta(row.deltaNet, locale, effectiveCurrency)}${
                                  pctText ? ` (${pctText})` : ''
                                }`}
                              </Text>
                            </View>
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('hr.payrollClose.guided.step2.rowPriorNet', {
                                prior: formatHrMoney(row.priorNet, effectiveCurrency, locale),
                                current: formatHrMoney(row.currentNet, effectiveCurrency, locale),
                              })}
                            </Text>
                            {row.reasons.length > 0 ? (
                              <View style={styles.actionsRow}>
                                {row.reasons.map((reason) => (
                                  <Badge
                                    key={`${row.employeeId}:${reason}`}
                                    tone={reason === 'refused_line' ? 'danger' : 'warn'}
                                    label={t(guidedVarianceReasonLabelKey(reason))}
                                  />
                                ))}
                              </View>
                            ) : null}
                            <SecondaryButton
                              label={
                                isExpanded
                                  ? t('hr.payrollClose.guided.step2.rowCollapseBtn')
                                  : t('hr.payrollClose.guided.step2.rowExpandBtn')
                              }
                              expanded={isExpanded}
                              onPress={() =>
                                setExpandedRowEmployeeId((prev) =>
                                  prev === row.employeeId ? null : row.employeeId,
                                )
                              }
                            />
                            {isExpanded ? (
                              <View style={{ gap: 4, paddingTop: 4 }}>
                                <Text style={[styles.meta, { color: palette.text }]}>
                                  {t('hr.payrollClose.guided.step2.deltaBase', {
                                    amount: formatSignedVndDelta(
                                      row.componentDeltas.baseWage,
                                      locale,
                                      effectiveCurrency,
                                    ),
                                  })}
                                </Text>
                                <Text style={[styles.meta, { color: palette.text }]}>
                                  {t('hr.payrollClose.guided.step2.deltaAllowances', {
                                    amount: formatSignedVndDelta(
                                      row.componentDeltas.allowances,
                                      locale,
                                      effectiveCurrency,
                                    ),
                                  })}
                                </Text>
                                <Text style={[styles.meta, { color: palette.text }]}>
                                  {t('hr.payrollClose.guided.step2.deltaOt', {
                                    amount: formatSignedVndDelta(
                                      row.componentDeltas.overtimeAndNight,
                                      locale,
                                      effectiveCurrency,
                                    ),
                                  })}
                                </Text>
                                <Text style={[styles.meta, { color: palette.text }]}>
                                  {t('hr.payrollClose.guided.step2.deltaBonus', {
                                    amount: formatSignedVndDelta(
                                      row.componentDeltas.bonusAndRetro,
                                      locale,
                                      effectiveCurrency,
                                    ),
                                  })}
                                </Text>
                                <Text style={[styles.meta, { color: palette.text }]}>
                                  {t('hr.payrollClose.guided.step2.deltaLeave', {
                                    amount: formatSignedVndDelta(
                                      row.componentDeltas.leaveAndBhxhReduction,
                                      locale,
                                      effectiveCurrency,
                                    ),
                                  })}
                                </Text>
                                <Text style={[styles.meta, { color: palette.text }]}>
                                  {t(
                                    isGlobal
                                      ? 'hr.payrollClose.guided.step2.deltaWithholding'
                                      : 'hr.payrollClose.guided.step2.deltaTax',
                                    {
                                      amount: formatSignedVndDelta(
                                        row.componentDeltas.pitAndInsurance,
                                        locale,
                                        effectiveCurrency,
                                      ),
                                    },
                                  )}
                                </Text>
                                <Text style={[styles.meta, { color: palette.text }]}>
                                  {t('hr.payrollClose.guided.step2.deltaDeductions', {
                                    amount: formatSignedVndDelta(
                                      row.componentDeltas.deductionsAndAdvance,
                                      locale,
                                      effectiveCurrency,
                                    ),
                                  })}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                        );
                      })}
                      {visibleVarianceRows.length > visibleRowLimit ? (
                        <SecondaryButton
                          label={t('hr.payrollClose.guided.step2.showMoreRowsBtn', {
                            shown: String(visibleRowLimit),
                            total: String(visibleVarianceRows.length),
                          })}
                          onPress={() => setVisibleRowLimit((prev) => prev + 25)}
                        />
                      ) : null}
                    </View>
                  )}

                  <SecondaryButton
                    label={t('hr.payrollClose.guided.step2.nextBtn')}
                    onPress={() => onSelectStep(3)}
                  />
                </>
              )}
            </View>
          ) : null}

          {activeStep === 3 ? (
            <View style={{ gap: 10 }}>
              <Text style={[styles.cardTitle, { color: palette.text }]}>
                {t('hr.payrollClose.guided.step3.heading')}
              </Text>

              {!hasRun ? (
                <View style={{ gap: 8 }}>
                  <Body tone="muted">{t('hr.payrollClose.guided.step3.noRunHint')}</Body>
                  <SecondaryButton
                    label={t('hr.payrollClose.guided.step2.backToStep1Btn')}
                    onPress={() => onSelectStep(1)}
                  />
                </View>
              ) : (
                <>
                  <View
                    style={[
                      styles.banner,
                      { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                        {t('hr.payrollClose.guided.step3.approveHeading')}
                      </Text>
                      {isRunApprovedOrLater ? (
                        <Badge
                          tone="success"
                          label={t('hr.payrollClose.guided.step3.approvedBadge')}
                        />
                      ) : null}
                    </View>

                    {!isRunApprovedOrLater ? (
                      <>
                        {state.finalize.refusedCount > 0 ? (
                          <Banner tone="danger">
                            <Body tone="danger">
                              {t('hr.payrollClose.guided.step3.blockersRefused', {
                                count: String(state.finalize.refusedCount),
                              })}
                            </Body>
                          </Banner>
                        ) : null}
                        {state.finalize.staleCount > 0 ? (
                          <Banner tone="warn">
                            <Body tone="warning">
                              {t('hr.payrollClose.guided.step3.blockersStale', {
                                count: String(state.finalize.staleCount),
                              })}
                            </Body>
                          </Banner>
                        ) : null}
                        {state.finalize.blockingRulesCount > 0 ? (
                          <Banner tone="warn">
                            <Body tone="warning">
                              {t('hr.payrollClose.guided.step3.blockersRules', {
                                count: String(state.finalize.blockingRulesCount),
                              })}
                            </Body>
                          </Banner>
                        ) : null}
                        {state.inputs.run.obstacles.includes('no_lines') ? (
                          <Banner tone="warn">
                            <Body tone="warning">
                              {t('hr.payrollClose.guided.step3.blockersNoLines')}
                            </Body>
                          </Banner>
                        ) : null}
                        {state.inputs.run.obstacles.includes('unsynced_commissions') ? (
                          <Banner tone="warn">
                            <Body tone="warning">
                              {t('hr.payrollClose.guided.step3.blockersUnsyncedCommissions')}
                            </Body>
                          </Banner>
                        ) : null}
                        {state.inputs.run.obstacles.includes('scheduled_pay_changes_due') ? (
                          <Banner tone="danger">
                            <Body tone="danger">
                              {t('hr.payrollClose.guided.step3.blockersScheduledPayChanges', {
                                count: String(state.inputs.sources.scheduledPayChangesDue),
                              })}
                            </Body>
                            {onFocusScheduledPayChanges ? (
                              <SecondaryButton
                                label={t('hr.payrollClose.guided.step1.scheduledPayBtn', {
                                  count: String(state.inputs.sources.scheduledPayChangesDue),
                                })}
                                onPress={onFocusScheduledPayChanges}
                              />
                            ) : null}
                          </Banner>
                        ) : null}
                        {state.finalize.staleCount > 0 ||
                        state.inputs.run.obstacles.includes('no_lines') ||
                        state.inputs.run.obstacles.includes('unsynced_commissions') ||
                        state.inputs.run.obstacles.includes('scheduled_pay_changes_due') ? (
                          <SecondaryButton
                            label={t('hr.payrollClose.guided.step2.backToStep1Btn')}
                            onPress={() => onSelectStep(1)}
                          />
                        ) : null}
                        {state.finalize.requiresFlagAck ? (
                          <CheckboxRow
                            label={t('hr.payrollClose.guided.step3.flagAckLabel')}
                            checked={acceptFlags}
                            disabled={isReadOnly || approveBusy}
                            onToggle={onToggleAcceptFlags}
                          />
                        ) : null}

                        <PrimaryButton
                          label={
                            approveBusy
                              ? t('hr.payrollClose.guided.step3.approvingBtn')
                              : t('hr.payrollClose.guided.step3.approveBtn')
                          }
                          busy={approveBusy}
                          disabled={
                            isReadOnly ||
                            approveBusy ||
                            !state.finalize.canApprove ||
                            !runMeta?.fingerprint ||
                            (state.finalize.requiresFlagAck && !acceptFlags)
                          }
                          onPress={onApproveRun}
                        />
                      </>
                    ) : null}

                    {approveSuccessMonth ? (
                      <Banner tone="info">
                        <Body>
                          {t('hr.payrollClose.guided.step3.approvedSuccess', {
                            month: approveSuccessMonth,
                          })}
                        </Body>
                      </Banner>
                    ) : null}

                    {approveError ? (
                      <Banner tone="danger">
                        <Body tone="danger">{approveError}</Body>
                        {showStaleReloadBtn ? (
                          <SecondaryButton
                            label={t('hr.payrollClose.guided.step3.reloadStaleBtn')}
                            disabled={isReadOnly}
                            onPress={onReloadState}
                          />
                        ) : null}
                      </Banner>
                    ) : null}
                  </View>

                  <View
                    style={[
                      styles.banner,
                      { borderColor: palette.border, backgroundColor: palette.background, gap: 8 },
                    ]}
                  >
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                      {t('hr.payrollClose.guided.step3.publishHeading')}
                    </Text>

                    {!isRunApprovedOrLater ? (
                      <Body tone="muted">{t('hr.payrollClose.guided.step3.publishLockedHint')}</Body>
                    ) : (
                      <>
                        <Text style={[styles.meta, { color: palette.text }]}>
                          {t('hr.payrollClose.guided.step3.receiptSummary', {
                            published: String(state.finalize.payslips.receipts.publishedCount),
                            total: String(state.finalize.payslips.receipts.eligibleCount),
                            confirmed: String(state.finalize.payslips.receipts.confirmedCount),
                            disputed: String(state.finalize.payslips.receipts.disputedCount),
                          })}
                        </Text>
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('hr.payrollClose.guided.step3.emailSummary', {
                            sent: String(state.finalize.payslips.email.sent),
                            queued: String(state.finalize.payslips.email.queued),
                            failed: String(state.finalize.payslips.email.failed),
                            noEmail: String(state.finalize.payslips.email.skippedNoEmail),
                          })}
                        </Text>
                        {state.finalize.payslips.chat.enabledChannelsCount > 0 ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('hr.payrollClose.guided.step3.chatSummary', {
                              notified: String(state.finalize.payslips.chat.notifiedCount),
                              optedIn: String(state.finalize.payslips.chat.optedInCount),
                            })}
                          </Text>
                        ) : null}

                        <Body tone="muted">
                          {t('hr.payrollClose.guided.step3.receiptDefaultNote')}
                        </Body>

                        <CheckboxRow
                          label={t('hr.payrollClose.guided.step3.sendEmailsToggle')}
                          checked={sendEmails}
                          disabled={isReadOnly || publishBusy}
                          onToggle={onToggleSendEmails}
                        />

                        {state.finalize.payslips.chat.enabledChannelsCount > 0 &&
                        state.finalize.payslips.chat.optedInCount > 0 ? (
                          <CheckboxRow
                            label={t('hr.payrollClose.guided.step3.notifyChatToggle', {
                              count: String(state.finalize.payslips.chat.optedInCount),
                            })}
                            checked={notifyChat}
                            disabled={isReadOnly || publishBusy}
                            onToggle={onToggleNotifyChat}
                          />
                        ) : null}

                        <PrimaryButton
                          label={
                            publishBusy
                              ? t('hr.payrollClose.guided.step3.publishingBtn')
                              : t('hr.payrollClose.guided.step3.publishBtn')
                          }
                          busy={publishBusy}
                          disabled={isReadOnly || publishBusy}
                          onPress={onPublishPayslips}
                        />

                        {retryableEmailFailures > 0 ? (
                          <SecondaryButton
                            label={t('hr.payrollClose.guided.step3.retryFailedEmailBtn', {
                              count: String(retryableEmailFailures),
                            })}
                            disabled={isReadOnly || publishBusy}
                            onPress={onRetryFailedEmails}
                          />
                        ) : null}

                        {publishError ? (
                          <Banner tone="danger">
                            <Body tone="danger">{publishError}</Body>
                          </Banner>
                        ) : null}

                        {publishResult ? (
                          <Banner tone="info">
                            <Body>
                              {t('hr.payrollClose.guided.step3.publishResult', {
                                published: String(publishResult.receiptsPublished),
                                already: String(publishResult.receiptsAlreadyPublished),
                                emailsQueued: String(publishResult.emailsQueued),
                                emailsAlready: String(publishResult.emailsAlreadySent),
                                emailsFailed: String(publishResult.emailsSkippedFailed),
                                chatQueued: String(publishResult.chatQueued),
                              })}
                            </Body>
                          </Banner>
                        ) : null}
                      </>
                    )}
                  </View>

                  <View
                    style={[
                      styles.banner,
                      { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
                    ]}
                  >
                    <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                      {t('hr.payrollClose.guided.step3.payoutHeading')}
                    </Text>
                    <Text style={[styles.meta, { color: palette.text }]}>
                      {t('hr.payrollClose.guided.step3.payoutSummary', {
                        ready: String(state.finalize.payout.bankReadyCount),
                        payable: String(state.finalize.payout.payableCount),
                        missing: String(state.finalize.payout.missingBankCount),
                      })}
                    </Text>
                    {state.finalize.payout.financeInstalled ? (
                      <View style={styles.actionsRow}>
                        <Badge
                          tone={state.finalize.payout.glPosted ? 'success' : 'info'}
                          label={t(
                            state.finalize.payout.glPosted
                              ? 'hr.payrollClose.guided.step3.glPostedYes'
                              : 'hr.payrollClose.guided.step3.glPostedNo',
                          )}
                        />
                      </View>
                    ) : null}
                    {state.finalize.payout.showVietQr && !isGlobal && onOpenVietQr ? (
                      <SecondaryButton
                        label={t('hr.payrollClose.guided.step3.openVietQrBtn')}
                        disabled={isReadOnly || !isRunApproved}
                        onPress={onOpenVietQr}
                      />
                    ) : isGlobal ? (
                      <Body tone="muted">
                        {t('hr.payrollClose.guided.step3.globalPayoutNote', {
                          currency: effectiveCurrency,
                        })}
                      </Body>
                    ) : null}
                  </View>
                </>
              )}
            </View>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
