// SPDX-License-Identifier: AGPL-3.0-only
// The year-end revaluation worksheet of foreign-currency balances, on the Kế toán Tổng quan (#6896, slice 1): for a reporting date, the open foreign-currency invoices from the books and the balances the books cannot
// know (foreign cash and bank, loans, deposits: typed here), each set at the rate typed for its currency, with the difference and where it goes under the entity's regime. A WORKSHEET: nothing is posted or stored, the
// card says so on its face and labels every figure provisional until the accountant confirms it (#61). One rate per currency for assets and liabilities alike, never fixed or fetched. No AI part.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { isInternationalRegime, type FxRevaluation, type FxRevaluationRow } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { defaultFxDate, emptyFxRow, fxCurrenciesFor, fxItemsOf, fxMinorUnits, fxRatesOf, type FxRowDraft } from '../lib/fx-revaluation.ts';
import { fxRevaluationVoucher, fxVoucherToJournalCopy, postedFxRevaluation, type FxVoucherBlock } from '../lib/fx-revaluation-voucher.ts';
import type { JournalCopy } from '../lib/journal-voucher.ts';
import { canEnterVoucher } from '../lib/vouchers.ts';
import { JournalVoucherFormPanel } from '../routes/journal-voucher.tsx';
import { DateInput } from './date-input.tsx';
import { ErrorText } from './ui.tsx';

const FIELD = 'min-h-11 md:min-h-8 pointer-coarse:min-h-11';

