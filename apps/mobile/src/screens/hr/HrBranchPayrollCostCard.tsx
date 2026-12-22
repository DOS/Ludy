// SPDX-License-Identifier: AGPL-3.0-only
// Owner/Admin biometric-gated Actual Branch Payroll Cost & Cross-Branch Floater summary card
// (issue #10362, docs/plan/payroll.md section 38).
// Automatically hidden when hasBranches === false (0 configured branches).
// Uses decimal-string VND and percentage formatting only (zero JS float math) and deterministic
// zero-LLM Ly check highlights (full AI-off parity).

import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import type { MessageKey } from '../../i18n.ts';
import { t } from '../../runtime.ts';
import { Badge, Banner, Body, SecondaryButton } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { DEFAULT_HR_CURRENCY, formatHrMoney, resolveHrCurrency } from './currency.ts';
import { formatDecimalString } from './model.ts';
import {
  canAccessPayrollClose,
  deterministicCheckTone,
  formatDeterministicCheckSummary,
  formatSignedPercentDelta,
  formatSignedVndDelta,
  isNonZeroDecimalString,
  isPositiveDecimalString,
  payrollCloseFailureMessageKey,
  shouldShowBranchPayrollCostCard,
  type HrAttendancePayDeterministicCheck,
  type HrBranchPayrollCostResult,
  type PayrollCloseFailureReason,
} from './payroll-close-model.ts';

export interface HrBranchPayrollCostCardProps {
  role: OrgRole;
  locale: Locale;
  baseCurrency?: string;
  branchCost: HrBranchPayrollCostResult | null;
  errorReason: PayrollCloseFailureReason | null;
  isReadOnly: boolean;
  onRetry?: () => void;
}

const DEFAULT_VISIBLE_BRANCHES = 4;

function checkSeverityMessageKey(
  severity: HrAttendancePayDeterministicCheck['severity'],
): MessageKey {
  if (severity === 'critical') return 'hr.branchPayrollCost.checks.severity.critical';
  if (severity === 'warn') return 'hr.branchPayrollCost.checks.severity.warn';
  return 'hr.branchPayrollCost.checks.severity.info';
}

function momBadgeTone(rawDelta: string): 'warn' | 'success' | 'info' {
  const trimmed = rawDelta.trim();
  if (!isNonZeroDecimalString(trimmed)) return 'info';
  if (trimmed.startsWith('-')) return 'success';
  if (isPositiveDecimalString(trimmed)) return 'warn';
  return 'info';
}

