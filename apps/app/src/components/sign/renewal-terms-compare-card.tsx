// SPDX-License-Identifier: AGPL-3.0-only
// Structured commercial terms comparator card and side-by-side modal for renewal and addendum envelopes.
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { signApi, type SignEnvelopeDepositRecordContract } from '../../lib/sign-api.ts';
import {
  compareRenewalCommercialTerms,
  formatCompareMoneyDisplay,
  formatRenewalChangeBrief,
  type RenewalChangeBriefLabels,
  type RenewalComparisonReport,
} from '../../lib/sign-renewal-compare.ts';
import { toast } from '../../lib/toast.ts';

export interface RenewalTermsCompareCardProps {
  orgSlug: string;
  envelope: {
    id: string;
    title: string;
    parentEnvelopeId?: string | null | undefined;
    relationshipKind?: string | null | undefined;
    sourceKind?: string | null | undefined;
    status?: string | null | undefined;
  };
  currentDeposit?: SignEnvelopeDepositRecordContract | null | undefined;
  onOpenPdfDiff?: ((parentId: string) => void) | undefined;
}

function formatSignedInt(value: number): string {
  return value > 0 ? `+${String(value)}` : String(value);
}

function formatDateSpan(start: string | null, end: string | null, notSetLabel: string): string {
  if (start && end) return `${start} -> ${end}`;
  if (start) return start;
  if (end) return end;
  return notSetLabel;
}

