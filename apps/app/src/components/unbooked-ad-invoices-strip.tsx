// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { useQueries, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { toast } from '../lib/toast.ts';
import { toUnits } from '../lib/decimal.ts';
import { orpc, client, errorMessage } from '../lib/api.ts';
import { useFormat } from '../i18n/provider.tsx';
import { monthLabel } from '../lib/period-lock.ts';
import { canEnterVoucher } from '../lib/vouchers.ts';
import { installedModules } from '../lib/org-modules.ts';
import type { AdAccountView, AdInvoiceView, FinanceAdInvoicePostingStatusResult, PreparedJournalVoucher } from '@ludy/kernel-contract';

function chunkIds(ids: readonly string[], size = 200): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) chunks.push(ids.slice(i, i + size));
  return chunks;
}

export function AdInvoicePostingBadge({
  state,
  voucherCode,
}: {
  state: 'none' | 'unposted' | 'proposing' | 'posted';
  voucherCode?: string | undefined;
}) {
  const t = useTranslations('adInvoicePosting');
  if (state === 'posted') {
    return <Badge variant="secondary">{t('badgePosted', { voucherCode: voucherCode ?? 'NVK...' })}</Badge>;
  }
  if (state === 'proposing') {
    return <Badge variant="secondary">{t('badgeProposed')}</Badge>;
  }
  return <Badge variant="outline">{t('badgeNone')}</Badge>;
}

