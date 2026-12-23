// SPDX-License-Identifier: AGPL-3.0-only
// MISA-Style Accounting Workbench with Live Pending Queues, 7 Quick-Action Tiles,
// and Utilities Strip (Wave 69a, Issue #8102).
// Works 100% with AI off; all quick-action tiles navigate to human-reviewed forms
// (never executes or posts any write automatically).
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { LyActionDraftContract, LyActionVoucherTypeContract } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { DebtOffsetAdvancePanel } from "./debt-offset-advance-panel.tsx";
import { Card } from '@ludy/ui/components/card';
import { NavIcon, type NavIconName } from '@ludy/ui/components/nav-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../lib/api.ts';
import { saveLyVoucherPrefill } from '../lib/ly-action-prefill.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';

export interface AccountingWorkbenchProps {
  slug: string;
  legalEntityId?: string | undefined;
  ready: boolean;
  isGlobalPack?: boolean | undefined;
}

interface VoucherQuickTile {
  id: string;
  voucherType: LyActionVoucherTypeContract;
  icon: NavIconName;
  labelKey: 'cashReceipt' | 'cashPayment' | 'bankCredit' | 'bankDebit';
  summaryVi: string;
  summaryEn: string;
}

const VOUCHER_QUICK_TILES: readonly VoucherQuickTile[] = [
  {
    id: 'cash-receipt',
    voucherType: 'cash_receipt',
    icon: 'vouchers',
    labelKey: 'cashReceipt',
    summaryVi: 'Tạo phiếu thu tiền mặt',
    summaryEn: 'Create cash receipt voucher',
  },
  {
    id: 'cash-payment',
    voucherType: 'cash_payment',
    icon: 'vouchers',
    labelKey: 'cashPayment',
    summaryVi: 'Tạo phiếu chi tiền mặt',
    summaryEn: 'Create cash payment voucher',
  },
  {
    id: 'bank-credit',
    voucherType: 'bank_credit',
    icon: 'bank',
    labelKey: 'bankCredit',
    summaryVi: 'Tạo phiếu thu tiền gửi ngân hàng',
    summaryEn: 'Create bank credit voucher',
  },
  {
    id: 'bank-debit',
    voucherType: 'bank_debit',
    icon: 'bank',
    labelKey: 'bankDebit',
    summaryVi: 'Tạo phiếu chi tiền gửi ngân hàng',
    summaryEn: 'Create bank debit voucher',
  },
];

function buildQuickVoucherDraft(tile: VoucherQuickTile): LyActionDraftContract {
  return {
    intent: 'prefill_cash_voucher',
    targetPath: '/vouchers',
    prefill: { voucherType: tile.voucherType },
    summaryVi: tile.summaryVi,
    summaryEn: tile.summaryEn,
    confidence: 'high',
    source: 'deterministic',
  };
}

function renderCountBadge(count: number | undefined, isLoading: boolean, isError: boolean) {
  if (isLoading) {
    return <Skeleton className="h-6 w-10 rounded-full" />;
  }
  if (isError) {
    return (
      <Badge variant="destructive" className="tabular-nums">
        -
      </Badge>
    );
  }
  const value = count ?? 0;
  return (
    <Badge variant={value > 0 ? 'default' : 'secondary'} className="tabular-nums">
      {value}
    </Badge>
  );
}

