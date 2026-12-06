// SPDX-License-Identifier: AGPL-3.0-only
// Print-ready balance confirmation letter dialog (bien ban doi chieu cong no, #6815).
// Calls the audited finance.party.balance_confirmation command and renders an A4-printable
// confirmation sheet with opening/turnover/closing balances, open invoices, and two signature blocks.
import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type { PartyBalanceConfirmationAccount } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { balanceSide } from '../lib/ledger.ts';
import { useChosenEntity } from './entity-switcher.tsx';
import { ErrorText, Spinner } from './ui.tsx';

function defaultYearRange(): { fromDate: string; asOfDate: string } {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return {
    fromDate: `${year}-01-01`,
    asOfDate: `${year}-${month}-${day}`,
  };
}

function SignedBalance({ value, currency }: { value: string; currency: string }) {
  const t = useTranslations('balanceConfirmation');
  const f = useFormat();
  const { side, amount } = balanceSide(value);
  if (side === null) return <>{f.money('0', currency)}</>;
  return <>{side === 'debit' ? t('balanceDebit', { amount: f.money(amount, currency) }) : t('balanceCredit', { amount: f.money(amount, currency) })}</>;
}

export interface PartyBalanceConfirmationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  partyId: string;
  partyName: string;
  legalEntityId?: string | undefined;
  defaultAccountCode?: PartyBalanceConfirmationAccount | undefined;
  defaultFromDate?: string | undefined;
  defaultAsOfDate?: string | undefined;
}

