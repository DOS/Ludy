// SPDX-License-Identifier: AGPL-3.0-only
// The cash count worksheet on the Kế toán sổ sách tab (kiểm quỹ, #8158 slice 1): the book balance of a cash account on a date (finance.cash_count.worksheet), the amount a person counted (typed, with an optional
// breakdown by denomination the person names), the difference, and a general journal voucher pre-filled with the entry that books it (a shortage to 1381, a surplus to 3381). A WORKSHEET: nothing is posted or stored;
// the voucher is a proposal the person reviews and asks for through the voucher form. The count record can be printed or exported as CSV. A household business has no chart, so it gets the record and no voucher.
// No AI part: the core works with AI off and a person approves the voucher.
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslations } from 'use-intl';
import { isGlobalPack } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableRow } from '@ludy/ui/components/table';
import type { Locale } from '../i18n/locale.ts';
import { useFormat, useLocaleSetting, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  buildCashCountCsv,
  cashCountCsvFilename,
  cashCountDateLabel,
  cashCountMinorUnits,
  cashGap,
  cashGapVoucher,
  denominationProblems,
  denominationTotal,
  isInternationalCashAccountCode,
  parseCashCountAmount,
  resolveCashGapAccounts,
  type CashCountRecord,
  type CashGapKind,
  type DenominationRow,
} from '../lib/cash-count.ts';
import type { JournalCopy } from '../lib/journal-voucher.ts';
import { downloadProjectTasksCsv } from '../lib/project-csv-export.ts';
import { canEnterVoucher, reformatVoucherLineAmount } from '../lib/vouchers.ts';
import { JournalVoucherFormPanel } from '../routes/journal-voucher.tsx';
import { DateInput } from './date-input.tsx';
import { ErrorText } from './ui.tsx';

const FIELD = 'min-h-11 md:min-h-8';

interface RowDraft extends DenominationRow {
  id: number;
  amountLocale: Locale;
}

function localToday(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

// The record as it prints: the browser's own print dialog shows only this block (the rest of the page is hidden while it is mounted), laid out as the lines of a cash count record.
function PrintedRecord({
  record,
  gap,
  currency,
  isGlobalOrg,
  onDone,
}: {
  record: CashCountRecord;
  gap: ReturnType<typeof cashGap> | null;
  currency: string;
  isGlobalOrg: boolean;
  onDone: () => void;
}) {
  const t = useTranslations('financeOverview.cashCount');
  const f = useFormat();
  // The block is in the document once this render commits; print on the next frame, and unmount when the print dialog closes (`onDone` is stable, so this runs once per print).
  useEffect(() => {
    window.addEventListener('afterprint', onDone, { once: true });
    const frame = requestAnimationFrame(() => window.print());
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('afterprint', onDone);
    };
  }, [onDone]);
  const amount = (value: string): string => f.money(value, currency);
  return createPortal(
    <div id="cash-count-print" className="p-8" data-testid="cash-count-print">
      <style>{'@media print { body > :not(#cash-count-print) { display: none !important; } #cash-count-print { color-scheme: light; color: CanvasText; background: Canvas; } } @media screen { #cash-count-print { display: none; } }'}</style>
      <h1 className="text-center text-lg font-semibold">
        {isGlobalOrg ? t('record.titleGlobal', { currency }) : t('record.title')}
      </h1>
      <p className="mt-4 text-sm">
        {t('record.date')}: {f.date(record.date)} · {t('record.account')}: {record.account}
      </p>
      <p className="mt-1 text-sm">
        {t('record.accountant')}: {record.accountantName || '.....................................'}
      </p>
      <p className="mt-1 text-sm">
        {t('record.treasurer')}: {record.treasurerName || '.....................................'}
      </p>
      <Table className="mt-4 w-full border-collapse text-sm">
        <TableBody>
          <TableRow>
            <TableCell className="border p-2">{t('record.book')}</TableCell>
            <TableCell className="border p-2 text-right tabular-nums">{record.bookBalance === null ? '' : amount(record.bookBalance)}</TableCell>
          </TableRow>
          <TableRow>
            <TableCell className="border p-2">{t('record.counted')}</TableCell>
            <TableCell className="border p-2 text-right tabular-nums">{amount(record.counted)}</TableCell>
          </TableRow>
          {record.rows.map((row, index) => (
            <TableRow key={index}>
              <TableCell className="border p-2 pl-6">
                {t('record.denomination')} {row.denomination} × {row.count}
              </TableCell>
              <TableCell className="border p-2 text-right tabular-nums">{amount(denominationTotal([row], currency) ?? '0')}</TableCell>
            </TableRow>
          ))}
          <TableRow>
            <TableCell className="border p-2">{t('record.gap')}</TableCell>
            <TableCell className="border p-2 text-right tabular-nums">{gap ? `${t(`kind.${gap.kind}`)}: ${amount(gap.difference)}` : ''}</TableCell>
          </TableRow>
        </TableBody>
      </Table>
      <p className="mt-4 text-sm">
        {t('record.reason')}: {record.reason}
      </p>
      <p className="mt-2 text-sm">
        {t('record.conclusion')}: {record.conclusion}
      </p>
      <div className="mt-12 grid grid-cols-3 gap-4 text-center text-sm">
        {(['signChief', 'signTreasurer', 'signCounter'] as const).map((key) => (
          <div key={key}>
            <p className="font-medium">{t(`record.${key}`)}</p>
            <p className="text-xs">{t('record.signHint')}</p>
          </div>
        ))}
      </div>
    </div>,
    document.body,
  );
}

