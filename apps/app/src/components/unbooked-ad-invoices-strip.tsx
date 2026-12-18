// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useState } from 'react';
import { useQueries, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import type {
  AdAccountView,
  AdInvoiceView,
  FinanceAdInvoicePostingStatusResult,
  Party,
  PreparedJournalVoucher,
} from '@ludy/kernel-contract';
import { toast } from '../lib/toast.ts';
import { toUnits } from '../lib/decimal.ts';
import { orpc, client, errorMessage } from '../lib/api.ts';
import { useFormat } from '../i18n/provider.tsx';
import { monthLabel } from '../lib/period-lock.ts';
import { canEnterVoucher } from '../lib/vouchers.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import {
  filterAdAccountsByLegalEntity,
  MAX_UNBOOKED_AD_ACCOUNTS,
  parseAdInvoiceRate,
} from '../lib/ad-invoice-posting.ts';
import { useChosenEntity } from './entity-switcher.tsx';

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

function InvoiceItem({
  invoice,
  account,
  parties,
}: {
  invoice: AdInvoiceView;
  account: AdAccountView;
  parties: readonly Party[];
}) {
  const t = useTranslations('adInvoicePosting');
  const f = useFormat();
  const rateInputId = useId();
  const supplierSelectId = useId();

  const [preparing, setPreparing] = useState(false);
  const [prepared, setPrepared] = useState<PreparedJournalVoucher | null>(null);
  const [submitKey, setSubmitKey] = useState<string | null>(null);
  const [confirmedRate, setConfirmedRate] = useState<string | undefined>(undefined);
  const [rate, setRate] = useState<string>('');
  const [supplierPartyId, setSupplierPartyId] = useState<string>('');
  const [confirmedSupplierPartyId, setConfirmedSupplierPartyId] = useState<string | null>(null);

  const prepareMut = useMutation(orpc.journalVoucher.prepare.mutationOptions());
  const spendQuery = useQuery({
    ...orpc.ads.managedSpend.queryOptions({ input: { adAccountId: account.id, month: invoice.month } }),
    enabled: !!prepared,
    staleTime: 60_000,
  });

  const isForeign = invoice.currency !== 'VND';
  const queryClient = useQueryClient();

  const handlePrepare = async () => {
    if (!supplierPartyId) {
      toast(t('supplierRequired'), 'error');
      return;
    }

    let parsedRate: string | undefined;
    if (isForeign) {
      const canonical = parseAdInvoiceRate(rate);
      if (canonical === null) {
        toast(t('invalidRate'), 'error');
        return;
      }
      parsedRate = canonical;
    }

    try {
      setPreparing(true);
      const req = await prepareMut.mutateAsync({
        adInvoicePosting: {
          adInvoiceId: invoice.id,
          supplierPartyId,
          ...(parsedRate !== undefined ? { rate: parsedRate } : {}),
        },
      });
      setConfirmedRate(parsedRate);
      setConfirmedSupplierPartyId(supplierPartyId);
      setPrepared(req);
      setSubmitKey(crypto.randomUUID());
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setPreparing(false);
    }
  };

  const handleSubmit = async () => {
    if (!prepared || !confirmedSupplierPartyId) return;
    const key = submitKey ?? crypto.randomUUID();
    if (!submitKey) setSubmitKey(key);
    try {
      setPreparing(true);
      await client.inbox.request({
        command: 'finance.journal_voucher.record',
        idempotencyKey: key,
        input: {
          adInvoicePosting: {
            adInvoiceId: invoice.id,
            supplierPartyId: confirmedSupplierPartyId,
            ...(confirmedRate !== undefined ? { rate: confirmedRate } : {}),
          },
        },
      });
      setPrepared(null);
      setSubmitKey(null);
      setConfirmedSupplierPartyId(null);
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

  const confirmedSupplierName =
    prepared?.payload.lines.find((line) => line.party)?.party?.name ??
    parties.find((party) => party.id === confirmedSupplierPartyId)?.name ??
    null;

  return (
    <div className="rounded-md border border-border p-3 text-sm space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          {account.name} - {monthLabel(invoice.month)} ({f.money(invoice.amount, invoice.currency)})
        </span>
        {!prepared && (
          <Button
            variant="outline"
            size="sm"
            className="pointer-coarse:min-h-11"
            onClick={handlePrepare}
            disabled={preparing || !supplierPartyId}
          >
            {t('createVoucher')}
          </Button>
        )}
      </div>

      {!prepared && (
        <div className="flex flex-wrap items-center gap-3 mt-2">
          <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-2 w-full sm:w-auto min-w-0">
            <Label htmlFor={supplierSelectId} className="text-muted-foreground text-xs font-normal whitespace-nowrap">
              {t('supplierLabel')}
            </Label>
            <NativeSelect
              id={supplierSelectId}
              value={supplierPartyId}
              onChange={(e) => {
                setSupplierPartyId(e.target.value);
                setPrepared(null);
                setSubmitKey(null);
                setConfirmedSupplierPartyId(null);
              }}
              className="w-full sm:w-56"
              data-testid={`ad-invoice-supplier-${invoice.id}`}
            >
              <NativeSelectOption value="">{t('supplierPlaceholder')}</NativeSelectOption>
              {parties.map((party) => (
                <NativeSelectOption key={party.id} value={party.id}>
                  {party.taxCode ? `${party.name} (${party.taxCode})` : party.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {isForeign && (
            <div className="flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-2 w-full sm:w-auto min-w-0">
              <Label htmlFor={rateInputId} className="text-muted-foreground text-xs font-normal whitespace-nowrap">
                {t('exchangeRate')}
              </Label>
              <Input
                id={rateInputId}
                value={rate}
                onChange={(e) => {
                  setRate(e.target.value);
                  setPrepared(null);
                  setSubmitKey(null);
                }}
                placeholder="25.400"
                className="w-full sm:w-32"
                data-testid={`ad-invoice-rate-${invoice.id}`}
              />
            </div>
          )}
        </div>
      )}

      {prepared && (
        <div className="mt-3 space-y-3 border-t border-border pt-3">
          {confirmedSupplierName && (
            <p className="text-xs font-medium text-foreground">
              {t('supplierConfirmed', { name: confirmedSupplierName })}
            </p>
          )}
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
                account: prepared.payload.lines[0]?.account || account.expenseAccountCode || '6418',
              })}
            </span>
            {mismatchBadge && <Badge variant="destructive">{t('mismatchBadge')}</Badge>}
          </div>

          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              className="pointer-coarse:min-h-11"
              onClick={() => {
                setPrepared(null);
                setSubmitKey(null);
                setConfirmedSupplierPartyId(null);
              }}
              disabled={preparing}
            >
              {t('actionCancel')}
            </Button>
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
  useModulesVersion();
  const org = useQuery(orpc.org.get.queryOptions());
  const entity = useChosenEntity();

  const canEnter = canEnterVoucher(org.data?.role);
  const modules = installedModules();
  const financeOn = modules.includes('finance');
  const adsOn = modules.includes('ads');
  const stripEnabled = financeOn && adsOn && canEnter && entity.ready;

  const accountsQuery = useQuery({
    ...orpc.ads.accounts.queryOptions(),
    enabled: stripEnabled,
    retry: false,
    staleTime: 60_000,
  });
  const scopedAccounts = filterAdAccountsByLegalEntity(accountsQuery.data ?? [], entity.legalEntityId).slice(
    0,
    MAX_UNBOOKED_AD_ACCOUNTS,
  );

  const invoicesQuery = useQueries({
    queries: scopedAccounts.map((acc) => ({
      ...orpc.ads.invoices.queryOptions({ input: { adAccountId: acc.id } }),
      enabled: stripEnabled,
      retry: false,
      staleTime: 60_000,
    })),
  });

  const allInvoices = invoicesQuery.flatMap((q, i) => {
    const account = scopedAccounts[i];
    if (!account || !q.data) return [];
    return q.data.map((inv) => ({ invoice: inv, account }));
  });

  const invoiceChunks = chunkIds(
    allInvoices.map((x) => x.invoice.id),
    200,
  );

  const statusQueries = useQueries({
    queries: invoiceChunks.map((adInvoiceIds) => ({
      ...orpc.adInvoicePosting.postingStatus.queryOptions({
        input: { adInvoiceIds },
      }),
      enabled: stripEnabled && adInvoiceIds.length > 0,
      retry: false,
      staleTime: 60_000,
    })),
  });

  const allStatusesReady = statusQueries.length > 0 && statusQueries.every((q) => q.isSuccess);
  const statuses: FinanceAdInvoicePostingStatusResult = {};
  for (const q of statusQueries) {
    if (q.data) Object.assign(statuses, q.data);
  }

  const unbooked = allStatusesReady
    ? allInvoices.filter((x) => (statuses[x.invoice.id]?.status ?? 'unposted') === 'unposted')
    : [];

  const partiesQuery = useQuery({
    ...orpc.parties.list.queryOptions({ input: { all: true } }),
    enabled: stripEnabled && unbooked.length > 0,
    retry: false,
    staleTime: 60_000,
  });
  const parties = partiesQuery.data ?? [];

  if (!stripEnabled || !allStatusesReady || unbooked.length === 0) return null;

  return (
    <div className="rounded-lg border border-border p-4 space-y-4">
      <h3 className="font-semibold text-foreground">
        {t('unbookedTitle')} ({unbooked.length})
      </h3>
      <div className="space-y-3">
        {unbooked.map(({ invoice, account }) => (
          <InvoiceItem key={invoice.id} invoice={invoice} account={account} parties={parties} />
        ))}
      </div>
    </div>
  );
}