export function AccountingWorkbench({ slug, legalEntityId, ready, isGlobalPack = false }: AccountingWorkbenchProps) {
  const t = useTranslations('accountingWorkbench');
  const navigate = useNavigate();
  const live = useStreamLive();
  const input = legalEntityId ? { legalEntityId } : {};
  const summaryQuery = useQuery({
    ...orpc.financeWorkbench.summary.queryOptions({ input }),
    enabled: ready,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });
  const summary = summaryQuery.data;

  const handleVoucherTile = (tile: VoucherQuickTile) => {
    saveLyVoucherPrefill(slug, buildQuickVoucherDraft(tile));
    void navigate({ to: '/$slug/vouchers', params: { slug } });
  };

  return (
    <section
      aria-labelledby="accounting-workbench-heading"
      className="mb-6 space-y-5"
      data-testid="accounting-workbench"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 id="accounting-workbench-heading" className="text-base font-semibold text-foreground">
            {t('title')}
          </h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        {summary && summary.unmatchedBankLinesCount > 0 && (
          <Link
            to="/$slug/bank"
            params={{ slug }}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="workbench-unmatched-bank-link"
          >
            <NavIcon name="bank" className="text-primary" />
            <span>{t('unmatchedBank', { count: String(summary.unmatchedBankLinesCount) })}</span>
            <NavIcon name="chevronRight" className="size-3.5 text-muted-foreground" />
          </Link>
        )}
      </div>

      {/* 3 Live Action Cards */}
      <div className="grid gap-3 md:grid-cols-3" data-testid="workbench-action-cards">
        <Link
          to="/$slug/intake"
          params={{ slug }}
          className="group block min-h-11 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="workbench-card-purchase"
        >
          <Card className="flex h-full flex-col justify-between gap-2 p-4 transition-colors group-hover:border-primary/40 group-hover:bg-accent/40">
            <div className="flex items-start justify-between gap-2">
              <span className="text-sm font-medium text-foreground">{t('cards.purchase.title')}</span>
              {renderCountBadge(summary?.pendingPurchaseCount, summaryQuery.isLoading, summaryQuery.isError)}
            </div>
            <p className="text-xs text-muted-foreground">{t('cards.purchase.hint')}</p>
            <span className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-primary">
              {t('cards.purchase.action')}
              <NavIcon name="chevronRight" className="size-3.5" />
            </span>
          </Card>
        </Link>

        <Link
          to="/$slug/intake"
          params={{ slug }}
          className="group block min-h-11 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="workbench-card-sale"
        >
          <Card className="flex h-full flex-col justify-between gap-2 p-4 transition-colors group-hover:border-primary/40 group-hover:bg-accent/40">
            <div className="flex items-start justify-between gap-2">
              <span className="text-sm font-medium text-foreground">{t('cards.sale.title')}</span>
              {renderCountBadge(summary?.pendingSaleCount, summaryQuery.isLoading, summaryQuery.isError)}
            </div>
            <p className="text-xs text-muted-foreground">{t('cards.sale.hint')}</p>
            <span className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-primary">
              {t('cards.sale.action')}
              <NavIcon name="chevronRight" className="size-3.5" />
            </span>
          </Card>
        </Link>

        {isGlobalPack ? (
          <Link
            to="/$slug/fixed-assets"
            params={{ slug }}
            className="group block min-h-11 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="workbench-card-periodic"
          >
            <Card className="flex h-full flex-col justify-between gap-2 p-4 transition-colors group-hover:border-primary/40 group-hover:bg-accent/40">
              <div className="flex items-start justify-between gap-2">
                <span className="text-sm font-medium text-foreground">{t('cards.periodic.title')}</span>
                {renderCountBadge(summary?.periodicReadyCount, summaryQuery.isLoading, summaryQuery.isError)}
              </div>
              <p className="text-xs text-muted-foreground">
                {summary
                  ? t('cards.periodic.breakdown', {
                      assets: String(summary.activeAssetsCount),
                      prepaid: String(summary.activePrepaidCount),
                      recurring: String(summary.dueRecurringRulesCount),
                    })
                  : t('cards.periodic.hint')}
              </p>
              <span className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-primary">
                {t('cards.periodic.actionIntl')}
                <NavIcon name="chevronRight" className="size-3.5" />
              </span>
            </Card>
          </Link>
        ) : (
          <Link
            to="/$slug/accounting/month-end"
            params={{ slug }}
            className="group block min-h-11 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="workbench-card-periodic"
          >
            <Card className="flex h-full flex-col justify-between gap-2 p-4 transition-colors group-hover:border-primary/40 group-hover:bg-accent/40">
              <div className="flex items-start justify-between gap-2">
                <span className="text-sm font-medium text-foreground">{t('cards.periodic.title')}</span>
                {renderCountBadge(summary?.periodicReadyCount, summaryQuery.isLoading, summaryQuery.isError)}
              </div>
              <p className="text-xs text-muted-foreground">
                {summary
                  ? t('cards.periodic.breakdown', {
                      assets: String(summary.activeAssetsCount),
                      prepaid: String(summary.activePrepaidCount),
                      recurring: String(summary.dueRecurringRulesCount),
                    })
                  : t('cards.periodic.hint')}
              </p>
              <span className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-primary">
                {t('cards.periodic.action')}
                <NavIcon name="chevronRight" className="size-3.5" />
              </span>
            </Card>
          </Link>
        )}
      </div>

      {/* 7 Quick Action Tiles */}
      <Card className="p-4">
        <h3 className="mb-3 text-sm font-semibold text-foreground">{t('quickActions.title')}</h3>
        <div
          className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-7"
          data-testid="workbench-quick-actions"
        >
          {VOUCHER_QUICK_TILES.map((tile) => (
            <Button
              key={tile.id}
              type="button"
              variant="outline"
              onClick={() => handleVoucherTile(tile)}
              className="flex h-auto min-h-11 flex-col items-start justify-center gap-1.5 rounded-lg p-3 text-left whitespace-normal"
              data-testid={`workbench-tile-${tile.id}`}
            >
              <span className="inline-flex size-8 items-center justify-center rounded-md bg-primary/10 text-primary">
                <NavIcon name={tile.icon} />
              </span>
              <span className="text-xs font-medium leading-snug text-foreground">
                {t(`quickActions.${tile.labelKey}`)}
              </span>
            </Button>
          ))}

          <Link
            to="/$slug/documents"
            params={{ slug }}
            className={cn(
              'flex min-h-11 flex-col items-start justify-center gap-1.5 rounded-lg border border-border bg-background p-3 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            )}
            data-testid="workbench-tile-purchase-doc"
          >
            <span className="inline-flex size-8 items-center justify-center rounded-md bg-primary/10 text-primary">
              <NavIcon name="documents" />
            </span>
            <span className="text-xs font-medium leading-snug text-foreground">
              {t('quickActions.purchaseDocument')}
            </span>
          </Link>

          <Link
            to="/$slug/intake"
            params={{ slug }}
            className={cn(
              'flex min-h-11 flex-col items-start justify-center gap-1.5 rounded-lg border border-border bg-background p-3 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            )}
            data-testid="workbench-tile-multi-intake"
          >
            <span className="inline-flex size-8 items-center justify-center rounded-md bg-primary/10 text-primary">
              <NavIcon name="inbox" />
            </span>
            <span className="text-xs font-medium leading-snug text-foreground">
              {t('quickActions.multiIntake')}
            </span>
          </Link>

          <Link
            to="/$slug/sales-invoices"
            params={{ slug }}
            className={cn(
              'flex min-h-11 flex-col items-start justify-center gap-1.5 rounded-lg border border-border bg-background p-3 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            )}
            data-testid="workbench-tile-sales-doc"
          >
            <span className="inline-flex size-8 items-center justify-center rounded-md bg-primary/10 text-primary">
              <NavIcon name="salesInvoices" />
            </span>
            <span className="text-xs font-medium leading-snug text-foreground">
              {t('quickActions.salesDocument')}
            </span>
          </Link>
        </div>
      </Card>

      {/* Utilities Strip */}
      <Card className="p-4">
        <h3 className="mb-3 text-sm font-semibold text-foreground">{t('utilities.title')}</h3>
        <div
          className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5"
          data-testid="workbench-utilities"
        >
          {!isGlobalPack && (
            <Link
              to="/$slug/portal-invoices"
              params={{ slug }}
              className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="workbench-utility-portal-sync"
            >
              <NavIcon name="portalList" className="text-primary" />
              <span>{t('utilities.portalSync')}</span>
            </Link>
          )}

          {isGlobalPack ? (
            <Link
              to="/$slug/ledger"
              params={{ slug }}
              search={{ report: 'statements' }}
              className="flex min-h-11 items-center gap-2.5 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="workbench-utility-intl-statements"
            >
              <NavIcon name="ledger" className="text-primary" />
              <span>{t('utilities.intlStatements')}</span>
            </Link>
          ) : (
            <Link
              to="/$slug/journal"
              params={{ slug }}
              className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="workbench-utility-excel-export"
            >
              <NavIcon name="vat" className="text-primary" />
              <span>{t('utilities.excelExport')}</span>
            </Link>
          )}

          <Link
            to="/$slug/fixed-assets"
            params={{ slug }}
            className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="workbench-utility-fixed-assets"
          >
            <NavIcon name="fixedAssets" className="text-primary" />
            <span>{t('utilities.fixedAssets')}</span>
          </Link>

          {!isGlobalPack && (
            <Link
              to="/$slug/accounting/month-end"
              params={{ slug }}
              className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="workbench-utility-month-end"
            >
              <NavIcon name="monthEndHub" className="text-primary" />
              <span>{t('utilities.monthEnd')}</span>
            </Link>
          )}

          {isGlobalPack && (
            <Link
              to="/$slug/accounting/reports"
              params={{ slug }}
              className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="workbench-utility-reports-hub"
            >
              <NavIcon name="ledger" className="text-primary" />
              <span>{t('utilities.reportsHub')}</span>
            </Link>
          )}

          {isGlobalPack && (
            <Link
              to="/$slug/accounting/tax-calendar"
              params={{ slug }}
              className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="workbench-utility-tax-calendar"
            >
              <NavIcon name="monthEndHub" className="text-primary" />
              <span>{t('utilities.filingReminders')}</span>
            </Link>
          )}

          <Link
            to="/$slug/accounting/recovery"
            params={{ slug }}
            className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="workbench-utility-voucher-recovery"
          >
            <NavIcon name="journal" className="text-primary" />
            <span>{t('utilities.voucherRecovery')}</span>
          </Link>
        </div>
      </Card>
      {!isGlobalPack && (
        <DebtOffsetAdvancePanel slug={slug} {...(legalEntityId ? { legalEntityId } : {})} ready={ready} />
      )}
    </section>
  );
}