export function CashCountCard({ slug, legalEntityId, ready, today = new Date() }: { slug: string; legalEntityId?: string | undefined; ready: boolean; today?: Date }) {
  const t = useTranslations('financeOverview.cashCount');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const [date, setDate] = useState(() => localToday(today));
  const [account, setAccount] = useState('');
  const [countedText, setCountedText] = useState('');
  const [countedLocale, setCountedLocale] = useState<Locale>(locale);
  const [rows, setRows] = useState<RowDraft[]>([]);
  const [nextRowId, setNextRowId] = useState(1);
  const [reason, setReason] = useState('');
  const [conclusion, setConclusion] = useState('');
  const [accountantName, setAccountantName] = useState('');
  const [treasurerName, setTreasurerName] = useState('');
  const [voucher, setVoucher] = useState<{ seq: number; copy: JournalCopy } | null>(null);
  const [printing, setPrinting] = useState(false);
  const finishPrint = useCallback(() => setPrinting(false), []);
  // Another legal entity starts from empty: what was typed for one entity never rides to the next. Reset during render so the first paint of the new entity is already clean.
  const [seenEntity, setSeenEntity] = useState(legalEntityId);
  if (seenEntity !== legalEntityId) {
    setSeenEntity(legalEntityId);
    setAccount('');
    setCountedText('');
    setRows([]);
    setReason('');
    setConclusion('');
    setAccountantName('');
    setTreasurerName('');
    setVoucher(null);
  }
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(date);
  const read = useQuery({
    ...orpc.cashCount.worksheet.queryOptions({ input: { date, ...(legalEntityId ? { legalEntityId } : {}) } }),
    enabled: ready && dateOk,
    retry: false,
  });
  const org = useQuery(orpc.org.get.queryOptions());
  const orgCurrency = useOrgCurrency();
  const orgMatchesSlug = org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const bookCurrency = orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : orgCurrency;
  const currencyDecimals = cashCountMinorUnits(bookCurrency);
  const data = read.data;
  const offered = data?.accounts.filter((a) => a.supported) ?? [];
  const chosen = offered.find((a) => a.account === account) ?? offered[0];
  const bookBalance = data?.bookAvailable && chosen ? chosen.bookBalance : null;
  const useInternationalAccounts = chosen ? isInternationalCashAccountCode(chosen.account) : isGlobalOrg;
  const suspenseAccounts = resolveCashGapAccounts({ account: chosen?.account, isGlobalPack: useInternationalAccounts });

  // Reformat typed counted amount and denominations when UI locale switches mid-edit so decimal vs thousands separators never flip.
  useEffect(() => {
    if (countedLocale !== locale) {
      const next = reformatVoucherLineAmount(countedText, countedLocale, locale, bookCurrency);
      setCountedText(next.amount);
      setCountedLocale(next.amountLocale);
    }
    setRows((current) => {
      if (!current.some((r) => r.amountLocale !== locale)) return current;
      return current.map((r) => {
        if (r.amountLocale === locale) return r;
        const next = reformatVoucherLineAmount(r.denomination, r.amountLocale, locale, bookCurrency);
        return { ...r, denomination: next.amount, amountLocale: next.amountLocale };
      });
    });
  }, [locale, bookCurrency, countedLocale, countedText]);

  const normalizedRows = rows.map((row) => ({
    ...row,
    parsedDenomination: parseCashCountAmount(row.denomination, bookCurrency, row.amountLocale),
  }));
  const rowProblems = normalizedRows
    .map((row, index) => (denominationProblems([{ denomination: row.denomination, count: row.count }], bookCurrency, row.amountLocale).length > 0 ? index : -1))
    .filter((index) => index >= 0);
  const fromRows =
    rows.length > 0 && rowProblems.length === 0
      ? denominationTotal(
          normalizedRows.map((row) => ({ denomination: row.parsedDenomination ?? row.denomination, count: row.count })),
          bookCurrency,
        )
      : null;
  const typed = countedText.trim();
  const parsedTyped = parseCashCountAmount(typed, bookCurrency, countedLocale);
  const counted = rows.length > 0 ? fromRows : parsedTyped;
  const countedBad = rows.length > 0 ? rowProblems.length > 0 : typed !== '' && parsedTyped === null;
  const gap = bookBalance !== null && counted !== null ? cashGap(bookBalance, counted) : null;
  const canPropose = orgMatchesSlug && canEnterVoucher(org.data?.role);
  const household = data?.books === 'household';

  const record: CashCountRecord | null =
    chosen && counted !== null
      ? {
          date,
          account: chosen.account,
          bookBalance,
          counted,
          rows: normalizedRows.map(({ parsedDenomination, denomination, count }) => ({
            denomination: parsedDenomination ?? denomination.trim(),
            count: count.trim(),
          })),
          reason,
          conclusion,
          accountantName,
          treasurerName,
        }
      : null;

  const startVoucher = () => {
    if (!chosen || !gap) return;
    const copy = cashGapVoucher(
      chosen.account,
      gap.difference,
      date,
      {
        description: t('voucherDescription', { date: cashCountDateLabel(date) }),
        note: useInternationalAccounts
          ? t(gap.kind === 'surplus' ? 'voucherNoteSurplusGlobalBody' : 'voucherNoteShortageGlobalBody', {
              account: gap.kind === 'surplus' ? suspenseAccounts.surplus : suspenseAccounts.shortage,
            })
          : t(gap.kind === 'surplus' ? 'voucherNoteSurplusBody' : 'voucherNoteShortageBody'),
      },
      {
        currency: bookCurrency,
        isGlobalPack: useInternationalAccounts,
        shortageAccount: suspenseAccounts.shortage,
        surplusAccount: suspenseAccounts.surplus,
      },
    );
    if (copy) setVoucher((prev) => ({ seq: (prev?.seq ?? 0) + 1, copy }));
  };
  const exportCsv = () => {
    if (!record) return;
    const kinds: Record<CashGapKind, string> = { shortage: t('kind.shortage'), surplus: t('kind.surplus'), none: t('kind.none') };
    const csv = buildCashCountCsv(record, {
      title: isGlobalOrg ? t('record.titleGlobal', { currency: bookCurrency }) : t('record.title'),
      date: t('record.date'),
      account: t('record.account'),
      book: t('record.book'),
      counted: t('record.counted'),
      denomination: t('record.denomination'),
      count: t('record.count'),
      amount: t('record.amount'),
      gap: t('record.gap'),
      gapKind: kinds,
      reason: t('record.reason'),
      conclusion: t('record.conclusion'),
      accountant: t('record.accountant'),
      treasurer: t('record.treasurer'),
    });
    downloadProjectTasksCsv(cashCountCsvFilename(date, { isGlobalPack: isGlobalOrg }), csv);
  };

  return (
    <section aria-labelledby="overview-cash-count" className="mt-8 print:hidden" data-testid="cash-count">
      <Card className="p-4">
        <h2 id="overview-cash-count" className="text-sm font-semibold">
          {t('title')}
        </h2>
        <p className="mt-1 text-xs text-subtle-foreground">
          {isGlobalOrg ? t('subtitleGlobal', { account: chosen?.account ?? '1000' }) : t('subtitle')}
        </p>
        <p className="mt-1 text-xs text-subtle-foreground" data-testid="cash-count-note">
          {t('worksheetNote')}
          {!isGlobalOrg && <> {t('layoutNote')}</>}
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <div>
            <Label htmlFor="cc-date" className="text-xs">
              {t('date')}
            </Label>
            <DateInput id="cc-date" className="w-44" inputClassName={FIELD} value={date} aria-invalid={!dateOk} onChange={setDate} />
          </div>
          <div>
            <Label htmlFor="cc-account" className="text-xs">
              {t('account')}
            </Label>
            <NativeSelect id="cc-account" className={`${FIELD} w-44`} value={chosen?.account ?? ''} disabled={offered.length === 0} onChange={(e) => setAccount(e.target.value)}>
              {offered.map((a) => (
                <NativeSelectOption key={a.account} value={a.account}>
                  {a.account}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>
        {data && data.accounts.some((a) => !a.supported) && (
          <ul className="mt-2 text-xs text-subtle-foreground" data-testid="cash-count-unsupported">
            {data.accounts
              .filter((a) => !a.supported)
              .map((a) => (
                <li key={a.account}>{t('accountUnsupported', { account: a.account })}</li>
              ))}
          </ul>
        )}
        {read.isError && <ErrorText>{errorMessage(read.error)}</ErrorText>}
        {read.isLoading && (
          <p className="mt-3 text-sm text-muted-foreground" role="status" aria-busy="true">
            {t('loading')}
          </p>
        )}
        {data && !data.bookAvailable && (
          <Alert role="note" className="mt-3" data-testid="cash-count-no-book">
            <AlertDescription>{t('bookBlank')}</AlertDescription>
          </Alert>
        )}
        {data && (
          <div className="mt-4 space-y-3">
            <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm">
              <dt className="text-subtle-foreground">{t('bookBalance')}</dt>
              <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid="cash-count-book">
                {bookBalance === null ? '' : f.money(bookBalance, bookCurrency)}
              </dd>
            </dl>
            <div>
              <Label htmlFor={rows.length > 0 ? undefined : 'cc-counted'} className="text-xs">
                {isGlobalOrg ? t('countedGlobal', { currency: bookCurrency }) : t('counted')}
              </Label>
              {rows.length > 0 ? (
                <p id="cc-counted" className="text-sm tabular-nums" data-testid="cash-count-counted-rows">
                  {fromRows === null ? '' : f.money(fromRows, bookCurrency)} <span className="text-xs text-subtle-foreground">{t('countedFromRows')}</span>
                </p>
              ) : (
                <Input
                  id="cc-counted"
                  className={`${FIELD} w-56`}
                  inputMode="decimal"
                  autoComplete="off"
                  value={countedText}
                  aria-invalid={countedBad}
                  onChange={(e) => {
                    setCountedText(e.target.value);
                    setCountedLocale(locale);
                  }}
                />
              )}
            </div>
            <div className="space-y-2" data-testid="cash-count-rows">
              <p className="text-xs font-medium">{t('denominationsTitle')}</p>
              <p className="text-xs text-subtle-foreground">{t('denominationsHint')}</p>
              {rows.map((row, index) => (
                <div key={row.id} className="flex flex-wrap items-end gap-2" data-testid="cash-count-row">
                  <div>
                    <Label htmlFor={`cc-den-${row.id}`} className="text-xs">
                      {isGlobalOrg ? t('denominationGlobal', { currency: bookCurrency }) : t('denomination')}
                    </Label>
                    <Input
                      id={`cc-den-${row.id}`}
                      className={`${FIELD} w-40`}
                      inputMode="decimal"
                      autoComplete="off"
                      value={row.denomination}
                      aria-invalid={rowProblems.includes(index)}
                      onChange={(e) => setRows(rows.map((r) => (r.id === row.id ? { ...r, denomination: e.target.value, amountLocale: locale } : r)))}
                    />
                  </div>
                  <div>
                    <Label htmlFor={`cc-cnt-${row.id}`} className="text-xs">
                      {t('count')}
                    </Label>
                    <Input
                      id={`cc-cnt-${row.id}`}
                      className={`${FIELD} w-28`}
                      inputMode="numeric"
                      autoComplete="off"
                      value={row.count}
                      aria-invalid={rowProblems.includes(index)}
                      onChange={(e) => setRows(rows.map((r) => (r.id === row.id ? { ...r, count: e.target.value } : r)))}
                    />
                  </div>
                  <span className="pb-2 text-sm tabular-nums">{rowProblems.includes(index) ? '' : f.money(denominationTotal([row], bookCurrency, row.amountLocale) ?? '0', bookCurrency)}</span>
                  <Button type="button" variant="outline" className={FIELD} aria-label={`${t('removeRow')} ${index + 1}`} onClick={() => setRows(rows.filter((r) => r.id !== row.id))}>
                    {t('removeRow')}
                  </Button>
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                className={FIELD}
                onClick={() => {
                  setRows([...rows, { id: nextRowId, denomination: '', count: '', amountLocale: locale }]);
                  setNextRowId(nextRowId + 1);
                }}
              >
                {t('addRow')}
              </Button>
            </div>
            {countedBad && (
              <p className="text-xs text-destructive" role="alert">
                {isGlobalOrg && currencyDecimals > 0 ? t('invalidGlobal', { decimals: String(currencyDecimals) }) : t('invalid')}
              </p>
            )}
            {gap && (
              <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm" data-testid="cash-count-gap" data-kind={gap.kind} aria-live="polite">
                <dt className="font-medium">{t('gap')}</dt>
                <dd className="text-right font-sans font-medium tabular-nums whitespace-nowrap">
                  {t(`kind.${gap.kind}`)}
                  {gap.kind === 'none' ? '' : `: ${f.money(gap.difference.replace('-', ''), bookCurrency)}`}
                </dd>
              </dl>
            )}
            <div className="flex flex-wrap items-end gap-3">
              <div>
                <Label htmlFor="cc-accountant" className="text-xs">
                  {t('accountantName')}
                </Label>
                <Input id="cc-accountant" className={`${FIELD} w-56`} autoComplete="off" maxLength={200} value={accountantName} onChange={(e) => setAccountantName(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="cc-treasurer" className="text-xs">
                  {t('treasurerName')}
                </Label>
                <Input id="cc-treasurer" className={`${FIELD} w-56`} autoComplete="off" maxLength={200} value={treasurerName} onChange={(e) => setTreasurerName(e.target.value)} />
              </div>
            </div>
            <div>
              <Label htmlFor="cc-reason" className="text-xs">
                {t('reason')}
              </Label>
              <Input id="cc-reason" className={`${FIELD} w-full max-w-xl`} autoComplete="off" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="cc-conclusion" className="text-xs">
                {t('conclusion')}
              </Label>
              <Input id="cc-conclusion" className={`${FIELD} w-full max-w-xl`} autoComplete="off" maxLength={500} value={conclusion} onChange={(e) => setConclusion(e.target.value)} />
            </div>
            {!isGlobalOrg && gap?.kind === 'shortage' && data.books === 'tt99' && (
              <p className="text-xs text-subtle-foreground" data-testid="cash-count-tt99">
                {t('tt99Body')}
              </p>
            )}
            {household && gap && gap.kind !== 'none' && (
              <p className="text-xs text-subtle-foreground" data-testid="cash-count-household">
                {t('householdNoVoucher')}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-3">
              {canPropose && !household && gap && gap.kind !== 'none' && chosen && (
                <Button type="button" className={FIELD} onClick={startVoucher} data-testid="cash-count-voucher">
                  {t('makeVoucher')}
                </Button>
              )}
              <Button type="button" variant="outline" className={FIELD} disabled={!record || countedBad} onClick={() => setPrinting(true)} data-testid="cash-count-print-button">
                {t('print')}
              </Button>
              <Button type="button" variant="outline" className={FIELD} disabled={!record || countedBad} onClick={exportCsv} data-testid="cash-count-csv">
                {t('exportCsv')}
              </Button>
            </div>
          </div>
        )}
      </Card>
      {voucher && <JournalVoucherFormPanel key={`cash-count-${voucher.seq}`} slug={slug} onClose={() => setVoucher(null)} copyFrom={voucher.copy} />}
      {printing && record && <PrintedRecord record={record} gap={gap} currency={bookCurrency} isGlobalOrg={isGlobalOrg} onDone={finishPrint} />}
    </section>
  );
}