export function HrBranchPayrollCostCard(props: HrBranchPayrollCostCardProps) {
  const {
    role,
    locale,
    baseCurrency = DEFAULT_HR_CURRENCY,
    branchCost,
    errorReason,
    isReadOnly,
    onRetry,
  } = props;
  const currency = resolveHrCurrency(baseCurrency);
  const palette = usePalette();
  const [showAllBranches, setShowAllBranches] = useState(false);

  useEffect(() => {
    setShowAllBranches(false);
  }, [branchCost?.runId, branchCost?.month]);

  if (!canAccessPayrollClose(role)) {
    return null;
  }

  if (errorReason && !branchCost) {
    return (
      <Banner tone="warn">
        <Body tone="warning">
          {errorReason === 'refused'
            ? t('hr.branchPayrollCost.error.loadFailed')
            : t(payrollCloseFailureMessageKey(errorReason))}
        </Body>
        {onRetry && !isReadOnly ? (
          <SecondaryButton label={t('home.retry')} onPress={onRetry} />
        ) : null}
      </Banner>
    );
  }

  // Zero-clutter guard: automatically hide when the org has 0 configured branches.
  if (!shouldShowBranchPayrollCostCard(branchCost)) {
    return null;
  }

  const visibleBranches = showAllBranches
    ? branchCost.branches
    : branchCost.branches.slice(0, DEFAULT_VISIBLE_BRANCHES);
  const hasMoreBranches = branchCost.branches.length > DEFAULT_VISIBLE_BRANCHES;
  const priorMonthPct = formatSignedPercentDelta(branchCost.priorMonth?.momDeltaPct, locale);
  const showAttendanceBonusTotal = isPositiveDecimalString(branchCost.totals.attendanceBonusVnd);
  const showPerDayTotal = isPositiveDecimalString(branchCost.totals.perDayAllowanceVnd);

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('hr.branchPayrollCost.title')}
          </Text>
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('hr.branchPayrollCost.subtitle')}
          </Text>
        </View>
        <Badge
          tone={branchCost.frozen && !branchCost.legacySnapshotMissing ? 'info' : 'warn'}
          label={
            branchCost.legacySnapshotMissing
              ? t('hr.branchPayrollCost.status.legacyMissing')
              : branchCost.frozen
                ? t('hr.branchPayrollCost.status.frozen')
                : t('hr.branchPayrollCost.status.draft')
          }
        />
      </View>

      {branchCost.legacySnapshotMissing ? (
        <Banner tone="warn">
          <Body tone="warning">{t('hr.branchPayrollCost.legacySnapshotWarning')}</Body>
        </Banner>
      ) : (
        <>
          <View style={{ gap: 4 }}>
            <View style={styles.row}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.branchPayrollCost.totals.employerCost')}
              </Text>
              <Text style={[styles.amount, { color: palette.text }]}>
                {formatHrMoney(branchCost.totals.employerCostVnd, currency, locale)}
              </Text>
            </View>
            <View style={styles.row}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.branchPayrollCost.totals.gross')}
              </Text>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {formatHrMoney(branchCost.totals.grossVnd, currency, locale)}
              </Text>
            </View>
            <View style={styles.row}>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('hr.branchPayrollCost.totals.net')}
              </Text>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {formatHrMoney(branchCost.totals.netVnd, currency, locale)}
              </Text>
            </View>
            {showAttendanceBonusTotal ? (
              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.branchPayrollCost.totals.attendanceBonus')}
                </Text>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {formatHrMoney(branchCost.totals.attendanceBonusVnd, currency, locale)}
                </Text>
              </View>
            ) : null}
            {showPerDayTotal ? (
              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('hr.branchPayrollCost.totals.perDayAllowance')}
                </Text>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {formatHrMoney(branchCost.totals.perDayAllowanceVnd, currency, locale)}
                </Text>
              </View>
            ) : null}
          </View>

          {branchCost.priorMonth ? (
            <View style={styles.actionsRow}>
              <Badge
                tone={momBadgeTone(branchCost.priorMonth.momDeltaVnd)}
                label={
                  priorMonthPct
                    ? t('hr.branchPayrollCost.totals.momBadgeWithPct', {
                        month: branchCost.priorMonth.month,
                        delta: formatSignedVndDelta(
                          branchCost.priorMonth.momDeltaVnd,
                          locale,
                          currency,
                        ),
                        pct: priorMonthPct,
                      })
                    : t('hr.branchPayrollCost.totals.momBadge', {
                        month: branchCost.priorMonth.month,
                        delta: formatSignedVndDelta(
                          branchCost.priorMonth.momDeltaVnd,
                          locale,
                          currency,
                        ),
                      })
                }
              />
            </View>
          ) : null}

          {visibleBranches.length > 0 ? (
            <View style={{ gap: 8 }}>
              {visibleBranches.map((row) => {
                const rowKey = row.workLocationId ?? `unassigned:${row.workLocationName}`;
                const rowPct = formatSignedPercentDelta(row.momDeltaPct, locale);
                const hasFloaterActivity =
                  isNonZeroDecimalString(row.floaterHoursLent) ||
                  isNonZeroDecimalString(row.floaterHoursBorrowed);
                return (
                  <View
                    key={rowKey}
                    style={[
                      styles.banner,
                      { borderColor: palette.border, backgroundColor: palette.background, gap: 6 },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text
                        style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}
                      >
                        {row.workLocationCode
                          ? `${row.workLocationName} (${row.workLocationCode})`
                          : row.workLocationName}
                      </Text>
                      <Text style={[styles.body, { color: palette.text, fontWeight: '700' }]}>
                        {formatHrMoney(row.employerCostVnd, currency, locale)}
                      </Text>
                    </View>

                    <View style={styles.actionsRow}>
                      <Badge
                        tone="info"
                        label={t('hr.branchPayrollCost.branch.employees', {
                          count: String(row.employeeCount),
                        })}
                      />
                      <Badge
                        tone="info"
                        label={
                          row.allocationMethod === 'hours_weighted'
                            ? t('hr.branchPayrollCost.branch.method.hoursWeighted')
                            : t('hr.branchPayrollCost.branch.method.homeLocation')
                        }
                      />
                      {row.momDeltaVnd !== null ? (
                        <Badge
                          tone={momBadgeTone(row.momDeltaVnd)}
                          label={
                            rowPct
                              ? t('hr.branchPayrollCost.branch.momDeltaWithPct', {
                                  delta: formatSignedVndDelta(row.momDeltaVnd, locale, currency),
                                  pct: rowPct,
                                })
                              : t('hr.branchPayrollCost.branch.momDelta', {
                                  delta: formatSignedVndDelta(row.momDeltaVnd, locale, currency),
                                })
                          }
                        />
                      ) : null}
                    </View>

                    {hasFloaterActivity ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('hr.branchPayrollCost.branch.floaterSummary', {
                          lentHours: formatDecimalString(row.floaterHoursLent, locale) || '0',
                          lentCost: formatHrMoney(row.floaterCostLentVnd, currency, locale),
                          borrowedHours:
                            formatDecimalString(row.floaterHoursBorrowed, locale) || '0',
                          borrowedCost: formatHrMoney(row.floaterCostBorrowedVnd, currency, locale),
                        })}
                      </Text>
                    ) : null}
                  </View>
                );
              })}

              {hasMoreBranches ? (
                <SecondaryButton
                  label={
                    showAllBranches
                      ? t('hr.branchPayrollCost.branch.showLess')
                      : t('hr.branchPayrollCost.branch.showAll', {
                          count: String(branchCost.branches.length),
                        })
                  }
                  expanded={showAllBranches}
                  onPress={() => setShowAllBranches((prev) => !prev)}
                />
              ) : null}
            </View>
          ) : null}

          {branchCost.floaterTransfers.length > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={[styles.divider, { backgroundColor: palette.border }]} />
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('hr.branchPayrollCost.floaters.heading', {
                  count: String(branchCost.floaterTransfers.length),
                })}
              </Text>
              {branchCost.floaterTransfers.map((tr, idx) => (
                <View
                  key={`${tr.fromWorkLocationId ?? 'u'}-${tr.toWorkLocationId ?? 'u'}-${idx}`}
                  style={[
                    styles.banner,
                    { borderColor: palette.border, backgroundColor: palette.background, gap: 2 },
                  ]}
                >
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('hr.branchPayrollCost.floaters.rowTitle', {
                      from: tr.fromWorkLocationName,
                      to: tr.toWorkLocationName,
                    })}
                  </Text>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('hr.branchPayrollCost.floaters.rowMeta', {
                      employees: String(tr.floaterEmployeeCount),
                      hours: formatDecimalString(tr.hours, locale) || '0',
                      cost: formatHrMoney(tr.costVnd, currency, locale),
                    })}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </>
      )}

      {branchCost.deterministicChecks.length > 0 ? (
        <View style={{ gap: 6 }}>
          <View style={[styles.divider, { backgroundColor: palette.border }]} />
          <View style={styles.row}>
            <Text style={[styles.meta, { color: palette.text, fontWeight: '600', flex: 1 }]}>
              {t('hr.branchPayrollCost.checks.heading')}
            </Text>
            <Badge tone="info" label={t('hr.attendancePay.sync.deterministicBadge')} />
          </View>
          {branchCost.deterministicChecks.map((check, idx) => (
            <View
              key={`${check.code}-${idx}`}
              style={[
                styles.banner,
                { borderColor: palette.border, backgroundColor: palette.background, gap: 4 },
              ]}
            >
              <View style={styles.actionsRow}>
                <Badge
                  tone={deterministicCheckTone(check.severity)}
                  label={t(checkSeverityMessageKey(check.severity))}
                />
              </View>
              <Text style={[styles.meta, { color: palette.text }]}>
                {formatDeterministicCheckSummary(check, locale)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}