export function RenewalComparisonTable({ report }: { report: RenewalComparisonReport }) {
  const t = useTranslations('sign.renewalCompare');
  const cv = report.contractValue;
  const tm = report.term;
  const rr = report.renewalRules;
  const dep = report.deposit;
  const inst = report.installments;
  const ms = report.milestones;

  const hasMilestoneDetails =
    ms.added.length > 0 || ms.removed.length > 0 || ms.dateChanged.length > 0;

  return (
    <div className="space-y-4" data-testid="sign-renewal-compare-table-wrap">
      {dep.bankAccountChanged ? (
        <Alert variant="destructive" data-testid="sign-renewal-bank-alert">
          <AlertDescription>{t('bankChangedAlert')}</AlertDescription>
        </Alert>
      ) : null}

      <Table data-testid="sign-renewal-compare-table">
        <TableHeader>
          <TableRow>
            <TableHead>{t('tableTermHeader')}</TableHead>
            <TableHead>{t('tableParentHeader')}</TableHead>
            <TableHead>{t('tableCurrentHeader')}</TableHead>
            <TableHead>{t('tableDeltaHeader')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {/* 1. Contract value */}
          <TableRow data-testid="sign-renewal-row-value">
            <TableCell className="whitespace-normal align-top font-medium">
              {t('rowContractValue')}
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              {cv.parentAmount
                ? formatCompareMoneyDisplay(cv.parentAmount, cv.parentCurrency)
                : t('notSetLabel')}
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              {cv.currentAmount
                ? formatCompareMoneyDisplay(cv.currentAmount, cv.currentCurrency)
                : t('notSetLabel')}
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              {cv.currencyChanged && cv.parentCurrency && cv.currentCurrency ? (
                <Badge variant="destructive">
                  {t('currencyChangedBadge', {
                    from: cv.parentCurrency,
                    to: cv.currentCurrency,
                  })}
                </Badge>
              ) : cv.direction === 'increase' && cv.delta ? (
                <Badge variant="warning">
                  {`${formatCompareMoneyDisplay(cv.delta, cv.currentCurrency ?? cv.parentCurrency, {
                    signed: true,
                  })}${cv.percentChange ? ` (${cv.percentChange})` : ''}`}
                </Badge>
              ) : cv.direction === 'decrease' && cv.delta ? (
                <Badge variant="success">
                  {`${formatCompareMoneyDisplay(cv.delta, cv.currentCurrency ?? cv.parentCurrency, {
                    signed: true,
                  })}${cv.percentChange ? ` (${cv.percentChange})` : ''}`}
                </Badge>
              ) : cv.direction === 'added' ? (
                <Badge variant="brand">{t('addedLabel')}</Badge>
              ) : cv.direction === 'removed' ? (
                <Badge variant="outline">{t('removedLabel')}</Badge>
              ) : (
                <span className="text-xs text-muted-foreground">{t('unchangedLabel')}</span>
              )}
            </TableCell>
          </TableRow>

          {/* 2. Term & coverage continuity */}
          <TableRow data-testid="sign-renewal-row-term">
            <TableCell className="whitespace-normal align-top font-medium">
              {t('rowTerm')}
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              <div className="space-y-0.5">
                <div>{formatDateSpan(tm.parentEffectiveDate, tm.parentExpiryDate, t('notSetLabel'))}</div>
                {tm.parentDurationDays !== null ? (
                  <div className="text-xs text-muted-foreground">
                    {t('durationDays', { days: String(tm.parentDurationDays) })}
                  </div>
                ) : null}
              </div>
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              <div className="space-y-0.5">
                <div>{formatDateSpan(tm.currentEffectiveDate, tm.currentExpiryDate, t('notSetLabel'))}</div>
                {tm.currentDurationDays !== null ? (
                  <div className="text-xs text-muted-foreground">
                    {t('durationDays', { days: String(tm.currentDurationDays) })}
                  </div>
                ) : null}
              </div>
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              <div className="flex flex-wrap gap-1">
                {tm.continuity === 'gap' ? (
                  <Badge variant="destructive">
                    {t('coverageGapBadge', { days: String(tm.gapDays) })}
                  </Badge>
                ) : tm.continuity === 'overlap' ? (
                  <Badge variant="warning">
                    {t('coverageOverlapBadge', { days: String(tm.overlapDays) })}
                  </Badge>
                ) : tm.continuity === 'contiguous' ? (
                  <Badge variant="success">{t('coverageContiguousBadge')}</Badge>
                ) : null}
                {tm.durationDeltaDays !== null && tm.durationDeltaDays !== 0 ? (
                  <Badge variant="outline">
                    {t('durationDeltaDays', { delta: formatSignedInt(tm.durationDeltaDays) })}
                  </Badge>
                ) : tm.continuity === 'unknown' ? (
                  tm.changed ? (
                    <Badge variant="outline">{t('changedLabel')}</Badge>
                  ) : (
                    <span className="text-xs text-muted-foreground">{t('unchangedLabel')}</span>
                  )
                ) : null}
              </div>
            </TableCell>
          </TableRow>

          {/* 3. Renewal & notice rules */}
          <TableRow data-testid="sign-renewal-row-rules">
            <TableCell className="whitespace-normal align-top font-medium">
              {t('rowRenewalRules')}
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              <div className="space-y-0.5">
                <div>
                  {rr.parentNoticeDays !== null
                    ? t('noticeDaysValue', { days: String(rr.parentNoticeDays) })
                    : t('notSetLabel')}
                </div>
                {rr.parentAutoRenew !== null ? (
                  <div className="text-xs text-muted-foreground">
                    {rr.parentAutoRenew ? t('autoRenewOn') : t('autoRenewOff')}
                  </div>
                ) : null}
              </div>
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              <div className="space-y-0.5">
                <div>
                  {rr.currentNoticeDays !== null
                    ? t('noticeDaysValue', { days: String(rr.currentNoticeDays) })
                    : t('notSetLabel')}
                </div>
                {rr.currentAutoRenew !== null ? (
                  <div className="text-xs text-muted-foreground">
                    {rr.currentAutoRenew ? t('autoRenewOn') : t('autoRenewOff')}
                  </div>
                ) : null}
              </div>
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              <div className="flex flex-wrap gap-1">
                {rr.noticeDaysDelta !== null && rr.noticeDaysDelta !== 0 ? (
                  <Badge variant="outline">
                    {t('noticeDaysDelta', { delta: formatSignedInt(rr.noticeDaysDelta) })}
                  </Badge>
                ) : null}
                {rr.autoRenewChanged && rr.currentAutoRenew !== null ? (
                  <Badge variant="warning">
                    {rr.currentAutoRenew ? t('autoRenewOn') : t('autoRenewOff')}
                  </Badge>
                ) : null}
                {!rr.changed ? (
                  <span className="text-xs text-muted-foreground">{t('unchangedLabel')}</span>
                ) : (rr.noticeDaysDelta === null || rr.noticeDaysDelta === 0) &&
                  !rr.autoRenewChanged ? (
                  <Badge variant="outline">{t('changedLabel')}</Badge>
                ) : null}
              </div>
            </TableCell>
          </TableRow>

          {/* 4. Deposit terms */}
          <TableRow data-testid="sign-renewal-row-deposit">
            <TableCell className="whitespace-normal align-top font-medium">
              {t('rowDeposit')}
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              {dep.hasParent ? (
                <div className="space-y-0.5">
                  <div>
                    {dep.parentAmount
                      ? formatCompareMoneyDisplay(dep.parentAmount, dep.parentCurrency)
                      : dep.parentDepositPercent !== null
                        ? t('depositPercentValue', { percent: String(dep.parentDepositPercent) })
                        : t('notSetLabel')}
                  </div>
                  {dep.parentDueDays !== null ? (
                    <div className="text-xs text-muted-foreground">
                      {t('depositDueDays', { days: String(dep.parentDueDays) })}
                    </div>
                  ) : null}
                  {dep.parentBankLabel ? (
                    <div className="break-words text-xs text-muted-foreground">
                      {dep.parentBankLabel}
                    </div>
                  ) : null}
                </div>
              ) : (
                t('notSetLabel')
              )}
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              {dep.hasCurrent ? (
                <div className="space-y-0.5">
                  <div>
                    {dep.currentAmount
                      ? formatCompareMoneyDisplay(dep.currentAmount, dep.currentCurrency)
                      : dep.currentDepositPercent !== null
                        ? t('depositPercentValue', { percent: String(dep.currentDepositPercent) })
                        : t('notSetLabel')}
                  </div>
                  {dep.currentDueDays !== null ? (
                    <div className="text-xs text-muted-foreground">
                      {t('depositDueDays', { days: String(dep.currentDueDays) })}
                    </div>
                  ) : null}
                  {dep.currentBankLabel ? (
                    <div className="break-words text-xs text-muted-foreground">
                      {dep.currentBankLabel}
                    </div>
                  ) : null}
                </div>
              ) : (
                t('notSetLabel')
              )}
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              <div className="flex flex-wrap gap-1">
                {dep.bankAccountChanged ? (
                  <Badge variant="destructive">{t('bankChangedBadge')}</Badge>
                ) : null}
                {dep.currencyChanged && dep.parentCurrency && dep.currentCurrency ? (
                  <Badge variant="destructive">
                    {t('currencyChangedBadge', {
                      from: dep.parentCurrency,
                      to: dep.currentCurrency,
                    })}
                  </Badge>
                ) : dep.amountDelta && dep.amountDelta !== '0' ? (
                  <Badge variant="warning">
                    {`${formatCompareMoneyDisplay(
                      dep.amountDelta,
                      dep.currentCurrency ?? dep.parentCurrency,
                      { signed: true },
                    )}${dep.percentChange ? ` (${dep.percentChange})` : ''}`}
                  </Badge>
                ) : null}
                {dep.parentDepositPercent !== null &&
                dep.currentDepositPercent !== null &&
                dep.parentDepositPercent !== dep.currentDepositPercent ? (
                  <Badge variant="warning">
                    {`${formatSignedInt(dep.currentDepositPercent - dep.parentDepositPercent)}%`}
                  </Badge>
                ) : null}
                {dep.dueDaysDelta !== null && dep.dueDaysDelta !== 0 ? (
                  <Badge variant="outline">
                    {t('depositDueDelta', { delta: formatSignedInt(dep.dueDaysDelta) })}
                  </Badge>
                ) : null}
                {!dep.changed ? (
                  <span className="text-xs text-muted-foreground">{t('unchangedLabel')}</span>
                ) : dep.hasCurrent && !dep.hasParent ? (
                  <Badge variant="brand">{t('addedLabel')}</Badge>
                ) : dep.hasParent && !dep.hasCurrent ? (
                  <Badge variant="outline">{t('removedLabel')}</Badge>
                ) : !dep.bankAccountChanged &&
                  !dep.currencyChanged &&
                  (!dep.amountDelta || dep.amountDelta === '0') &&
                  !(
                    dep.parentDepositPercent !== null &&
                    dep.currentDepositPercent !== null &&
                    dep.parentDepositPercent !== dep.currentDepositPercent
                  ) &&
                  (dep.dueDaysDelta === null || dep.dueDaysDelta === 0) ? (
                  <Badge variant="outline">{t('changedLabel')}</Badge>
                ) : null}
              </div>
            </TableCell>
          </TableRow>

          {/* 5. Installment schedule (omitted on confidential envelopes) */}
          {!inst.omitted ? (
            <TableRow data-testid="sign-renewal-row-installments">
              <TableCell className="whitespace-normal align-top font-medium">
                {t('rowInstallments')}
              </TableCell>
              <TableCell className="whitespace-normal align-top">
                {inst.parentCount > 0 ? (
                  <div className="space-y-0.5">
                    <div>
                      {inst.parentMixedCurrency || inst.parentTotal === null
                        ? t('installmentMixedSummary', {
                            count: String(inst.parentCount),
                            currencies: inst.parentCurrency,
                          })
                        : t('installmentSummary', {
                            count: String(inst.parentCount),
                            total: formatCompareMoneyDisplay(inst.parentTotal, inst.parentCurrency),
                          })}
                    </div>
                    {inst.parentFirstDueDate || inst.parentLastDueDate ? (
                      <div className="text-xs text-muted-foreground">
                        {formatDateSpan(
                          inst.parentFirstDueDate,
                          inst.parentLastDueDate,
                          t('notSetLabel'),
                        )}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  t('notSetLabel')
                )}
              </TableCell>
              <TableCell className="whitespace-normal align-top">
                {inst.currentCount > 0 ? (
                  <div className="space-y-0.5">
                    <div>
                      {inst.currentMixedCurrency || inst.currentTotal === null
                        ? t('installmentMixedSummary', {
                            count: String(inst.currentCount),
                            currencies: inst.currentCurrency,
                          })
                        : t('installmentSummary', {
                            count: String(inst.currentCount),
                            total: formatCompareMoneyDisplay(
                              inst.currentTotal,
                              inst.currentCurrency,
                            ),
                          })}
                    </div>
                    {inst.currentFirstDueDate || inst.currentLastDueDate ? (
                      <div className="text-xs text-muted-foreground">
                        {formatDateSpan(
                          inst.currentFirstDueDate,
                          inst.currentLastDueDate,
                          t('notSetLabel'),
                        )}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  t('notSetLabel')
                )}
              </TableCell>
              <TableCell className="whitespace-normal align-top">
                <div className="flex flex-wrap gap-1">
                  {inst.mixedCurrency ? (
                    <Badge variant="destructive">{t('mixedCurrencyBadge')}</Badge>
                  ) : inst.currencyChanged ? (
                    <Badge variant="destructive">
                      {t('currencyChangedBadge', {
                        from: inst.parentCurrency,
                        to: inst.currentCurrency,
                      })}
                    </Badge>
                  ) : inst.totalDelta && inst.totalDelta !== '0' ? (
                    <Badge variant="warning">
                      {`${formatCompareMoneyDisplay(
                        inst.totalDelta,
                        inst.currentCount > 0 ? inst.currentCurrency : inst.parentCurrency,
                        {
                          signed: true,
                        },
                      )}${inst.percentChange ? ` (${inst.percentChange})` : ''}`}
                    </Badge>
                  ) : null}
                  {inst.countDelta !== 0 ? (
                    <Badge variant="outline">
                      {t('installmentCountDelta', { delta: formatSignedInt(inst.countDelta) })}
                    </Badge>
                  ) : null}
                  {inst.firstDueShiftDays !== null &&
                  inst.lastDueShiftDays !== null &&
                  (inst.firstDueShiftDays !== 0 || inst.lastDueShiftDays !== 0) ? (
                    <span className="text-xs text-muted-foreground">
                      {t('installmentDueShift', {
                        first: formatSignedInt(inst.firstDueShiftDays),
                        last: formatSignedInt(inst.lastDueShiftDays),
                      })}
                    </span>
                  ) : null}
                  {!inst.changed ? (
                    <span className="text-xs text-muted-foreground">{t('unchangedLabel')}</span>
                  ) : null}
                </div>
              </TableCell>
            </TableRow>
          ) : null}

          {/* 6. Obligation milestones */}
          <TableRow data-testid="sign-renewal-row-milestones">
            <TableCell className="whitespace-normal align-top font-medium">
              {t('rowMilestones')}
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              {String(ms.unchanged.length + ms.removed.length + ms.dateChanged.length)}
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              {String(ms.unchanged.length + ms.added.length + ms.dateChanged.length)}
            </TableCell>
            <TableCell className="whitespace-normal align-top">
              {ms.changed ? (
                <Badge variant="brand">
                  {t('milestonesSummary', {
                    added: String(ms.added.length),
                    removed: String(ms.removed.length),
                    changed: String(ms.dateChanged.length),
                  })}
                </Badge>
              ) : ms.unchanged.length > 0 ? (
                <span className="text-xs text-muted-foreground">
                  {t('milestonesUnchangedCount', { count: String(ms.unchanged.length) })}
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">{t('unchangedLabel')}</span>
              )}
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>

      {hasMilestoneDetails ? (
        <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3 text-xs">
          <p className="font-medium text-foreground">{t('milestonesDetailHeading')}</p>
          <ul className="space-y-1">
            {ms.added.map((item, idx) => (
              <li key={`added-${idx}`} className="flex flex-wrap items-center gap-1.5">
                <Badge variant="success">{t('milestoneAddedBadge')}</Badge>
                <span className="font-medium">{item.title}</span>
                {item.currentDueDate ? (
                  <span className="text-muted-foreground">({item.currentDueDate})</span>
                ) : null}
              </li>
            ))}
            {ms.removed.map((item, idx) => (
              <li key={`removed-${idx}`} className="flex flex-wrap items-center gap-1.5">
                <Badge variant="destructive">{t('milestoneRemovedBadge')}</Badge>
                <span className="font-medium">{item.title}</span>
                {item.parentDueDate ? (
                  <span className="text-muted-foreground">({item.parentDueDate})</span>
                ) : null}
              </li>
            ))}
            {ms.dateChanged.map((item, idx) => (
              <li key={`shifted-${idx}`} className="flex flex-wrap items-center gap-1.5">
                <Badge variant="warning">{t('milestoneDateChangedBadge')}</Badge>
                <span className="font-medium">{item.title}</span>
                <span className="text-muted-foreground">
                  {`(${item.parentDueDate ?? t('notSetLabel')} -> ${item.currentDueDate ?? t('notSetLabel')})`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

export function RenewalTermsCompareCard({
  orgSlug,
  envelope,
  currentDeposit = null,
  onOpenPdfDiff,
}: RenewalTermsCompareCardProps) {
  const t = useTranslations('sign.renewalCompare');
  const common = useTranslations('common');
  const locale = useLocale();
  const activeLocale: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const [modalOpen, setModalOpen] = useState(false);

  const parentId = envelope.parentEnvelopeId ?? null;
  const queriesEnabled = Boolean(orgSlug && parentId);
  const isConfidential =
    envelope.sourceKind === 'hr_contract' || envelope.sourceKind === 'meeting_minutes';
  const installmentsEnabled = queriesEnabled && !isConfidential;

  const parentEnvelopeQuery = useQuery({
    queryKey: ['sign', 'envelope', parentId],
    queryFn: () => signApi.getEnvelope(parentId!),
    enabled: queriesEnabled,
    retry: false,
  });

  const parentObligationQuery = useQuery({
    queryKey: ['sign', 'obligation', parentId],
    queryFn: () => signApi.getObligation(parentId!),
    enabled: queriesEnabled,
    retry: false,
  });

  const currentObligationQuery = useQuery({
    queryKey: ['sign', 'obligation', envelope.id],
    queryFn: () => signApi.getObligation(envelope.id),
    enabled: queriesEnabled,
    retry: false,
  });

  const parentInstallmentsQuery = useQuery({
    queryKey: ['sign', 'installments', parentId],
    queryFn: () => signApi.listInstallments(parentId!),
    enabled: installmentsEnabled,
    retry: false,
  });

  const currentInstallmentsQuery = useQuery({
    queryKey: ['sign', 'installments', envelope.id],
    queryFn: () => signApi.listInstallments(envelope.id),
    enabled: installmentsEnabled,
    retry: false,
  });

  const report = useMemo(() => {
    const parentEnv = parentEnvelopeQuery.data?.envelope;
    return compareRenewalCommercialTerms(
      {
        envelope: {
          id: parentEnv?.id ?? parentId ?? '',
          title: parentEnv?.title ?? parentId ?? '',
          relationshipKind: parentEnv?.relationshipKind ?? null,
          status: parentEnv?.status ?? null,
        },
        obligation: parentObligationQuery.data?.obligation ?? null,
        deposit: parentEnvelopeQuery.data?.deposit ?? null,
        installments: isConfidential ? undefined : (parentInstallmentsQuery.data?.items ?? []),
      },
      {
        envelope: {
          id: envelope.id,
          title: envelope.title,
          relationshipKind: envelope.relationshipKind ?? null,
          status: envelope.status ?? null,
        },
        obligation: currentObligationQuery.data?.obligation ?? null,
        deposit: currentDeposit ?? null,
        installments: isConfidential ? undefined : (currentInstallmentsQuery.data?.items ?? []),
      },
      { omitInstallments: isConfidential },
    );
  }, [
    parentId,
    isConfidential,
    parentEnvelopeQuery.data,
    parentObligationQuery.data,
    parentInstallmentsQuery.data,
    envelope,
    currentObligationQuery.data,
    currentDeposit,
    currentInstallmentsQuery.data,
  ]);

  if (!parentId) {
    return null;
  }

  const isLoading =
    parentEnvelopeQuery.isLoading ||
    parentObligationQuery.isLoading ||
    currentObligationQuery.isLoading ||
    (installmentsEnabled &&
      (parentInstallmentsQuery.isLoading || currentInstallmentsQuery.isLoading));

  const briefLabels: Partial<RenewalChangeBriefLabels> = {
    heading: t('briefHeading'),
    parentLabel: t('briefParentLabel'),
    currentLabel: t('briefCurrentLabel'),
    contractValueLabel: t('rowContractValue'),
    termLabel: t('rowTerm'),
    renewalRulesLabel: t('rowRenewalRules'),
    depositLabel: t('rowDeposit'),
    installmentsLabel: t('rowInstallments'),
    milestonesLabel: t('rowMilestones'),
    alertsLabel: t('briefAlertsLabel'),
    unchangedText: t('unchangedLabel'),
    noDataText: t('briefNoData'),
    contiguousText: t('coverageContiguousBadge'),
    gapText: (days) => t('coverageGapBadge', { days: String(days) }),
    overlapText: (days) => t('coverageOverlapBadge', { days: String(days) }),
    currencyChangedText: (from, to) => t('currencyChangedBadge', { from, to }),
    mixedCurrencyText: (currencies) => t('briefMixedCurrency', { currencies }),
    bankChangedText: t('bankChangedBadge'),
    autoRenewOn: t('autoRenewOn'),
    autoRenewOff: t('autoRenewOff'),
    noticeDaysUnit: t('briefNoticeDaysUnit'),
    daysUnit: t('briefDaysUnit'),
    installmentCountUnit: t('briefInstallmentUnit'),
    addedLabel: t('addedLabel'),
    removedLabel: t('removedLabel'),
    dateChangedLabel: t('briefDateChangedLabel'),
  };

  const handleCopyBrief = async () => {
    const brief = formatRenewalChangeBrief(report, activeLocale, briefLabels);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(brief);
        toast(t('copiedToast'), 'success');
        return;
      }
      toast(t('copyFailedToast'), 'error');
    } catch {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const cv = report.contractValue;
  const tm = report.term;

  return (
    <>
      <Card data-testid="sign-renewal-compare-card">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">{t('cardTitle')}</CardTitle>
          <p className="text-xs text-muted-foreground">
            {parentEnvelopeQuery.data?.envelope.title
              ? t('parentPrefix', { title: parentEnvelopeQuery.data.envelope.title })
              : t('cardHint')}
          </p>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          {parentEnvelopeQuery.isError ? (
            <Alert data-testid="sign-renewal-parent-error">
              <AlertDescription className="text-xs">{t('parentUnavailableNotice')}</AlertDescription>
            </Alert>
          ) : null}

          {isLoading ? (
            <p className="text-muted-foreground">{t('loadingHint')}</p>
          ) : !report.summary.hasAnyData ? (
            <p className="text-muted-foreground">{t('emptyHint')}</p>
          ) : (
            <div className="flex flex-wrap gap-1.5" data-testid="sign-renewal-compare-chips">
              <Badge variant={report.summary.changedCount > 0 ? 'brand' : 'secondary'}>
                {report.summary.changedCount > 0
                  ? t('changedCountBadge', { count: String(report.summary.changedCount) })
                  : t('noChangesBadge')}
              </Badge>

              {cv.currencyChanged && cv.parentCurrency && cv.currentCurrency ? (
                <Badge variant="destructive">
                  {t('currencyChangedBadge', {
                    from: cv.parentCurrency,
                    to: cv.currentCurrency,
                  })}
                </Badge>
              ) : cv.delta && cv.changed ? (
                <Badge variant={cv.direction === 'increase' ? 'warning' : 'success'}>
                  {`${formatCompareMoneyDisplay(cv.delta, cv.currentCurrency ?? cv.parentCurrency, {
                    signed: true,
                  })}${cv.percentChange ? ` (${cv.percentChange})` : ''}`}
                </Badge>
              ) : null}

              {!cv.currencyChanged && report.deposit.currencyChanged &&
              report.deposit.parentCurrency &&
              report.deposit.currentCurrency ? (
                <Badge variant="destructive">
                  {t('currencyChangedBadge', {
                    from: report.deposit.parentCurrency,
                    to: report.deposit.currentCurrency,
                  })}
                </Badge>
              ) : null}

              {!report.installments.omitted && report.installments.mixedCurrency ? (
                <Badge variant="destructive">{t('mixedCurrencyBadge')}</Badge>
              ) : !cv.currencyChanged &&
                !report.deposit.currencyChanged &&
                !report.installments.omitted &&
                report.installments.currencyChanged ? (
                <Badge variant="destructive">
                  {t('currencyChangedBadge', {
                    from: report.installments.parentCurrency,
                    to: report.installments.currentCurrency,
                  })}
                </Badge>
              ) : null}

              {tm.continuity === 'gap' ? (
                <Badge variant="destructive">
                  {t('coverageGapBadge', { days: String(tm.gapDays) })}
                </Badge>
              ) : tm.continuity === 'overlap' ? (
                <Badge variant="warning">
                  {t('coverageOverlapBadge', { days: String(tm.overlapDays) })}
                </Badge>
              ) : tm.continuity === 'contiguous' ? (
                <Badge variant="success">{t('coverageContiguousBadge')}</Badge>
              ) : null}

              {report.deposit.bankAccountChanged ? (
                <Badge variant="destructive">{t('bankChangedBadge')}</Badge>
              ) : null}

              {report.summary.alertCount > 0 ? (
                <Badge variant="outline">
                  {t('alertCountBadge', { count: String(report.summary.alertCount) })}
                </Badge>
              ) : null}
            </div>
          )}

          <div className="flex flex-col gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full max-md:min-h-11"
              onClick={() => setModalOpen(true)}
              data-testid="sign-renewal-compare-open-btn"
            >
              {t('viewComparisonButton')}
            </Button>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="flex-1 max-md:min-h-11"
                onClick={() => void handleCopyBrief()}
                data-testid="sign-renewal-compare-copy-btn"
              >
                {t('copyBriefButton')}
              </Button>
              {onOpenPdfDiff ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="flex-1 max-md:min-h-11"
                  onClick={() => onOpenPdfDiff(parentId)}
                  data-testid="sign-renewal-compare-pdf-diff-btn"
                >
                  {t('pdfDiffButton')}
                </Button>
              ) : null}
            </div>
          </div>
        </CardContent>
      </Card>

      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent
          className="sm:max-w-3xl"
          closeLabel={common('close')}
          data-testid="sign-renewal-compare-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('dialogTitle')}</DialogTitle>
            <DialogDescription>
              {t('dialogDescription', {
                parentTitle: report.parentTitle,
                currentTitle: report.currentTitle,
              })}
            </DialogDescription>
          </DialogHeader>

          <RenewalComparisonTable report={report} />

          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              className="max-md:min-h-11"
              onClick={() => void handleCopyBrief()}
              data-testid="sign-renewal-compare-dialog-copy-btn"
            >
              {t('copyBriefButton')}
            </Button>
            {onOpenPdfDiff ? (
              <Button
                type="button"
                variant="outline"
                className="max-md:min-h-11"
                onClick={() => {
                  setModalOpen(false);
                  onOpenPdfDiff(parentId);
                }}
                data-testid="sign-renewal-compare-dialog-pdf-diff-btn"
              >
                {t('pdfDiffButton')}
              </Button>
            ) : null}
            <Button
              type="button"
              className="max-md:min-h-11"
              onClick={() => setModalOpen(false)}
            >
              {common('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
