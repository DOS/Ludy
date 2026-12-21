// SPDX-License-Identifier: AGPL-3.0-only
// Platform-issued monthly billing invoices shown beside card and bank lines in the Ads books strip (plan docs/plan/ads.md
// section 7.2, slice D, #6735). Reads stored invoices from ads.invoices.list (synced from Google Ads ListInvoices or the
// offline sandbox). Read-only: never posts or creates a ledger document.
import { useQueries, useQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import type { AdAccountView, AdInvoiceView, FinanceAdInvoicePostingStatusResult } from '@ludy/kernel-contract';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { monthLabel } from '../lib/period-lock.ts';
import { AdInvoicePostingBadge } from './unbooked-ad-invoices-strip.tsx';

interface MonthSpend {
  month: string;
  spend: string;
}

const INVOICE_PROVIDERS = new Set(['google_ads', 'sandbox_ads']);

function isFinanceInstalled(): boolean {
  try {
    return installedModules().includes('finance');
  } catch {
    return false;
  }
}

export function AdsPlatformInvoices({
  account,
  rows,
  financeOn: financeOnProp,
}: {
  account: Pick<AdAccountView, 'id' | 'provider'>;
  rows: readonly MonthSpend[];
  financeOn?: boolean | undefined;
}) {
  const t = useTranslations('ads');
  const f = useFormat();
  const headingId = useId();
  useModulesVersion();
  const financeOn = financeOnProp ?? isFinanceInstalled();
  const supported = INVOICE_PROVIDERS.has(account.provider) && rows.length > 0;
  const sortedMonths = rows.map((r) => r.month).sort();
  const fromMonth = sortedMonths[0];
  const toMonth = sortedMonths[sortedMonths.length - 1];

  const query = useQuery({
    ...orpc.ads.invoices.queryOptions({
      input: {
        adAccountId: account.id,
        ...(fromMonth ? { fromMonth } : {}),
        ...(toMonth ? { toMonth } : {}),
      },
    }),
    enabled: supported,
    staleTime: 60_000,
  });

  const invoices = query.data ?? [];
  const invoiceIds = invoices.map((i) => i.id);
  const invoiceChunks: string[][] = [];
  if (financeOn) {
    for (let i = 0; i < invoiceIds.length; i += 200) invoiceChunks.push(invoiceIds.slice(i, i + 200));
  }
  const statusQueries = useQueries({
    queries: invoiceChunks.map((adInvoiceIds) => ({
      ...orpc.adInvoicePosting.postingStatus.queryOptions({
        input: { adInvoiceIds },
      }),
      enabled: financeOn && adInvoiceIds.length > 0,
      staleTime: 60_000,
    })),
  });
  const statusesLoading = financeOn && statusQueries.some((q) => q.isPending);
  const statusesReady = financeOn && statusQueries.length > 0 && statusQueries.every((q) => q.isSuccess);
  const statuses: FinanceAdInvoicePostingStatusResult = {};
  for (const q of statusQueries) {
    if (q.data) Object.assign(statuses, q.data);
  }

  if (!supported) return null;

  const byMonth = new Map<string, AdInvoiceView[]>();
  for (const inv of invoices) {
    const list = byMonth.get(inv.month) ?? [];
    list.push(inv);
    byMonth.set(inv.month, list);
  }

  return (
    <div role="group" aria-labelledby={headingId} className="space-y-2">
      <h3 id={headingId} className="text-sm font-medium text-foreground">
        {t('platformInvoices.title')}
      </h3>
      {query.error ? (
        <p className="text-sm text-muted-foreground" role="status">
          {t('platformInvoices.failed', { reason: errorMessage(query.error) })}
        </p>
      ) : query.isPending ? (
        <div className="space-y-2" aria-busy="true">
          <span className="sr-only">{t('platformInvoices.checking')}</span>
          <Skeleton className="h-5 w-2/3" />
          <Skeleton className="h-5 w-1/2" />
        </div>
      ) : (query.data?.length ?? 0) === 0 ? (
        <p className="text-sm text-muted-foreground">{t('platformInvoices.noneAccount')}</p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">{t('platformInvoices.caption')}</p>
          <ul className="space-y-2">
            {rows.map((row) => {
              const items = byMonth.get(row.month);
              return (
                <li key={row.month} className="text-sm text-foreground">
                  {!items || items.length === 0 ? (
                    <p>
                      <span className="font-medium">{monthLabel(row.month)}</span>
                      <span className="ml-2 text-muted-foreground">{t('platformInvoices.noneMonth')}</span>
                    </p>
                  ) : (
                    <DisclosureCard
                      defaultOpen
                      title={monthLabel(row.month)}
                      summary={t('platformInvoices.summary', { count: items.length })}
                    >
                      <ul className="space-y-1 border-l pl-4">
                        {items.map((inv) => {
                          const voucherCode = statuses[inv.id]?.voucherCode;
                          return (
                            <li key={inv.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                              <span className="font-mono text-xs text-foreground">{inv.externalInvoiceId}</span>
                              {inv.invoiceType === 'credit_memo' && (
                                <span className="text-xs font-medium text-muted-foreground">{t('platformInvoices.creditMemo')}</span>
                              )}
                              {inv.issueDate && (
                                <span className="tabular-nums text-muted-foreground">{t('platformInvoices.issued', { date: f.date(inv.issueDate) })}</span>
                              )}
                              {financeOn &&
                                (statusesLoading ? (
                                  <span role="status" className="inline-flex items-center">
                                    <span className="sr-only">{t('platformInvoices.checking')}</span>
                                    <Skeleton aria-hidden="true" className="inline-block h-5 w-24 align-middle" />
                                  </span>
                                ) : statusesReady ? (
                                  <AdInvoicePostingBadge
                                    state={statuses[inv.id]?.status ?? 'unposted'}
                                    {...(voucherCode != null ? { voucherCode } : {})}
                                  />
                                ) : null)}
                              {inv.fileId ? (
                                <a
                                  href={`/api/files/${inv.fileId}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex max-md:min-h-11 items-center text-link underline"
                                >
                                {t('platformInvoices.openFile')}
                              </a>
                            ) : inv.pdfUrl ? (
                              <a
                                href={inv.pdfUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex max-md:min-h-11 items-center text-link underline"
                              >
                                {t('platformInvoices.openPdf')}
                              </a>
                            ) : null}
                            <span className="ml-auto tabular-nums">{f.money(inv.amount, inv.currency)}</span>
                          </li>
                        );
                        })}
                      </ul>
                    </DisclosureCard>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="text-xs text-subtle-foreground">{t('platformInvoices.hint')}</p>
        </>
      )}
    </div>
  );
}