function InvoiceItem({ invoice, account }: { invoice: AdInvoiceView; account: AdAccountView }) {
  const t = useTranslations('adInvoicePosting');
  const f = useFormat();
  
  const [preparing, setPreparing] = useState(false);
  const [prepared, setPrepared] = useState<PreparedJournalVoucher | null>(null);
  const [submitKey, setSubmitKey] = useState<string | null>(null);
  const [confirmedRate, setConfirmedRate] = useState<number | undefined>(undefined);
  const [rate, setRate] = useState<string>('');
  
  const prepareMut = useMutation(orpc.journalVoucher.prepare.mutationOptions());
  const spendQuery = useQuery({
    ...orpc.ads.managedSpend.queryOptions({ input: { adAccountId: account.id, month: invoice.month } }),
    enabled: !!prepared,
  });
  
  const isForeign = invoice.currency !== 'VND';
  
  const queryClient = useQueryClient();

  const handlePrepare = async () => {
    let parsedRate: number | undefined;
    if (isForeign && rate.trim()) {
      parsedRate = Number(rate.trim().replace(',', '.'));
      if (!Number.isFinite(parsedRate) || parsedRate <= 0) {
        toast(t('invalidRate'), 'error');
        return;
      }
    }
    
    try {
      setPreparing(true);
      const req = await prepareMut.mutateAsync({ 
        adInvoicePosting: { 
          adInvoiceId: invoice.id, 
          ...(parsedRate !== undefined ? { rate: parsedRate } : {}) 
        } 
      });
      setConfirmedRate(parsedRate);
      setPrepared(req);
      setSubmitKey(crypto.randomUUID());
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setPreparing(false);
    }
  };

  const handleSubmit = async () => {
    if (!prepared) return;
    const key = submitKey ?? crypto.randomUUID();
    if (!submitKey) setSubmitKey(key);
    try {
      setPreparing(true);
      await client.inbox.request({
        command: 'finance.journal_voucher.record',
        idempotencyKey: key,
        input: { adInvoicePosting: { adInvoiceId: invoice.id, ...(confirmedRate !== undefined ? { rate: confirmedRate } : {}) } },
      });
      setPrepared(null);
      setSubmitKey(null);
      queryClient.invalidateQueries({ queryKey: orpc.adInvoicePosting.postingStatus.key() });
      toast(t('submitSuccess'), 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setPreparing(false);
    }
  };

  let mismatchBadge = false;
  if (spendQuery.data) {
    const currencySpend = spendQuery.data.currencies.find((c) => c.currency === invoice.currency);
    if (currencySpend) {
      const invUnits = toUnits(invoice.amount);
      const spendUnits = toUnits(currencySpend.totalSpend);
      if (invUnits > 0n) {
        const diff = spendUnits > invUnits ? spendUnits - invUnits : invUnits - spendUnits;
        if (diff * 100n > invUnits * 5n) {
          mismatchBadge = true;
        }
      }
    }
  }

  return (
    <div className="rounded-md border border-border p-3 text-sm space-y-2">
      <div className="flex items-center justify-between">
        <span className="font-medium text-foreground">
          {account.name} - {monthLabel(invoice.month)} ({f.money(invoice.amount)} {invoice.currency})
        </span>
        {!prepared && (
          <Button variant="outline" size="sm" className="pointer-coarse:min-h-11" onClick={handlePrepare} disabled={preparing}>
            {t('createVoucher')}
          </Button>
        )}
      </div>
      
      {!prepared && isForeign && (
        <div className="flex items-center gap-2 mt-2">
          <label className="text-muted-foreground text-xs">{t('exchangeRate')}</label>
          <Input 
            value={rate} 
            onChange={(e) => {
              setRate(e.target.value);
              setPrepared(null);
              setSubmitKey(null);
            }} 
            placeholder="25400" 
            className="w-32 h-8 pointer-coarse:min-h-11 text-xs" 
          />
        </div>
      )}

      {prepared && (
        <div className="mt-3 space-y-3 border-t border-border pt-3">
          <div className="space-y-1 text-xs">
            {prepared.payload.lines.map((line, i) => (
              <div key={i} className="flex justify-between">
                <span>{line.account}</span>
                <span>{f.money(line.debit !== '0' ? line.debit : line.credit)}</span>
              </div>
            ))}
          </div>
          
          <div className="flex flex-wrap items-center gap-2 mt-2 text-xs text-muted-foreground bg-muted p-2 rounded-md">
            <span>
              {t('explanation', {
                provider: account.provider,
                month: monthLabel(invoice.month),
                account: prepared.payload.lines[0]?.account || account.expenseAccountCode || '6418'
              })}
            </span>
            {mismatchBadge && (
              <Badge variant="destructive">{t('mismatchBadge')}</Badge>
            )}
          </div>

          <div className="flex justify-end">
            <Button size="sm" className="pointer-coarse:min-h-11" onClick={handleSubmit} disabled={preparing}>
              {t('actionSubmit')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function UnbookedAdInvoicesStrip({ slug: _slug }: { slug: string }) {
  const t = useTranslations('adInvoicePosting');
  const org = useQuery(orpc.org.get.queryOptions());

  const canEnter = canEnterVoucher(org.data?.role);
  const financeOn = installedModules().includes('finance');
  
  const accountsQuery = useQuery({
    ...orpc.ads.accounts.queryOptions(),
    enabled: !!financeOn && canEnter,
    retry: false,
  });
  const accounts = accountsQuery.data ?? [];
  
  const invoicesQuery = useQueries({
    queries: accounts.map((acc) => ({
      ...orpc.ads.invoices.queryOptions({ input: { adAccountId: acc.id } }),
      retry: false,
    })),
  });

  const allInvoices = invoicesQuery.flatMap((q, i) => {
    const account = accounts[i];
    if (!account || !q.data) return [];
    return q.data.map(inv => ({ invoice: inv, account }));
  });

  const invoiceChunks = chunkIds(allInvoices.map(x => x.invoice.id), 200);

  const statusQueries = useQueries({
    queries: invoiceChunks.map((adInvoiceIds) => ({
      ...orpc.adInvoicePosting.postingStatus.queryOptions({
        input: { adInvoiceIds },
      }),
      retry: false,
    })),
  });

  const allStatusesReady = statusQueries.length > 0 && statusQueries.every((q) => q.isSuccess);
  const statuses: FinanceAdInvoicePostingStatusResult = {};
  for (const q of statusQueries) {
    if (q.data) Object.assign(statuses, q.data);
  }

  if (!financeOn || !canEnter || !allStatusesReady) return null;

  const unbooked = allInvoices.filter(x => {
    const s = statuses[x.invoice.id]?.status ?? 'unposted';
    return s === 'unposted';
  });

  if (unbooked.length === 0) return null;

  return (
    <div className="rounded-lg border border-border p-4 space-y-4">
      <h3 className="font-semibold text-foreground">{t('unbookedTitle')} ({unbooked.length})</h3>
      <div className="space-y-3">
        {unbooked.map(({ invoice, account }) => (
          <InvoiceItem key={invoice.id} invoice={invoice} account={account} />
        ))}
      </div>
    </div>
  );
}
