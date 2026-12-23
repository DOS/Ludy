// SPDX-License-Identifier: AGPL-3.0-only
// Compact responsive Monthly Contract Value & Deposit Rollup Strip for the eSign Home Dashboard
// (#12136, Wave 40D Slice 120). Strictly per-currency decimal.js totals, excludes hr_contract
// salary figures by default, 100% AI-off parity, hides gracefully when zero valued contracts exist.
import { useMemo } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { useFormat } from '../../i18n/provider.tsx';
import type {
  SignEnvelopeSummary,
  SignObligationRenewalListItem,
  SignRadarDepositItem,
} from '../../lib/sign-api.ts';
import {
  computeSignHomeMonthlyValueRollup,
  DEFAULT_ROLLUP_TIME_ZONE,
  type SignCurrencyBucketTotal,
  type SignMonthlyValueRollupResult,
} from '../../lib/sign-monthly-value-rollup.ts';
import { MoneyText } from '../ui.tsx';

export interface SignMonthlyValueStripProps {
  readonly monthlyValue?: SignMonthlyValueRollupResult | null | undefined;
  readonly renewals: readonly SignObligationRenewalListItem[];
  readonly deposits: readonly SignRadarDepositItem[];
  readonly envelopes?: readonly Pick<SignEnvelopeSummary, 'id' | 'sourceKind'>[] | undefined;
  readonly now?: Date | string | undefined;
  readonly timeZone?: string | undefined;
}

interface ValueBucketCardProps {
  readonly testId: string;
  readonly label: string;
  readonly countText: string;
  readonly buckets: readonly SignCurrencyBucketTotal[];
  readonly emptyText: string;
  readonly formatMoney: (amount: string, currency: string) => string;
}

function ValueBucketCard({
  testId,
  label,
  countText,
  buckets,
  emptyText,
  formatMoney,
}: ValueBucketCardProps) {
  const showCurrencyCode = buckets.length > 1;
  return (
    <div
      data-testid={testId}
      className="flex flex-col justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        <Badge variant="secondary" className="tabular-nums">
          {countText}
        </Badge>
      </div>
      {buckets.length === 0 ? (
        <span className="text-sm font-medium text-muted-foreground" data-testid={`${testId}-empty`}>
          {emptyText}
        </span>
      ) : (
        <ul className="space-y-1" aria-label={label}>
          {buckets.map((entry) => (
            <li
              key={entry.currency}
              data-testid={`${testId}-${entry.currency}`}
              className="flex items-baseline justify-between gap-2"
            >
              <MoneyText className="text-base font-semibold tracking-tight text-foreground">
                {formatMoney(entry.total, entry.currency)}
              </MoneyText>
              {showCurrencyCode ? (
                <span className="text-xs font-medium uppercase text-muted-foreground">
                  {entry.currency}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function SignMonthlyValueStrip({
  monthlyValue,
  renewals,
  deposits,
  envelopes,
  now,
  timeZone = DEFAULT_ROLLUP_TIME_ZONE,
}: SignMonthlyValueStripProps) {
  const t = useTranslations('sign.monthlyValue');
  const f = useFormat();

  const fallbackRollup = useMemo(
    () =>
      monthlyValue
        ? null
        : computeSignHomeMonthlyValueRollup({
            renewals,
            deposits,
            envelopes,
            now,
            timeZone,
          }),
    [monthlyValue, renewals, deposits, envelopes, now, timeZone],
  );

  const rollup = monthlyValue ?? fallbackRollup;

  if (!rollup || !rollup.hasAnyValue) {
    return null;
  }

  // Mid-month midday UTC instant prevents west-of-UTC browser timezones from shifting the month backward.
  const monthLabel = f.monthYear(`${rollup.monthKey}-15T12:00:00Z`);

  return (
    <section
      aria-label={t('sectionAria')}
      data-testid="sign-monthly-value-strip"
      className="space-y-2.5 rounded-xl border border-border bg-card px-3.5 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
          <Badge variant="outline" className="tabular-nums" data-testid="sign-monthly-value-month">
            {monthLabel}
          </Badge>
        </div>
        <span
          data-testid="sign-monthly-value-hr-notice"
          className="text-xs text-muted-foreground"
        >
          {rollup.excludedHrContractCount > 0
            ? t('excludesHrWithCount', { count: String(rollup.excludedHrContractCount) })
            : t('excludesHrLabel')}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
        <ValueBucketCard
          testId="sign-monthly-value-signed"
          label={t('signedThisMonthLabel')}
          countText={t('contractCount', { count: String(rollup.signedThisMonthCount) })}
          buckets={rollup.signedThisMonth}
          emptyText={t('emptyBucket')}
          formatMoney={f.money}
        />
        <ValueBucketCard
          testId="sign-monthly-value-awaiting"
          label={t('awaitingSignatureLabel')}
          countText={t('contractCount', { count: String(rollup.awaitingSignatureCount) })}
          buckets={rollup.awaitingSignature}
          emptyText={t('emptyBucket')}
          formatMoney={f.money}
        />
        <ValueBucketCard
          testId="sign-monthly-value-deposits"
          label={t('pendingDepositLabel')}
          countText={t('depositCount', { count: String(rollup.pendingDepositCount) })}
          buckets={rollup.pendingDeposit}
          emptyText={t('emptyBucket')}
          formatMoney={f.money}
        />
      </div>
    </section>
  );
}