export function PartyBalanceConfirmationDialog({
  open,
  onOpenChange,
  partyId,
  partyName,
  legalEntityId,
  defaultAccountCode = '131',
  defaultFromDate,
  defaultAsOfDate,
}: PartyBalanceConfirmationDialogProps) {
  const t = useTranslations('balanceConfirmation');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const chosenEntity = useChosenEntity();
  const effectiveLegalEntityId = legalEntityId ?? chosenEntity.legalEntityId;
  const fallback = defaultYearRange();
  const [fromDate, setFromDate] = useState(defaultFromDate ?? fallback.fromDate);
  const [asOfDate, setAsOfDate] = useState(defaultAsOfDate ?? fallback.asOfDate);
  const [accountCode, setAccountCode] = useState<PartyBalanceConfirmationAccount>(defaultAccountCode);

  const load = useMutation(orpc.parties.balanceConfirmation.mutationOptions());
  const mutateRef = useRef(load.mutate);
  mutateRef.current = load.mutate;

  useEffect(() => {
    if (!open) return;
    const nextFrom = defaultFromDate ?? fallback.fromDate;
    const nextTo = defaultAsOfDate ?? fallback.asOfDate;
    setFromDate(nextFrom);
    setAsOfDate(nextTo);
    setAccountCode(defaultAccountCode);
    mutateRef.current({
      partyId,
      accountCode: defaultAccountCode,
      fromDate: nextFrom,
      asOfDate: nextTo,
      ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
    });
  }, [open, partyId, effectiveLegalEntityId, defaultAccountCode, defaultFromDate, defaultAsOfDate, fallback.fromDate, fallback.asOfDate]);

  const invalidRange = fromDate > asOfDate;
  const data = load.data;

  const handleRefresh = () => {
    if (invalidRange) return;
    load.mutate({
      partyId,
      accountCode,
      fromDate,
      asOfDate,
      ...(effectiveLegalEntityId ? { legalEntityId: effectiveLegalEntityId } : {}),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tCommon('close')}
        className="max-h-[90dvh] max-w-4xl overflow-y-auto print:static print:max-h-none print:max-w-none print:translate-x-0 print:translate-y-0 print:overflow-visible print:border-0 print:p-0 print:shadow-none print:ring-0"
        data-testid="balance-confirmation-dialog"
      >
        <DialogHeader className="print:hidden">
          <DialogTitle>{t('dialogTitle', { name: partyName })}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-3 rounded-lg border border-border bg-muted/30 p-3 print:hidden">
            <label className="text-xs">
              <span className="text-subtle-foreground">{t('fromDate')}</span>
              <Input
                type="date"
                className="mt-1 min-h-11 w-40"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                aria-label={t('fromDate')}
              />
            </label>
            <label className="text-xs">
              <span className="text-subtle-foreground">{t('asOfDate')}</span>
              <Input
                type="date"
                className="mt-1 min-h-11 w-40"
                value={asOfDate}
                onChange={(e) => setAsOfDate(e.target.value)}
                aria-label={t('asOfDate')}
              />
            </label>
            <label className="text-xs">
              <span className="text-subtle-foreground">{t('account')}</span>
              <NativeSelect
                className="mt-1 min-h-11 w-52"
                value={accountCode}
                onChange={(e) => setAccountCode(e.target.value as PartyBalanceConfirmationAccount)}
                aria-label={t('account')}
              >
                <NativeSelectOption value="131">{t('account131')}</NativeSelectOption>
                <NativeSelectOption value="331">{t('account331')}</NativeSelectOption>
              </NativeSelect>
            </label>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" className="min-h-11" disabled={load.isPending || invalidRange} onClick={handleRefresh}>
                {t('refresh')}
              </Button>
              <Button
                type="button"
                className="min-h-11"
                disabled={load.isPending || !data}
                onClick={() => window.print()}
                data-testid="balance-confirmation-print"
              >
                {t('print')}
              </Button>
            </div>
          </div>

          <p className="rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground print:hidden" data-testid="balance-confirmation-ly-note">
            {t('lyNote')}
          </p>

          {invalidRange && <ErrorText>{t('invalidDateRange')}</ErrorText>}
          {load.error && <ErrorText>{errorMessage(load.error)}</ErrorText>}
          {load.isPending && (
            <div className="flex items-center justify-center py-8 print:hidden">
              <Spinner />
            </div>
          )}

          {data && !load.isPending && (
            <article
              className="balance-confirmation-sheet space-y-5 rounded-lg border border-border bg-background p-6 text-sm text-foreground print:rounded-none print:border-0 print:p-0"
              aria-label={data.wording.title}
              data-testid="balance-confirmation-sheet"
            >
              <header className="space-y-1 text-center">
                <p className="text-xs font-semibold">{t('nationalMottoTop')}</p>
                <p className="text-xs font-medium">{t('nationalMottoBottom')}</p>
                <h2 className="pt-2 text-lg font-bold tracking-tight">{data.wording.title}</h2>
                <p className="text-xs text-muted-foreground">{data.wording.subtitle}</p>
              </header>

              <section className="grid gap-4 border-y border-border py-3 sm:grid-cols-2 print:grid-cols-2">
                <div className="space-y-0.5">
                  <p className="text-xs font-semibold text-muted-foreground">{t('sideA')}</p>
                  <p className="font-semibold text-foreground">{data.entity.name}</p>
                  {data.entity.taxCode && (
                    <p className="text-xs text-muted-foreground">
                      {t('taxCode')}: <span className="font-mono">{data.entity.taxCode}</span>
                    </p>
                  )}
                  {data.entity.address && (
                    <p className="text-xs text-muted-foreground">
                      {t('address')}: {data.entity.address}
                    </p>
                  )}
                </div>
                <div className="space-y-0.5">
                  <p className="text-xs font-semibold text-muted-foreground">{t('sideB')}</p>
                  <p className="font-semibold text-foreground">{data.party.name}</p>
                  {data.party.taxCode && (
                    <p className="text-xs text-muted-foreground">
                      {t('taxCode')}: <span className="font-mono">{data.party.taxCode}</span>
                    </p>
                  )}
                  {data.party.address && (
                    <p className="text-xs text-muted-foreground">
                      {t('address')}: {data.party.address}
                    </p>
                  )}
                </div>
              </section>

              <section className="space-y-2">
                <h3 className="text-sm font-semibold text-foreground">{t('summaryHeading')}</h3>
                <div className="overflow-x-auto print:overflow-visible">
                  <table className="w-full border-collapse text-sm">
                    <thead>
                      <tr className="border-b border-border text-xs text-muted-foreground">
                        <th scope="col" className="py-2 pr-4 text-left font-medium">
                          {t('summaryItem')}
                        </th>
                        <th scope="col" className="py-2 text-right font-medium">
                          {t('summaryAmount')} ({data.currency})
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      <tr>
                        <td className="py-2 pr-4">{t('openingBalance', { date: f.date(data.fromDate) })}</td>
                        <td className="py-2 text-right tabular-nums">
                          <SignedBalance value={data.summary.openingBalance} currency={data.currency} />
                        </td>
                      </tr>
                      <tr>
                        <td className="py-2 pr-4">{t('periodDebit')}</td>
                        <td className="py-2 text-right tabular-nums">{f.money(data.summary.periodDebit, data.currency)}</td>
                      </tr>
                      <tr>
                        <td className="py-2 pr-4">{t('periodCredit')}</td>
                        <td className="py-2 text-right tabular-nums">{f.money(data.summary.periodCredit, data.currency)}</td>
                      </tr>
                      <tr className="font-semibold">
                        <td className="py-2 pr-4">{t('closingBalance', { date: f.date(data.asOfDate) })}</td>
                        <td className="py-2 text-right tabular-nums">
                          <SignedBalance value={data.summary.closingBalance} currency={data.currency} />
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="space-y-2">
                <h3 className="text-sm font-semibold text-foreground">{t('openInvoicesHeading', { date: f.date(data.asOfDate) })}</h3>
                {data.openInvoices.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('noOpenInvoices')}</p>
                ) : (
                  <div className="overflow-x-auto print:overflow-visible">
                    <table className="w-full border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-border text-muted-foreground">
                          <th scope="col" className="py-1.5 pr-3 text-left font-medium">
                            {t('colInvoice')}
                          </th>
                          <th scope="col" className="py-1.5 pr-3 text-left font-medium">
                            {t('colDate')}
                          </th>
                          <th scope="col" className="py-1.5 pr-3 text-left font-medium">
                            {t('colDueDate')}
                          </th>
                          <th scope="col" className="py-1.5 pr-3 text-right font-medium">
                            {t('colTotal')}
                          </th>
                          <th scope="col" className="py-1.5 pr-3 text-right font-medium">
                            {t('colSettled')}
                          </th>
                          <th scope="col" className="py-1.5 text-right font-medium">
                            {t('colRemaining')}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {data.openInvoices.map((inv) => (
                          <tr key={inv.id} className="print:break-inside-avoid">
                            <td className="py-1.5 pr-3 font-mono">
                              {[inv.series, inv.number].filter(Boolean).join(' / ') || inv.id.slice(0, 8)}
                            </td>
                            <td className="py-1.5 pr-3 tabular-nums">{f.date(inv.date)}</td>
                            <td className="py-1.5 pr-3 tabular-nums">{f.date(inv.dueDate)}</td>
                            <td className="py-1.5 pr-3 text-right tabular-nums">{f.money(inv.total, data.currency)}</td>
                            <td className="py-1.5 pr-3 text-right tabular-nums">{f.money(inv.settled, data.currency)}</td>
                            <td className="py-1.5 text-right font-medium tabular-nums">{f.money(inv.remaining, data.currency)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {data.summary.unlinkedBalance !== '0' && (
                  <p className="text-xs text-muted-foreground">
                    {t('unlinkedBalanceNote', { amount: f.money(data.summary.unlinkedBalance, data.currency) })}
                  </p>
                )}
              </section>

              <p className="text-xs leading-relaxed text-foreground">{data.wording.confirmationStatement}</p>

              <section className="grid grid-cols-2 gap-8 pt-4 text-center print:break-inside-avoid">
                <div className="space-y-1">
                  <p className="text-xs font-semibold">{data.signatures.entitySide.title}</p>
                  <p className="text-xs font-medium">{data.signatures.entitySide.partyName}</p>
                  <p className="text-xs text-muted-foreground italic">{data.signatures.entitySide.roleLabel}</p>
                  <div className="h-20" aria-hidden="true" />
                </div>
                <div className="space-y-1">
                  <p className="text-xs font-semibold">{data.signatures.counterpartySide.title}</p>
                  <p className="text-xs font-medium">{data.signatures.counterpartySide.partyName}</p>
                  <p className="text-xs text-muted-foreground italic">{data.signatures.counterpartySide.roleLabel}</p>
                  <div className="h-20" aria-hidden="true" />
                </div>
              </section>

              <footer className="border-t border-border pt-2 text-xs text-subtle-foreground">
                {data.wording.practiceNote}
              </footer>
            </article>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