// The worksheet of a read: the rule and where the difference goes, the rows, the totals and what the rule leaves out.
function FxRevaluationTable({ data, bookCurrency, excluded, onToggle }: { data: FxRevaluation; bookCurrency: string; excluded: ReadonlySet<string>; onToggle: (documentId: string) => void }) {
  const t = useTranslations('financeOverview.fx');
  const f = useFormat();
  const money = (value: string) => f.money(value, bookCurrency);
  const outcome = (r: FxRevaluationRow) => (r.excluded ? t('excludedBadge') : t(`outcome.${r.outcome}`));
  return (
    <div data-testid="fx-table">
      <Alert role="note" className="mb-3" data-testid="fx-rule">
        <AlertDescription>
          {t(data.regime === 'tt99' ? 'ruleTt99' : isInternationalRegime(data.regime) ? 'ruleIntl' : 'ruleTt133')}{' '}
          {t(data.destination === 'tt99_direct' ? 'destTt99' : data.destination === 'intl_direct' ? 'destIntl' : 'destTt133')}
        </AlertDescription>
      </Alert>
      <p className="mb-3 text-xs text-subtle-foreground" data-testid="fx-as-at-note">{t('asAtNote')}</p>
      {data.truncated && (
        <Alert role="note" className="mb-3" data-testid="fx-truncated">
          <AlertDescription>{t('truncated')}</AlertDescription>
        </Alert>
      )}
      {data.rows.length === 0 ? (
        <p className="py-3 text-sm text-subtle-foreground" data-testid="fx-empty">{t('empty')}</p>
      ) : (
        <Table className="min-w-[44rem] [&_td]:whitespace-normal">
          <TableCaption className="sr-only">{t('tableCaption')}</TableCaption>
          <TableHeader>
            <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
              <TableHead scope="col" className="py-2 pr-3 pl-0 font-medium text-subtle-foreground">{t('col.item')}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 font-medium text-subtle-foreground">{t('col.account')}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('col.foreign')}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('col.book', { bookCurrency })}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('col.revalued', { bookCurrency })}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('col.difference', { bookCurrency })}</TableHead>
              <TableHead scope="col" className="py-2 px-0 font-medium text-subtle-foreground">{t('col.outcome')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.rows.map((r, index) => (
              <TableRow key={`${r.documentId ?? 'typed'}-${index}`} className={r.excluded ? 'text-subtle-foreground' : undefined} data-testid="fx-row" data-outcome={r.excluded ? 'excluded' : r.outcome}>
                <TableCell className="py-2 pr-3 pl-0">
                  {r.label}
                  {r.documentId && (
                    <span className="mt-1 flex items-center gap-2 text-xs">
                      <Checkbox id={`fx-ex-${r.documentId}`} aria-label={`${t('leaveOut')}: ${r.label}`} checked={excluded.has(r.documentId)} onCheckedChange={() => onToggle(r.documentId as string)} />
                      <Label htmlFor={`fx-ex-${r.documentId}`} className="text-xs">{t('leaveOut')}</Label>
                    </span>
                  )}
                </TableCell>
                <TableCell className="py-2 pr-3 pl-0 font-mono">{r.account}</TableCell>
                <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">{r.foreignBalance} {r.currency}</TableCell>
                <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">{money(r.bookVnd)}</TableCell>
                <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">{r.revaluedVnd === null ? '' : money(r.revaluedVnd)}</TableCell>
                <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">{r.difference === null ? '' : money(r.difference)}</TableCell>
                <TableCell className="py-2 px-0">{outcome(r)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {data.needsRate > 0 && <p className="mt-2 text-sm" data-testid="fx-needs-rate">{t('needsRate', { count: data.needsRate })}</p>}
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm" data-testid="fx-totals">
        <dt className="text-subtle-foreground">{t('gain')}</dt>
        <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid="fx-gain">{money(data.totals.gain)}</dd>
        <dt className="text-subtle-foreground">{t('loss')}</dt>
        <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid="fx-loss">{money(data.totals.loss)}</dd>
        <dt className="font-medium">{t('net')}</dt>
        <dd className="text-right font-sans font-medium tabular-nums whitespace-nowrap" data-testid="fx-net">{money(data.totals.net)}</dd>
      </dl>
      {data.byCurrency.length > 1 && (
        <ul className="mt-2 text-xs text-subtle-foreground" data-testid="fx-by-currency">
          {data.byCurrency.map((c) => (
            <li key={c.currency}>{t('byCurrency', { currency: c.currency, gain: money(c.gain), loss: money(c.loss), net: money(c.net) })}</li>
          ))}
        </ul>
      )}
      <div className="mt-3 text-xs text-subtle-foreground" data-testid="fx-not-revalued">
        <p className="font-medium">{t('notRevaluedTitle')}</p>
        <ul className="list-disc pl-5">
          {data.notRevalued.map((key) => (
            <li key={key}>{t(`notRevalued.${key}`)}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function RowEditor({ index, row, bookCurrency, bad, onChange, onRemove }: { index: number; row: FxRowDraft; bookCurrency: string; bad: boolean; onChange: (row: FxRowDraft) => void; onRemove: () => void }) {
  const t = useTranslations('financeOverview.fx');
  const id = `fx-row-${index}`;
  const currencies = fxCurrenciesFor(bookCurrency);
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="fx-typed-row">
      <div>
        <Label htmlFor={`${id}-account`} className="text-xs">{t('typed.account')}</Label>
        <Input id={`${id}-account`} className={`${FIELD} w-24`} inputMode="numeric" autoComplete="off" value={row.account} aria-invalid={bad} onChange={(e) => onChange({ ...row, account: e.target.value })} />
      </div>
      <div>
        <Label htmlFor={`${id}-currency`} className="text-xs">{t('typed.currency')}</Label>
        <NativeSelect id={`${id}-currency`} className={`${FIELD} w-24 pointer-coarse:[&_select]:min-h-11`} value={row.currency} onChange={(e) => onChange({ ...row, currency: e.target.value })}>
          {currencies.map((c) => (
            <NativeSelectOption key={c} value={c}>{c}</NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <div>
        <Label htmlFor={`${id}-foreign`} className="text-xs">{t('typed.foreign')}</Label>
        <Input id={`${id}-foreign`} className={`${FIELD} w-36`} inputMode="decimal" autoComplete="off" value={row.foreign} aria-invalid={bad} onChange={(e) => onChange({ ...row, foreign: e.target.value })} />
      </div>
      <div>
        <Label htmlFor={`${id}-book`} className="text-xs">{t('typed.book', { bookCurrency })}</Label>
        <Input id={`${id}-book`} className={`${FIELD} w-40`} inputMode="decimal" autoComplete="off" value={row.book} aria-invalid={bad} onChange={(e) => onChange({ ...row, book: e.target.value })} />
      </div>
      <div>
        <Label htmlFor={`${id}-label`} className="text-xs">{t('typed.label')}</Label>
        <Input id={`${id}-label`} className={`${FIELD} w-44`} autoComplete="off" maxLength={200} value={row.label} onChange={(e) => onChange({ ...row, label: e.target.value })} />
      </div>
      <Button type="button" variant="outline" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11" onClick={onRemove}>
        {t('typed.remove')}
      </Button>
    </div>
  );
}

export function FxRevaluationCard({ slug, legalEntityId, ready, today = new Date() }: { slug: string; legalEntityId?: string | undefined; ready: boolean; today?: Date }) {
  const t = useTranslations('financeOverview.fx');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const [asOf, setAsOf] = useState(() => defaultFxDate(today));
  const [bank, setBank] = useState('');
  const [rateTexts, setRateTexts] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<FxRowDraft[]>([]);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  // The pre-filled general journal voucher panel opened from the worksheet (#6934); nothing is posted until approved in the Inbox.
  const [voucherOpen, setVoucherOpen] = useState<{ seq: number; copy: JournalCopy } | null>(null);
  // What was last asked: the card reads on the first look and again only when the user presses the button, so typing never fires a read.
  const [asked, setAsked] = useState<{ asOf: string; bankName?: string; rates: Array<{ currency: string; rate: string }>; items: ReturnType<typeof fxItemsOf>['items']; excludedDocumentIds: string[] }>(() => ({
    asOf: defaultFxDate(today),
    rates: [],
    items: [],
    excludedDocumentIds: [],
  }));
  // Another tenant or legal entity starts from empty: what was typed for one scope (rates, rows, the invoices left out) never rides to the next. Reset during render, so the first paint of the new scope is already clean.
  const [seenScope, setSeenScope] = useState(() => ({ slug, legalEntityId }));
  if (seenScope.slug !== slug || seenScope.legalEntityId !== legalEntityId) {
    const resetDate = defaultFxDate(today);
    setSeenScope({ slug, legalEntityId });
    setAsOf(resetDate);
    setBank('');
    setRateTexts({});
    setDrafts([]);
    setExcluded(new Set());
    setVoucherOpen(null);
    setAsked({ asOf: resetDate, rates: [], items: [], excludedDocumentIds: [] });
  }
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak a previous org's book currency, role, worksheet, or draft voucher across a tenant switch.
  const orgMatchesSlug = org.data?.slug === slug;
  const orgMismatch = org.data?.slug !== undefined && org.data.slug !== slug;
  const bookCurrency = (orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : undefined) ?? orgCurrency;
  const normalizedCurrency = bookCurrency.trim().toUpperCase() || 'VND';
  const { rates, invalid: badRates } = fxRatesOf(rateTexts);
  const { items, invalid: badRows } = fxItemsOf(drafts, bookCurrency);
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(asOf);
  const inputsValid = dateOk && badRates.length === 0 && badRows.length === 0;
  const canAsk = orgMatchesSlug && inputsValid;
  const input = { ...asked, ...(legalEntityId ? { legalEntityId } : {}) };
  const read = useQuery({ ...orpc.financeFxRevaluation.get.queryOptions({ input }), enabled: ready && orgMatchesSlug, retry: false });
  const scopedData = orgMismatch ? undefined : read.data;
  const entryDate = scopedData?.asOf ?? asked.asOf;
  const journal = useQuery({
    ...orpc.journal.list.queryOptions({ input: { from: entryDate, to: entryDate, ...(legalEntityId ? { legalEntityId } : {}) } }),
    enabled: ready && orgMatchesSlug && Boolean(scopedData),
    retry: false,
  });
  const canPropose = orgMatchesSlug && canEnterVoucher(org.data?.role);
  const posted = scopedData && journal.data ? postedFxRevaluation(journal.data, scopedData.asOf) : null;
  const voucherResult =
    scopedData && !orgMismatch ? fxRevaluationVoucher(scopedData, { body: t('voucher.description'), bookCurrency }) : null;
  const blockMessage = (block: FxVoucherBlock): string => {
    if (block === 'not_whole') {
      if (normalizedCurrency === 'VND') return t('voucher.blocks.not_whole');
      const decimals = fxMinorUnits(normalizedCurrency);
      return decimals === 0
        ? t('voucher.blocks.not_whole_zero_currency', { currency: normalizedCurrency })
        : t('voucher.blocks.not_whole_currency', { currency: normalizedCurrency, decimals: String(decimals) });
    }
    if (block === 'party_missing' && scopedData && isInternationalRegime(scopedData.regime)) {
      return t('voucher.blocks.party_missing_intl');
    }
    return t(`voucher.blocks.${block}`);
  };
  const ask = () => {
    if (!orgMatchesSlug) return;
    setVoucherOpen(null);
    setAsked({ asOf, ...(bank.trim() !== '' ? { bankName: bank.trim() } : {}), rates, items, excludedDocumentIds: [...excluded] });
  };
  return (
    <section aria-labelledby="overview-fx" className="mt-8" data-testid="fx-revaluation">
      <Card className="p-4">
        <div className="flex items-center gap-1.5">
          <h2 id="overview-fx" className="text-sm font-semibold">{t('title')}</h2>
          <InfoPopover label={t('title')} side="bottom" align="start">
            {t('subtitleInfo')}
          </InfoPopover>
        </div>
        <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        <p className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded border px-1.5 py-0.5 font-semibold text-foreground" data-testid="fx-badge">{t('badge')}</span>
          <span className="text-subtle-foreground" data-testid="fx-provisional">{t('provisional')}</span>
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <div>
            <Label htmlFor="fx-date" className="text-xs">{t('date')}</Label>
            <DateInput id="fx-date" className="w-44" inputClassName={FIELD} value={asOf} aria-invalid={!dateOk} onChange={setAsOf} />
          </div>
          <div>
            <Label htmlFor="fx-bank" className="text-xs">{t('bank')}</Label>
            <Input id="fx-bank" className={`${FIELD} w-56`} autoComplete="off" maxLength={200} value={bank} aria-describedby="fx-bank-hint" onChange={(e) => setBank(e.target.value)} />
          </div>
          {(scopedData?.currencies ?? []).map((c) => (
            <div key={c.currency}>
              <Label htmlFor={`fx-rate-${c.currency}`} className="text-xs">{t('rateFor', { currency: c.currency, bookCurrency })}</Label>
              <Input
                id={`fx-rate-${c.currency}`}
                className={`${FIELD} w-40`}
                inputMode="decimal"
                autoComplete="off"
                value={rateTexts[c.currency] ?? c.rate ?? ''}
                aria-invalid={badRates.includes(c.currency)}
                onChange={(e) => setRateTexts({ ...rateTexts, [c.currency]: e.target.value })}
              />
            </div>
          ))}
        </div>
        <p id="fx-bank-hint" className="mt-1 text-xs text-subtle-foreground">{t('rateHint', { bookCurrency })}</p>
        <div className="mt-3 space-y-2" data-testid="fx-typed">
          <p className="text-xs font-medium">{t('typed.title')}</p>
          <p className="text-xs text-subtle-foreground">{t(scopedData && isInternationalRegime(scopedData.regime) ? 'typed.hintIntl' : 'typed.hint', { bookCurrency })}</p>
          {drafts.map((row, index) => (
            <RowEditor key={row.id} index={index} row={row} bookCurrency={bookCurrency} bad={badRows.includes(index)} onChange={(next) => setDrafts(drafts.map((d, i) => (i === index ? next : d)))} onRemove={() => setDrafts(drafts.filter((_, i) => i !== index))} />
          ))}
          <Button type="button" variant="outline" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11" onClick={() => setDrafts([...drafts, emptyFxRow(bookCurrency)])}>
            {t('typed.add')}
          </Button>
        </div>
        <div className="mt-3">
          <Button type="button" className="min-h-11 md:min-h-8 pointer-coarse:min-h-11" disabled={!canAsk || read.isFetching} onClick={() => ask()} data-testid="fx-work-out">
            {t('workOut')}
          </Button>
          {!inputsValid && <span className="ml-3 text-xs text-destructive" role="alert">{t('invalidInput')}</span>}
        </div>
        {read.isError && !orgMismatch && <ErrorText>{errorMessage(read.error)}</ErrorText>}
        {scopedData && (
          <div className="mt-4">
            <FxRevaluationTable
              data={scopedData}
              bookCurrency={bookCurrency}
              excluded={excluded}
              onToggle={(id) => {
                const next = new Set(excluded);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                setExcluded(next);
                setVoucherOpen(null);
                // Only the list of invoices left out changes: the rest of the last ask stays, so a half-typed row or rate is neither sent nor lost.
                setAsked({ ...asked, excludedDocumentIds: [...next] });
              }}
            />
            <div className="mt-4 space-y-2 border-t pt-4" data-testid="fx-voucher-section">
              {posted ? (
                <Alert role="status" data-testid="fx-posted">
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {posted.voucher?.code
                        ? t('voucher.postedWithCode', { code: posted.voucher.code, date: f.date(scopedData.asOf) })
                        : t('voucher.posted', { date: f.date(scopedData.asOf) })}
                    </span>
                    <Link
                      to="/$slug/journal"
                      params={{ slug }}
                      search={{ from: posted.entryDate, to: posted.entryDate }}
                      hash={`entry-${posted.id}`}
                      className={`${buttonVariants({ variant: 'outline', size: 'sm' })} min-h-11 md:min-h-8 pointer-coarse:min-h-11`}
                      data-testid="fx-posted-link"
                    >
                      {t('voucher.openEntry')}
                    </Link>
                  </AlertDescription>
                </Alert>
              ) : canPropose && voucherResult ? (
                <div className="flex flex-wrap items-center gap-3" data-testid="fx-voucher-action">
                  <Button
                    type="button"
                    className="min-h-11 md:min-h-8 pointer-coarse:min-h-11"
                    disabled={!voucherResult.ok}
                    aria-describedby={voucherResult.ok ? undefined : 'fx-voucher-block'}
                    onClick={() => {
                      if (!voucherResult.ok || !orgMatchesSlug) return;
                      setVoucherOpen((prev) => ({ seq: (prev?.seq ?? 0) + 1, copy: fxVoucherToJournalCopy(voucherResult.voucher, t('voucher.note')) }));
                    }}
                    data-testid="fx-propose-button"
                  >
                    {t('voucher.button')}
                  </Button>
                  {!voucherResult.ok && (
                    <p id="fx-voucher-block" className="text-xs text-subtle-foreground" data-testid="fx-voucher-block" data-block={voucherResult.block}>
                      {blockMessage(voucherResult.block)}
                    </p>
                  )}
                </div>
              ) : null}
              <p className="text-xs text-subtle-foreground" data-testid="fx-inbox-disclosure">
                {t('voucher.inboxNote')}
              </p>
              <p className="text-xs text-subtle-foreground" data-testid="fx-reversal-disclosure">
                {t('voucher.reversalNote')}
              </p>
            </div>
          </div>
        )}
      </Card>
      {voucherOpen && scopedData && !orgMismatch && (
        <JournalVoucherFormPanel
          key={`fx-${slug}-${scopedData.asOf}-${scopedData.legalEntityId}-${voucherOpen.seq}`}
          slug={slug}
          copyFrom={voucherOpen.copy}
          onClose={() => setVoucherOpen(null)}
        />
      )}
    </section>
  );
}
