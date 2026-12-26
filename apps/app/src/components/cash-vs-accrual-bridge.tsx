// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Accrual-to-Cash Bridge card (#12903): reconciles accrual profit before tax to cash net operating
// profit via Delta AR (131/1100), Delta AP (331/2000), non-cash depreciation (214/1510), and other operating timing.
// Works 100% deterministically with AI off across VN (TT133/TT99) and Global (US/UK GAAP, IFRS SME) orgs.
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import type { AccountingBasis, AccrualToCashBridge } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';

function isZeroAmount(value: string): boolean {
  return /^-?0(\.0*)?$/.test(value.trim());
}

function signedMoney(amount: string, formatMoney: (v: string) => string): string {
  const trimmed = amount.trim();
  if (isZeroAmount(trimmed)) return formatMoney('0');
  if (trimmed.startsWith('-')) return `-${formatMoney(trimmed.slice(1))}`;
  return `+${formatMoney(trimmed)}`;
}

function toneForDelta(amount: string): string {
  const trimmed = amount.trim();
  if (isZeroAmount(trimmed)) return 'text-muted-foreground';
  return trimmed.startsWith('-') ? 'text-destructive' : 'text-success';
}

export function CashVsAccrualBridgeCard({
  bridge,
  activeBasis,
  className,
}: {
  bridge: AccrualToCashBridge;
  activeBasis: AccountingBasis;
  className?: string | undefined;
}) {
  const t = useTranslations('financeOverview');
  const f = useFormat();
  const headingId = useId();
  const showOther = !isZeroAmount(bridge.otherOperatingAdjustments);

  const adjustmentRows = [
    {
      key: 'deltaAr',
      label: t('bridge.deltaAr'),
      hint: t('bridge.deltaArHint'),
      accountCode: bridge.arAccountCode,
      amount: bridge.deltaAr,
    },
    {
      key: 'deltaAp',
      label: t('bridge.deltaAp'),
      hint: t('bridge.deltaApHint'),
      accountCode: bridge.apAccountCode,
      amount: bridge.deltaAp,
    },
    {
      key: 'nonCashDepreciation',
      label: t('bridge.depreciation'),
      hint: t('bridge.depreciationHint'),
      accountCode: bridge.depreciationAccountCode,
      amount: bridge.nonCashDepreciation,
    },
    ...(showOther
      ? [
          {
            key: 'otherOperatingAdjustments',
            label: t('bridge.otherAdjustments'),
            hint: t('bridge.otherAdjustmentsHint'),
            accountCode: null as string | null,
            amount: bridge.otherOperatingAdjustments,
          },
        ]
      : []),
  ];

  return (
    <section aria-labelledby={headingId} className={cn('mt-6', className)}>
      <Card className="accounting-panel-reveal p-4" data-testid="cash-vs-accrual-bridge-card">
        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={headingId} className="break-words text-sm font-semibold text-foreground">
                {t('bridge.title')}
              </h2>
              <Badge variant="secondary" className="accounting-status-badge text-xs" data-testid="cash-vs-accrual-bridge-badge">
                {activeBasis === 'cash' ? t('basis.cash') : t('basis.accrual')}
              </Badge>
            </div>
            <p className="break-words text-xs text-subtle-foreground">{t('bridge.subtitle')}</p>
          </div>
          <Badge variant="outline" className="shrink-0 text-xs">
            {t('bridge.deterministicBadge')}
          </Badge>
        </div>

        <dl className="mt-3 divide-y divide-border/60 text-sm">
          <div className="flex flex-wrap items-baseline justify-between gap-2 py-2.5">
            <dt className="min-w-0 flex-1 break-words font-medium text-foreground">{t('bridge.accrualProfit')}</dt>
            <dd className="font-semibold tabular-nums whitespace-nowrap text-foreground" data-testid="bridge-accrual-profit">
              {f.money(bridge.accrualNetProfit)}
            </dd>
          </div>

          {adjustmentRows.map((row) => (
            <div key={row.key} className="flex flex-wrap items-start justify-between gap-2 py-2.5">
              <dt className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="break-words text-foreground">{row.label}</span>
                  {row.accountCode && (
                    <Badge variant="outline" className="font-mono text-xs" data-testid={`bridge-coa-${row.key}`}>
                      {row.accountCode}
                    </Badge>
                  )}
                </div>
                <p className="break-words text-xs text-subtle-foreground">{row.hint}</p>
              </dt>
              <dd
                className={cn('font-medium tabular-nums whitespace-nowrap', toneForDelta(row.amount))}
                data-testid={`bridge-amount-${row.key}`}
              >
                {signedMoney(row.amount, f.money)}
              </dd>
            </div>
          ))}

          <div className="flex flex-wrap items-baseline justify-between gap-2 pt-3">
            <dt className="min-w-0 flex-1 break-words font-semibold text-foreground">{t('bridge.cashProfit')}</dt>
            <dd
              className={cn(
                'text-base font-semibold tabular-nums whitespace-nowrap',
                bridge.cashNetOperatingProfit.startsWith('-') ? 'text-destructive' : 'text-foreground',
              )}
              data-testid="bridge-cash-profit"
            >
              {f.money(bridge.cashNetOperatingProfit)}
            </dd>
          </div>
        </dl>
      </Card>
    </section>
  );
}
