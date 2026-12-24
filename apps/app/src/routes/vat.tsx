import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { vatDueDate, vatLateFacts, vatLateKey, vatLateTemplate, type VAT_RATES, type VAT_WARNINGS, type VoucherCursor } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { CollapsibleAlertBar } from '@ludy/ui/components/collapsible-alert-bar';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Stepper, type StepperStep } from '@ludy/ui/components/stepper';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { AmountInput } from '../components/amount-input.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { SalesNumberGaps } from '../components/sales-number-gaps.tsx';
import { CardSkeleton, DataTable, Empty, ErrorText, LoadError, PageCanvas, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiFetch, client, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { periodParts } from '../lib/clients.ts';
import { fromUnits, isZeroAmount, toUnits } from '../lib/decimal.ts';
import { exportQuery } from '../lib/legal-entity-choice.ts';
import { nextVoucherCursor } from '../lib/vouchers.ts';
import { useUrlTab } from '../lib/finance-nav-prefs.ts';
import {
  DEDUCT_CHOICES,
  canMarkFiled,
  canMarkPayment,
  carriedOutOf,
  deductAmount,
  deductParams,
  defaultPeriod,
  periodChoiceOf,
  roundDong,
  periodKey,
  periodSearch,
  switchKind,
  wholeDong,
  INDICATOR_GLOSS,
  vatResultOf,
  yearOptions,
  otherRateVatInvoices,
  otherRateVatOf,
  type DeductChoice,
  type PeriodChoice,
  type PeriodKind,
  type PeriodSearch,
} from '../lib/vat.ts';

type Rate = (typeof VAT_RATES)[number];
type Warning = (typeof VAT_WARNINGS)[number];

interface Invoice {
  id: string;
  issueDate: string;
  // The day of the sale when the invoice is later than it (#3535).
  saleDate?: string | null;
  series: string;
  number: string;
  partyName: string;
  partyTaxCode: string | null;
  rates: Array<{ rate: Rate; taxable: string; vat: string }>;
  warnings: Warning[];
  // A replacement or an adjustment invoice (#916): the invoice it corrects, and which date its period follows.
  correction?: { kind: 'replacement' | 'adjustment'; series: string; number: string; basis: 'issue_date' | 'posting_date' } | null;
  postingDate?: string;
  // Why VAT sits in the 'other' bucket (#8166).
  otherRate?: 'khac' | 'unreadable' | undefined;
}

// Output VAT in the 'other' rate bucket is in no form indicator, so the return would under-declare it and the XML export is refused (#8166).
// The banner is keyed on that VAT, lists each invoice and says how to fix it; a KHAC rate is not fixable in Ludy, so it points to HTKK.
export function OtherRateVat({ invoices, slug }: { invoices: Invoice[]; slug: string }) {
  const t = useTranslations('vat');
  const f = useFormat();
  if (invoices.length === 0) return null;
  const total = fromUnits(invoices.reduce((sum, d) => sum + toUnits(otherRateVatOf(d)), 0n));
  const hasKhac = invoices.some((d) => d.otherRate === 'khac');
  const hasUnreadable = invoices.some((d) => d.otherRate !== 'khac');
  return (
    <section role="alert" data-testid="vat-other-rate" className="accounting-panel-reveal rounded-md border border-warning p-3 text-sm">
      <p className="font-medium text-warning">{t('otherVat.title', { amount: f.money(total, 'VND'), count: f.number(invoices.length) })}</p>
      {hasUnreadable && <p className="mt-1 text-muted-foreground">{t('otherVat.fixUnreadableInfo')}</p>}
      {hasKhac && <p className="mt-1 text-muted-foreground">{t('otherVat.fixKhacInfo')}</p>}
      <ul className="mt-2 space-y-1">
        {invoices.map((d) => (
          <li key={d.id} className="text-foreground">
            <span className="font-mono text-xs">{d.series ? `${d.series}-` : ''}{d.number}</span> · {f.date(d.issueDate)} · {d.partyName} · {f.money(otherRateVatOf(d), 'VND')}
            {d.otherRate === 'khac' && <span className="ml-1 text-xs text-subtle-foreground">{t('otherVat.khacTag')}</span>}
          </li>
        ))}
      </ul>
      <Link
        to="/$slug/sales-invoices"
        params={{ slug }}
        className="mt-1 inline-flex min-h-11 items-center rounded-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {t('otherVat.openSales')}
      </Link>
    </section>
  );
}

// A money cell: right-aligned with tabular figures, under a header DataTable aligns the same way (DESIGN.md §4.3, #2001).
const NUM = 'text-right tabular-nums whitespace-nowrap';
const VAT_TABS = ['return', 'invoices', 'rules'] as const;
export const VAT_INVOICE_PAGE_SIZE = 50;

export function InvoiceTable({ invoices, partyLabel, pageSize = VAT_INVOICE_PAGE_SIZE }: { invoices: Invoice[]; partyLabel: string; pageSize?: number }) {
  const t = useTranslations('vat');
  const tPage = useTranslations('sign.fields');
  const f = useFormat();
  const [page, setPage] = useState(1);
  const effectivePageSize = Math.max(1, pageSize);
  const totalPages = Math.max(1, Math.ceil(invoices.length / effectivePageSize));
  const currentPage = Math.min(page, totalPages);
  const visibleInvoices = totalPages > 1 ? invoices.slice((currentPage - 1) * effectivePageSize, currentPage * effectivePageSize) : invoices;
  return (
    <div>
      <div className="accounting-table-region accounting-stacked-cv">
        <DataTable numeric={[4, 5]} stacked head={[t('columns.issueDate'), t('columns.number'), partyLabel, t('columns.rate'), t('columns.taxable'), t('columns.vat'), t('columns.notes')]}>
          {visibleInvoices.flatMap((invoice) =>
            invoice.rates.map((rate, i) => (
              <TableRow key={`${invoice.id}-${rate.rate}`}>
                <TableCell data-label={i === 0 ? t('columns.issueDate') : undefined} className="text-muted-foreground tabular-nums">
                  {i === 0 ? f.date(invoice.issueDate) : ''}
                  {i === 0 && invoice.saleDate && <span className="block text-xs text-subtle-foreground">{t('saleOn', { date: f.date(invoice.saleDate) })}</span>}
                </TableCell>
                <TableCell data-label={t('columns.number')} className="font-mono text-xs text-foreground">
                  {/* The second and later rates of an invoice repeat its number and buyer on a phone only, so each card says which invoice it belongs to; the table keeps them blank (#6192). */}
                  {i === 0 ? `${invoice.series ? `${invoice.series}-` : ''}${invoice.number}` : <span className="sm:hidden">{`${invoice.series ? `${invoice.series}-` : ''}${invoice.number}`}</span>}
                </TableCell>
                <TableCell className="text-foreground">
                  {i === 0 ? (
                    <>
                      {invoice.partyName}
                      {invoice.partyTaxCode && <span className="block font-mono text-xs text-subtle-foreground">{invoice.partyTaxCode}</span>}
                    </>
                  ) : (
                    <span className="sm:hidden">{invoice.partyName}</span>
                  )}
                </TableCell>
                <TableCell data-label={t('columns.rate')} className="text-muted-foreground">{t(`rates.${rate.rate}`)}</TableCell>
                <TableCell data-label={t('columns.taxable')} className={`${NUM} text-foreground`}>{f.money(rate.taxable, 'VND')}</TableCell>
                <TableCell data-label={t('columns.vat')} className={`${NUM} text-foreground`}>{f.money(rate.vat, 'VND')}</TableCell>
                <TableCell>
                  {i === 0 && (
                    <div className="flex flex-wrap gap-1">
                      {invoice.warnings.map((w) => (
                        <Badge key={w} variant="warning" className="accounting-status-badge">
                          {t(`warnings.${w}`)}
                        </Badge>
                      ))}
                    </div>
                  )}
                  {/* What a correction invoice corrects and why it counts in this period (#916): a plain note the accountant can read and question, not a warning. */}
                  {i === 0 && invoice.correction && (
                    <p className="mt-1 text-xs text-subtle-foreground" data-testid="vat-correction-note">
                      {t(`correction.${invoice.correction.kind}`, { original: `${invoice.correction.series ? `${invoice.correction.series}-` : ''}${invoice.correction.number}` })}
                      {invoice.correction.kind === 'adjustment' ? ` · ${invoice.correction.basis === 'posting_date' && invoice.postingDate ? t('correction.byPostingDate', { date: f.date(invoice.postingDate) }) : t('correction.byIssueDate')}` : ''}
                    </p>
                  )}
                </TableCell>
              </TableRow>
            )),
          )}
        </DataTable>
      </div>
      {totalPages > 1 && (
        <nav
          aria-label={`${partyLabel} · ${tPage('pageNav', { current: f.number(currentPage), total: f.number(totalPages) })}`}
          data-testid="vat-invoice-pagination"
          className="mt-3 flex items-center justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 min-w-11 px-3"
            disabled={currentPage <= 1}
            onClick={() => setPage((p) => Math.max(1, Math.min(p, totalPages) - 1))}>
            {tPage('prevPage')}
          </Button>
          <span className="text-xs text-muted-foreground tabular-nums" role="status" aria-live="polite">
            {tPage('pageNav', { current: f.number(currentPage), total: f.number(totalPages) })}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 min-w-11 px-3"
            disabled={currentPage >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, Math.min(p, totalPages) + 1))}>
            {tPage('nextPage')}
          </Button>
        </nav>
      )}
    </div>
  );
}

type VatReport = Awaited<ReturnType<typeof client.vat.period>>;
type VatLedgerTie = Awaited<ReturnType<typeof client.vat.ledgerTie>>;
type VatOffsetCheck = Awaited<ReturnType<typeof client.vat.offsetCheck>>;
type PaymentCheck = VatReport['paymentChecks']['items'][number];

// The coworker's sentence on the late sales of the working (#3540): each late invoice and the period of its sale. The template is built from the lists below with no model, so it shows
// with AI off, spent or refused (the server drops a sentence that names an invoice or period not in the lists). A coworker sentence that came back used goes above it and never states a
// status: the template always stays, because whether an invoice needs a supplementary declaration is the one fact a person acts on, and only code states it.
// It reads and names only: nothing is declared or posted, and a person decides the supplementary declaration. `version` is when the lists were read, so the sentence is asked again
// whenever they are (the server keeps one by its facts, so asking again over unchanged lists costs no model call).
export function LateSummary({ data, legalEntityId, ready, version }: { data: Pick<VatReport, 'period' | 'supplementary' | 'lateSales'>; legalEntityId: string | undefined; ready: boolean; version: number }) {
  const t = useTranslations('vat');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const facts = vatLateFacts(data);
  const base = orpc.vat.explain.queryOptions({ input: { period: data.period.period, legalEntityId, lang } });
  const explain = useQuery({ ...base, queryKey: [...base.queryKey, version], enabled: ready && facts.length > 0, staleTime: Infinity, retry: false });
  const template = vatLateTemplate(facts, lang);
  if (template === null) return null;
  // The coworker sentence only when it was written from the lists on screen (the server read them again for it).
  const text = explain.data?.ai === 'used' && explain.data.text && explain.data.key === vatLateKey(facts) ? explain.data.text : template;
  return (
    <section aria-labelledby="vat-late-summary-title" data-testid="vat-late-summary" className="accounting-panel-reveal rounded-lg border border-border p-4">
      <h2 id="vat-late-summary-title" className="text-xs font-medium text-muted-foreground">
        {t('lateSummary.title')}
      </h2>
      {text !== template ? (
        <p className="mt-1 text-sm text-foreground" data-testid="vat-late-summary-sentence">
          {text}
        </p>
      ) : null}
      <p className="mt-1 text-sm text-foreground" data-testid="vat-late-summary-status">
        {template}
      </p>
      <p className="mt-2 text-xs text-subtle-foreground">{t('lateSummary.note')}</p>
    </section>
  );
}

// The coworker's plain-words note beside the worksheet (#5422): where the lines come from, the carry-forward, the supplementary block and why an invoice is flagged. The server writes it from closed facts it derives
// by code from the working (no amount, count, date or name goes to the model) and the note states no figure; the screen asks again whenever the person's own choices (the [25] choice, an edited [22]) or the working
// (`version`, when it was read) change, and the server keeps one by its facts, so asking again over unchanged facts costs no model call. With AI off, spent, busy, refused or nothing to say the answer has no text and
// nothing renders: the worksheet, the strip and the files are the same. It reads and explains only: nothing is declared or posted, and a person reads the figures and files the return.
export function WorkingNote({
  period,
  legalEntityId,
  ready,
  version,
  deduct,
  carryEdited,
}: {
  period: string;
  legalEntityId: string | undefined;
  ready: boolean;
  version: number;
  deduct: DeductChoice;
  carryEdited: boolean;
}) {
  const t = useTranslations('vat.workingNote');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const base = orpc.vat.workingExplain.queryOptions({ input: { period, legalEntityId, deduct, carryEdited, lang } });
  const note = useQuery({ ...base, queryKey: [...base.queryKey, version], enabled: ready, staleTime: Infinity, retry: false, refetchOnWindowFocus: false });
  if (note.data?.ai !== 'used' || !note.data.text) return null;
  return (
    <section className="accounting-panel-reveal rounded-md bg-muted/50 p-3" role="note" aria-labelledby="vat-working-note-title" aria-busy={note.isFetching ? 'true' : undefined} data-testid="vat-working-note">
      <h2 id="vat-working-note-title" className="text-xs font-medium text-muted-foreground">
        {t('title')}
      </h2>
      <p className="mt-1 text-sm text-foreground" data-testid="vat-working-note-text">
        {note.data.text}
      </p>
      <p className="mt-2 text-xs text-subtle-foreground">{t('hint')}</p>
    </section>
  );
}

// The sales of this period that must go in a supplementary return (#3535): issued after the period was locked or its return filed, for a sale made in it. Not in the figures above.
export function SupplementaryItems({ data }: { data: Pick<VatReport, 'supplementary'> }) {
  const t = useTranslations('vat');
  const f = useFormat();
  if (data.supplementary.documents.length === 0) return null;
  return (
    <section aria-labelledby="vat-supplementary-title" data-testid="vat-supplementary">
      <div className="mb-1 flex items-center gap-1.5">
        <h2 id="vat-supplementary-title" className="text-base font-semibold text-foreground">
          {t('supplementary.title', { count: f.number(data.supplementary.documents.length) })}
        </h2>
        <InfoPopover label={t('supplementary.title', { count: f.number(data.supplementary.documents.length) })} side="bottom" align="start">
          {t('supplementary.hintInfo', { vat: f.money(data.supplementary.totals.vat, 'VND') })}
        </InfoPopover>
      </div>
      <p className="mb-2 text-sm text-muted-foreground">{t('supplementary.hint', { vat: f.money(data.supplementary.totals.vat, 'VND') })}</p>
      <InvoiceTable invoices={data.supplementary.documents} partyLabel={t('columns.buyer')} />
    </section>
  );
}

// The sales invoiced in this period for a sale of an earlier one (#3535): counted in the period of the sale, listed here so none goes unseen.
export function LateSales({ data }: { data: Pick<VatReport, 'lateSales'> }) {
  const t = useTranslations('vat');
  const f = useFormat();
  if (data.lateSales.length === 0) return null;
  return (
    <section aria-labelledby="vat-late-sales-title" data-testid="vat-late-sales">
      <h2 id="vat-late-sales-title" className="mb-1 text-base font-semibold text-foreground">
        {t('lateSales.title', { count: f.number(data.lateSales.length) })}
      </h2>
      <p className="mb-2 text-sm text-muted-foreground">{t('lateSales.hint')}</p>
      <div className="accounting-table-region accounting-stacked-cv">
        <DataTable numeric={[4]} stacked head={[t('columns.number'), t('columns.buyer'), t('lateSales.saleDate'), t('lateSales.originalPeriod'), t('columns.vat'), t('columns.notes')]}>
          {data.lateSales.map((sale) => (
            <TableRow key={sale.documentId}>
              <TableCell data-label={t('columns.number')} className="font-mono text-xs text-foreground">{`${sale.series ? `${sale.series}-` : ''}${sale.number}`}</TableCell>
              <TableCell data-label={t('columns.buyer')} className="text-foreground">{sale.partyName}</TableCell>
              <TableCell data-label={t('lateSales.saleDate')} className="text-muted-foreground tabular-nums">{f.date(sale.saleDate)}</TableCell>
              <TableCell data-label={t('lateSales.originalPeriod')} className="text-foreground">{sale.originalPeriod}</TableCell>
              <TableCell data-label={t('columns.vat')} className={`${NUM} text-foreground`}>{f.money(sale.vatAmount, 'VND')}</TableCell>
              <TableCell>
                <Badge variant="warning" className="accounting-status-badge">{sale.supplementary ? t('lateSales.supplementary') : t('lateSales.counted')}</Badge>
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      </div>
    </section>
  );
}

// What voucher is selected for a flagged payment-check row (#6645): the user's explicit choice when they changed the
// picker, otherwise the pre-filled suggested voucher for an unmarked row (or the already-linked voucher when marked).
export function selectedVoucherForCheck(item: Pick<PaymentCheck, 'documentId' | 'mark' | 'suggestedVoucher'>, voucherFor: Record<string, string>): string {
  if (item.documentId in voucherFor) return voucherFor[item.documentId] ?? '';
  if (!item.mark) return item.suggestedVoucher?.id ?? '';
  return item.mark.voucherId ?? '';
}

// Supplier-filtered, paginated bank_debit voucher picker for one flagged invoice (#6645): starts on the invoice's
// supplier and can load older pages beyond 100 vouchers or switch to all bank vouchers of the entity.
function PaymentVoucherPicker({
  partyId,
  legalEntityId,
  suggestedVoucher,
  value,
  disabled,
  onChange,
}: {
  partyId: string | undefined;
  legalEntityId: string | undefined;
  suggestedVoucher: PaymentCheck['suggestedVoucher'];
  value: string;
  disabled: boolean;
  onChange: (voucherId: string) => void;
}) {
  const t = useTranslations('vat.payment');
  const f = useFormat();
  const [showAll, setShowAll] = useState(!partyId);
  const filters = {
    type: 'bank_debit' as const,
    ...(partyId && !showAll ? { partyId } : {}),
    legalEntityId,
  };
  const vouchers = useInfiniteQuery({
    ...orpc.vouchers.list.infiniteOptions({
      input: (before: VoucherCursor | undefined) => ({ ...filters, ...(before ? { before } : {}) }),
      initialPageParam: undefined as VoucherCursor | undefined,
      getNextPageParam: nextVoucherCursor,
    }),
  });
  const loaded = (vouchers.data?.pages.flatMap((p) => p.items) ?? []).filter((v) => !v.reversal);
  const options: Array<{ id: string; code: string; date: string; amount: string }> =
    suggestedVoucher && !loaded.some((v) => v.id === suggestedVoucher.id)
      ? [suggestedVoucher, ...loaded]
      : loaded;

  return (
    <div className="space-y-1">
      <NativeSelect
        aria-label={t('voucher')}
        className="min-h-11 w-56 sm:min-h-9"
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value)}>
        <NativeSelectOption value="">{t('noVoucher')}</NativeSelectOption>
        {options.map((v) => (
          <NativeSelectOption key={v.id} value={v.id}>
            {`${v.code} · ${f.date(v.date)} · ${f.money(v.amount, 'VND')}`}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {(vouchers.hasNextPage || partyId) && (
        <div className="flex flex-wrap gap-1">
          {vouchers.hasNextPage && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 sm:min-h-8"
              disabled={disabled || vouchers.isFetchingNextPage}
              onClick={() => vouchers.fetchNextPage()}>
              {vouchers.isFetchingNextPage ? t('loadingMoreVouchers') : t('loadMoreVouchers')}
            </Button>
          )}
          {partyId && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 sm:min-h-8"
              disabled={disabled}
              onClick={() => setShowAll((prev) => !prev)}>
              {showAll ? t('filterSupplierVouchers') : t('showAllVouchers')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// Input invoices that need proof of non-cash payment before their VAT is deducted (#917, #6645), with pre-filled
// matched bank vouchers, one-click bulk marking through the R1 command, and a supplier-filtered paginated picker.
export function PaymentChecks({ data, canMark, legalEntityId }: { data: VatReport; canMark: boolean; legalEntityId: string | undefined }) {
  const t = useTranslations('vat.payment');
  const f = useFormat();
  const checks = data.paymentChecks;
  const byId = new Map(data.input.documents.map((d) => [d.id, d]));
  const [voucherFor, setVoucherFor] = useState<Record<string, string>>({});
  const mark = useMutation({
    mutationFn: (v: { documentId: string; outcome: 'paid_by_bank' | 'not_deductible' | 'cleared'; voucherId?: string | null }) => client.vat.markPayment(v),
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.vat.period.key() }),
  });
  const markAll = useMutation({
    mutationFn: async (rows: Array<{ documentId: string; voucherId: string }>) => {
      for (const row of rows) {
        await client.vat.markPayment({ documentId: row.documentId, outcome: 'paid_by_bank', voucherId: row.voucherId });
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: orpc.vat.period.key() }),
  });
  const runMark = (v: { documentId: string; outcome: 'paid_by_bank' | 'not_deductible' | 'cleared'; voucherId?: string | null }) => {
    markAll.reset();
    mark.mutate(v);
  };
  const status = (item: PaymentCheck) => (item.mark ? t(`outcome.${item.mark.outcome}`) : t('unchecked'));
  // Nothing to check: no card (#3600).
  if (checks.items.length === 0) return null;
  const readyToMark = checks.items.filter((item) => !item.mark && selectedVoucherForCheck(item, voucherFor) !== '');
  const mutationError = mark.error ?? markAll.error;
  return (
    <section>
      <div className="mb-1 flex items-center gap-1.5">
        <h2 className="text-base font-semibold text-foreground">{t('title', { count: checks.items.length })}</h2>
        <InfoPopover label={t('title', { count: checks.items.length })} side="bottom" align="start">
          {t('hintInfo')}
        </InfoPopover>
      </div>
      <p className="mb-2 text-xs text-subtle-foreground">{t('hint')}</p>
      {canMark && readyToMark.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {/* One tap marks every ready row as paid by bank, one by one: it asks first, with the count and the period (#8169). */}
          <ConfirmDialog
            disabled={mark.isPending || markAll.isPending}
            title={t('markAllConfirm.title', { count: String(readyToMark.length) })}
            description={t('markAllConfirm.description', { count: String(readyToMark.length), period: data.period.period })}
            confirm={t('markAllConfirm.yes')}
            cancel={t('markAllConfirm.keep')}
            render={<Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-9" data-testid="vat-mark-all-with-voucher" loading={markAll.isPending} />}
            onConfirm={() => {
              mark.reset();
              markAll.mutate(
                readyToMark.map((item) => ({
                  documentId: item.documentId,
                  voucherId: selectedVoucherForCheck(item, voucherFor),
                })),
              );
            }}
          >
            {t('markAllWithVoucher', { count: String(readyToMark.length) })}
          </ConfirmDialog>
        </div>
      )}
      {
        <>
          <div className="accounting-table-region accounting-stacked-cv">
            <DataTable
              numeric={[2, 3]}
              stacked
              head={[t('columns.invoice'), t('columns.seller'), t('columns.total'), t('columns.vat'), t('columns.method'), t('columns.status'), ...(canMark ? [t('columns.actions')] : [])]}
            >
              {checks.items.map((item) => {
                const doc = byId.get(item.documentId);
                const selectedVoucherId = selectedVoucherForCheck(item, voucherFor);
                const busy = markAll.isPending || (mark.isPending && mark.variables?.documentId === item.documentId);
                return (
                  <TableRow key={item.documentId}>
                    <TableCell className="text-foreground">
                      <span className="font-mono text-xs">{doc ? `${doc.series ? `${doc.series}-` : ''}${doc.number}` : ''}</span>
                      {doc && <span className="block text-xs text-subtle-foreground">{f.date(doc.issueDate)}</span>}
                    </TableCell>
                    <TableCell data-label={t('columns.seller')} className="text-foreground">{doc?.partyName ?? ''}</TableCell>
                    <TableCell data-label={t('columns.total')} className={NUM}>{f.money(item.total, 'VND')}</TableCell>
                    <TableCell data-label={t('columns.vat')} className={NUM}>{f.money(item.vatAmount, 'VND')}</TableCell>
                    <TableCell data-label={t('columns.method')} className="text-muted-foreground">{item.paymentMethod ?? t('methodMissing')}</TableCell>
                    <TableCell>
                      <Badge variant={item.mark?.outcome === 'paid_by_bank' ? 'success' : 'warning'} className="accounting-status-badge">{status(item)}</Badge>
                      {item.reason === 'same_day_total' && <span className="block text-xs text-subtle-foreground">{t('reason.same_day_total')}</span>}
                      {item.mark?.voucherId && <span className="block text-xs text-subtle-foreground">{t('withVoucher')}</span>}
                      {!item.mark && item.suggestedVoucher && (
                        <span className="block text-xs text-subtle-foreground" data-testid="vat-suggested-voucher">
                          {t('suggestedVoucher', { code: item.suggestedVoucher.code, date: f.date(item.suggestedVoucher.date) })}
                        </span>
                      )}
                    </TableCell>
                    {canMark && (
                      <TableCell className="space-y-2">
                        <PaymentVoucherPicker
                          partyId={item.partyId}
                          legalEntityId={legalEntityId}
                          suggestedVoucher={item.suggestedVoucher}
                          value={selectedVoucherId}
                          disabled={busy}
                          onChange={(voucherId) => setVoucherFor({ ...voucherFor, [item.documentId]: voucherId })}
                        />
                        <div className="flex flex-wrap gap-1">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 sm:min-h-8"
                            disabled={busy}
                            onClick={() => runMark({ documentId: item.documentId, outcome: 'paid_by_bank', voucherId: selectedVoucherId || null })}>
                            {t('markBank')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 sm:min-h-8"
                            disabled={busy}
                            onClick={() => runMark({ documentId: item.documentId, outcome: 'not_deductible' })}>
                            {t('markNotDeductible')}
                          </Button>
                          {item.mark && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="min-h-11 sm:min-h-8"
                              disabled={busy}
                              onClick={() => runMark({ documentId: item.documentId, outcome: 'cleared' })}>
                              {t('clear')}
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
            </DataTable>
          </div>
          <p className="mt-2 text-sm text-muted-foreground" role="status" aria-live="polite">
            {t('summary', { atRisk: f.money(checks.vatAtRisk, 'VND'), notDeductible: f.money(checks.notDeductibleVat, 'VND'), unchecked: checks.unchecked })}
          </p>
        </>
      }
      {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}
    </section>
  );
}

// A return's period inside a sentence: "tháng 9/2026", "quý 3/2026".
function useReturnPeriod() {
  const t = useTranslations('vat.carry');
  return (period: string) => {
    const parts = periodParts(period);
    if (!parts) return period;
    return parts.kind === 'month' ? t('returnMonth', { month: String(parts.index), year: String(parts.year) }) : t('returnQuarter', { quarter: String(parts.index), year: String(parts.year) });
  };
}

// [22] of the return (#1400): the [43] of the return filed for the period before, prefilled and editable, with where it
// comes from. A missing previous return leaves it at 0, with a warning.
function CarryForward({ data, text, onChange }: { data: VatReport; text: string; onChange: (text: string | null) => void }) {
  const t = useTranslations('vat.carry');
  const f = useFormat();
  const periodLabel = useReturnPeriod();
  const { amount, previous, lookedFor } = data.carryForward;
  const value = wholeDong(text);
  return (
    <section aria-labelledby="vat-carry-title">
      <h2 id="vat-carry-title" className="mb-1 text-base font-semibold text-foreground">
        {t('title')}
      </h2>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('label')}</span>
          <AmountInput aria-label={t('label')} className="mt-1 w-56 tabular-nums max-md:min-h-11" value={text} onChange={(v) => onChange(v)} aria-invalid={value === null} />
        </label>
        {value !== null && value !== amount && (
          <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => onChange(null)}>
            {t('reset')}
          </Button>
        )}
      </div>
      {value === null && <ErrorText>{t('invalid')}</ErrorText>}
      {previous ? (
        <p className="mt-2 text-sm text-muted-foreground">
          {t('fromPrevious', { period: periodLabel(previous.period), amount: f.money(previous.carriedOut, 'VND'), date: f.date(previous.markedAt.slice(0, 10)) })}
        </p>
      ) : (
        <p className="mt-2 text-sm text-warning">{t('missing', { periods: lookedFor.map(periodLabel).join(t('or')) })}</p>
      )}
      {previous?.source === 'computed' && <p className="mt-1 text-sm text-warning">{t('fromComputed', { period: periodLabel(previous.period) })}</p>}
      {value !== null && value !== amount && <p className="mt-1 text-xs text-subtle-foreground">{t('edited', { amount: f.money(amount, 'VND') })}</p>}
      <p className="mt-1 text-xs text-subtle-foreground">{t('note')}</p>
    </section>
  );
}

// The period's return as filed (#1400): owners, admins and the entity's chief accountant (#1508) mark it filed with [22],
// [25] and [43] as on the return, which
// the next period's [22] starts from, and the tax calendar marks it done; or take both marks back.
export function FiledReturn({
  data,
  carried,
  deduct25,
  canFile,
  legalEntityId,
}: {
  data: VatReport;
  carried: string | null;
  deduct25: string;
  canFile: boolean;
  legalEntityId: string | undefined;
}) {
  const t = useTranslations('vat.filed');
  const f = useFormat();
  const period = data.period.period;
  const filed = data.filed;
  const v35 = data.indicators.find((i) => i.code === '35')?.amount ?? '0';
  const [form, setForm] = useState<{ c22: string; c25: string; c43: string; c43Typed: boolean } | null>(null);
  const done = async () => {
    setForm(null);
    await Promise.all([queryClient.invalidateQueries({ queryKey: orpc.vat.period.key() }), queryClient.invalidateQueries({ queryKey: orpc.org.overview.key() })]);
  };
  // The period and the entity (#1280) travel with each mutation, so switching either while one is in flight never marks
  // another return.
  const save = useMutation({
    mutationFn: (v: { period: string; legalEntityId: string | undefined; figures: { carriedIn: string; deductible: string; carriedOut: string } }) =>
      client.vat.markReturn({ period: v.period, done: true, figures: v.figures, legalEntityId: v.legalEntityId }),
    onSuccess: done,
  });
  const withdraw = useMutation({
    mutationFn: (v: { period: string; legalEntityId: string | undefined }) => client.vat.markReturn({ period: v.period, done: false, legalEntityId: v.legalEntityId }),
    onSuccess: done,
  });
  const open = () => {
    const c22 = filed?.carriedIn ?? carried ?? data.carryForward.amount;
    const c25 = filed?.deductible ?? deduct25;
    setForm({ c22, c25, c43: filed?.carriedOut ?? carriedOutOf(v35, c25, c22), c43Typed: filed !== null });
  };
  // [43] follows [22] and [25] until the accountant types it.
  const change = (field: 'c22' | 'c25' | 'c43', text: string) => {
    if (!form) return;
    const next = { ...form, [field]: text, c43Typed: form.c43Typed || field === 'c43' };
    const c22 = wholeDong(next.c22);
    const c25 = wholeDong(next.c25);
    if (!next.c43Typed && c22 !== null && c25 !== null) next.c43 = carriedOutOf(v35, c25, c22);
    setForm(next);
  };
  const figures = form ? { carriedIn: wholeDong(form.c22), deductible: wholeDong(form.c25), carriedOut: wholeDong(form.c43) } : null;
  const valid = figures !== null && figures.carriedIn !== null && figures.deductible !== null && figures.carriedOut !== null;
  const error = save.error ?? withdraw.error;
  return (
    <section aria-labelledby="vat-filed-title">
      <h2 id="vat-filed-title" className="mb-1 text-base font-semibold text-foreground">
        {t('title')}
      </h2>
      {filed ? (
        <>
          <p className="text-sm text-foreground">
            {t('done', { date: f.date(filed.markedAt.slice(0, 10)), c22: f.money(filed.carriedIn, 'VND'), c25: f.money(filed.deductible, 'VND'), c43: f.money(filed.carriedOut, 'VND') })}
          </p>
          {filed.source === 'computed' && <p className="mt-1 text-sm text-warning">{t('computedNote')}</p>}
        </>
      ) : (
        <p className="text-sm text-muted-foreground">{t('none')}</p>
      )}
      {!canFile && <p className="mt-1 text-xs text-subtle-foreground">{t('onlyAdmins')}</p>}
      {canFile && !form && (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button size="sm" variant={filed ? 'outline' : 'default'} className="max-md:min-h-11" onClick={open}>
            {filed ? t('edit') : t('mark')}
          </Button>
          {filed && (
            <ConfirmDialog
              title={t('withdrawConfirm.title', { period })}
              description={t('withdrawConfirm.description', { period })}
              confirm={t('withdrawConfirm.yes')}
              cancel={t('withdrawConfirm.keep')}
              destructive
              render={<Button loading={withdraw.isPending} size="sm" variant="ghost" className="max-md:min-h-11" />}
              onConfirm={() => withdraw.mutate({ period, legalEntityId })}
            >
              {t('withdraw')}
            </ConfirmDialog>
          )}
        </div>
      )}
      {canFile && form && (
        <form
          className="accounting-panel-reveal mt-2 space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) save.mutate({ period, legalEntityId, figures: { carriedIn: figures.carriedIn as string, deductible: figures.deductible as string, carriedOut: figures.carriedOut as string } });
          }}>
          <p className="text-xs text-subtle-foreground">{t('formHint')}</p>
          <div className="flex flex-wrap gap-3">
            {(['c22', 'c25', 'c43'] as const).map((field) => (
              <label key={field} className="text-xs">
                <span className="text-subtle-foreground">{t(field)}</span>
                <AmountInput aria-label={t(field)} className="mt-1 w-56 tabular-nums max-md:min-h-11" value={form[field]} onChange={(v) => change(field, v)} aria-invalid={wholeDong(form[field]) === null} />
              </label>
            ))}
          </div>
          {!valid && <ErrorText>{t('invalid')}</ErrorText>}
          <div className="flex flex-wrap gap-2">
            <Button loading={save.isPending} size="sm" type="submit" className="max-md:min-h-11" disabled={!valid || save.isPending}>
              {t('save')}
            </Button>
            <Button size="sm" type="button" variant="ghost" className="max-md:min-h-11" onClick={() => setForm(null)}>
              {t('cancel')}
            </Button>
          </div>
        </form>
      )}
      {error && <ErrorText>{errorMessage(error)}</ErrorText>}
    </section>
  );
}

// The working against the ledger (#6766): per side, the VAT the working holds, the turnover the ledger holds for the period on 133 (input) or 3331 (output), and the difference, with a link to the entries of the
// period when they differ. Code decides every figure from the books; nothing here is a model's. A difference is not an error to fix here: a manual journal on the account, an invoice posted to another VAT account or
// a date that differs between an invoice and its entry all show up, and the accountant looks at the entries.
export function LedgerTie({ period, tie, slug }: { period: VatReport['period']; tie: VatLedgerTie | undefined; slug: string }) {
  const t = useTranslations('vat.ledgerTie');
  const f = useFormat();
  if (!tie) return null;
  const rows = [
    { key: 'input', account: '133', line: tie.input },
    { key: 'output', account: '3331', line: tie.output },
  ] as const;
  const off = rows.some((row) => !isZeroAmount(row.line.difference));
  return (
    <section aria-labelledby="vat-ledger-tie" data-testid="vat-ledger-tie" data-off={off ? 'true' : 'false'}>
      <div className="mb-1 flex items-center gap-1.5">
        <h2 id="vat-ledger-tie" className="text-base font-semibold text-foreground">
          {t('title')}
        </h2>
        {off && (
          <InfoPopover label={t('title')} side="bottom" align="start">
            {t('offInfo')}
          </InfoPopover>
        )}
      </div>
      <p className="mb-2 text-xs text-subtle-foreground" role="status" aria-live="polite">
        {off ? t('off') : t('ok')}
      </p>
      <div className="accounting-table-region accounting-stacked-cv">
        <DataTable numeric={[1, 2, 3]} stacked head={[t('columns.side'), t('columns.working'), t('columns.ledger'), t('columns.difference')]}>
          {rows.map(({ key, account, line }) => (
            <TableRow key={key} data-testid={`vat-ledger-tie-${key}`}>
              <TableCell className="text-foreground">{t(`rows.${key}`, { account })}</TableCell>
              <TableCell data-label={t('columns.working')} className={`${NUM} text-muted-foreground`}>
                {f.money(line.working, 'VND')}
              </TableCell>
              <TableCell data-label={t('columns.ledger')} className={`${NUM} text-muted-foreground`}>
                {f.money(line.ledger, 'VND')}
              </TableCell>
              <TableCell data-label={t('columns.difference')} className={`${NUM} font-medium ${isZeroAmount(line.difference) ? 'text-foreground' : 'text-warning'}`}>
                {isZeroAmount(line.difference) ? t('match') : f.money(line.difference, 'VND')}
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      </div>
      {off && (
        <Link
          to="/$slug/journal"
          params={{ slug }}
          search={{ from: period.from, to: period.to }}
          className="mt-1 inline-flex min-h-11 items-center rounded-sm text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t('link')}
        </Link>
      )}
    </section>
  );
}

// Ly's offer to offset the input VAT against the output VAT (#6766), shown once the period's return is marked filed. The server builds the voucher from the 133 and 3331 balances at the period's last day (no amount is
// sent) and refuses a second one for the period; a person approves it in the Inbox, so nothing posts from here. No model is called: the offer is the button.
export function VatOffsetPanel({ slug, period, legalEntityId }: { slug: string; period: string; legalEntityId: string | undefined }) {
  const t = useTranslations('vat.offset');
  const f = useFormat();
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  // What the offset leaves on 133 beside the filed return's [43] (#6838): read only, a difference is a warning and changes nothing.
  const check = useQuery({ ...orpc.vat.offsetCheck.queryOptions({ input: { period, legalEntityId } }), retry: false }).data as VatOffsetCheck | undefined;
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  if (request.data) {
    return (
      <Alert role="status" aria-live="polite" className="accounting-panel-reveal" data-testid="vat-offset-created">
        <AlertDescription>
          {t('created', { period })}{' '}
          <Link
            to="/$slug/inbox/$id"
            params={{ slug, id: request.data.proposalId }}
            className="inline-flex items-center rounded-sm text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
          >
            {t('view')}
          </Link>
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <form
      className="accounting-panel-reveal space-y-2 rounded-md border border-border bg-muted/30 p-3"
      aria-label={t('title', { period })}
      data-testid="vat-offset-propose"
      onSubmit={(event) => {
        event.preventDefault();
        request.mutate({
          command: 'finance.journal_voucher.record',
          idempotencyKey,
          input: { vatOffset: { period, ...(legalEntityId ? { legalEntityId } : {}) } },
        });
      }}
    >
      <div className="flex items-center gap-1.5">
        <p className="text-sm font-medium text-foreground">{t('title', { period })}</p>
        <InfoPopover label={t('title', { period })} side="top" align="start">
          {t('introInfo')}
        </InfoPopover>
      </div>
      <p className="text-xs text-subtle-foreground">{t('intro')}</p>
      {check?.filed && check.carriedOut !== null && (
        <div data-testid="vat-offset-check" data-differs={check.differs ? 'true' : 'false'} className="space-y-1 text-xs">
          <p className="text-muted-foreground">{t('check.line', { after: f.money(check.inputAfter, 'VND'), carried: f.money(check.carriedOut, 'VND') })}</p>
          {check.differs && (
            <p role="status" aria-live="polite" className="text-warning">
              {t('check.differs')}
            </p>
          )}
        </div>
      )}
      {request.error && <ErrorText>{errorMessage(request.error)}</ErrorText>}
      <Button loading={request.isPending} type="submit" disabled={request.isPending} className="min-h-11">
        {t('submit')}
      </Button>
    </form>
  );
}

// The answer an owner opens this screen for (#3600), above the table: the period, the input and output VAT, what Ludy works out from them, the day the return is due, whether it is
// filed, and the one action. Every figure is a decimal string from the report; the result is the form's own [35] - [25] - [22] and says it leaves [36] to [43] to the accountant.
export function ResultStrip({
  data,
  carried,
  fileDeduct25,
  action,
}: {
  data: Pick<VatReport, 'period' | 'indicators' | 'filed' | 'paymentChecks'>;
  carried: string | null;
  // The [25] the HTKK file will hold (the accountant's choice in "Cách tính").
  fileDeduct25: string;
  action: ReactNode;
}) {
  const t = useTranslations('vat.strip');
  const f = useFormat();
  const amountOf = (code: string) => data.indicators.find((i) => i.code === code)?.amount ?? '0';
  // A filed return speaks with its own [22] and [25]; otherwise [25] is the suggestion (the input VAT less what may not be deducted), whatever the XML file is set to write: the file is the
  // accountant's to complete, the strip is the owner's first answer. An [22] that is not a whole number leaves no result rather than a wrong one.
  const suggested25 = roundDong(data.paymentChecks.suggested25);
  const c22 = data.filed ? data.filed.carriedIn : carried;
  const c25 = data.filed ? data.filed.deductible : suggested25;
  const result = c22 === null ? null : vatResultOf(amountOf('35'), c25, c22);
  const due = vatDueDate(data.period.period);
  return (
    <section aria-labelledby="vat-strip-title" data-testid="vat-strip" className="rounded-lg border border-border bg-card p-4">
      <h2 id="vat-strip-title" className="sr-only">
        {t('title')}
      </h2>
      <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t(result?.kind ?? 'carried')}</p>
          <p className="mt-1 text-3xl font-semibold tabular-nums whitespace-nowrap text-foreground" data-testid="vat-strip-result" data-kind={result?.kind ?? 'unknown'}>
            {result ? f.money(result.amount, 'VND') : '-'}
          </p>
        </div>
        <div className="md:shrink-0 [&>*]:w-full md:[&>*]:w-auto">{action}</div>
      </div>
      <StatStrip columns={4} className="mt-4 gap-3">
        <StatCard
          label={t('inputVat')}
          value={
            <span className="text-base font-medium whitespace-nowrap" data-testid="vat-strip-input">
              {f.money(amountOf('24'), 'VND')}
            </span>
          }
          className="p-3"
        />
        <StatCard
          label={t('outputVat')}
          value={
            <span className="text-base font-medium whitespace-nowrap" data-testid="vat-strip-output">
              {f.money(amountOf('35'), 'VND')}
            </span>
          }
          className="p-3"
        />
        <StatCard
          label={t('deadline')}
          value={
            <span className="text-base font-medium" data-testid="vat-strip-deadline">
              {due ? f.date(due) : t('deadlineUnknown')}
            </span>
          }
          hint={`${t('period')}: ${f.date(data.period.from)} - ${f.date(data.period.to)}`}
          className="p-3"
        />
        <StatCard
          label={t('status')}
          value={
            data.filed ? (
              <Badge variant="success" className="accounting-status-badge">{t('filed', { date: f.date(data.filed.markedAt.slice(0, 10)) })}</Badge>
            ) : (
              <Badge variant="warning" className="accounting-status-badge">{t('notFiled')}</Badge>
            )
          }
          className="p-3"
        />
      </StatStrip>
      <p className="mt-3 text-xs text-subtle-foreground">{data.filed ? t('basisFiled') : t('basis', { amount: f.money(suggested25, 'VND') })}</p>
      {!data.filed && fileDeduct25 !== suggested25 && <p className="mt-1 text-xs text-warning">{t('fileNote', { amount: f.money(fileDeduct25, 'VND') })}</p>}
    </section>
  );
}

export function VatPage() {
  const t = useTranslations('vat');
  const f = useFormat();
  const locale = useLocale();
  // The org's tax code goes into the HTKK file (#332); without one the server refuses it, so the button waits for it.
  const org = useQuery(orpc.org.get.queryOptions());
  const taxCode = org.data?.taxCode ?? null;
  // The org's filing period (#318) picks the kind the screen opens on, until the user picks another one. The pick lives
  // in the address (#1513), left out when it is that default.
  const filing = org.data?.vatFilingPeriod ?? null;
  const { slug } = useParams({ strict: false }) as { slug: string };
  const search: PeriodSearch = useSearch({ strict: false });
  const navigate = useNavigate();
  const fallback = defaultPeriod(filing ?? 'month');
  const choice = (search.period ? periodChoiceOf(search.period) : null) ?? fallback;
  const setChoice = (next: PeriodChoice) => void navigate({ to: '/$slug/vat', params: { slug }, search: periodSearch(periodKey(next), periodKey(fallback)) });
  const period = periodKey(choice);
  // The VAT working of the entity chosen in the shell (#1280); the downloads and the filed mark follow it.
  const entity = useChosenEntity();
  const report = useQuery({ ...orpc.vat.period.queryOptions({ input: { period, legalEntityId: entity.legalEntityId } }), enabled: entity.ready });
  // The tie-out to the ledger is a read of its own (#6766): a failure of it leaves the working as it is, with no tie-out section.
  const ledgerTie = useQuery({ ...orpc.vat.ledgerTie.queryOptions({ input: { period, legalEntityId: entity.legalEntityId } }), enabled: entity.ready, retry: false });
  const data = report.data;
  // The XML is a filing, so the server refuses the other kind (PERIOD_KIND_MISMATCH); the button says why first.
  const wrongKind = filing !== null && filing !== choice.kind;

  // What [25] holds in the XML (#692, #917): 0 by default, the accountant's choice per download.
  const [deduct, setDeduct] = useState<DeductChoice>('none');
  const [activeTab, setActiveTab] = useUrlTab(VAT_TABS, 'return');
  // [22] (#1400): the previous return's [43] as the server found it, until the accountant edits it for this period.
  const [carriedEdit, setCarriedEdit] = useState<{ period: string; text: string } | null>(null);
  const carriedText = carriedEdit?.period === period ? carriedEdit.text : (data?.carryForward.amount ?? '0');
  const carried = wholeDong(carriedText);
  const download = async (path: string, filename: string, extra: Record<string, string> = {}) => {
    const response = await apiFetch(`${path}?${exportQuery({ period, ...extra }, entity.legalEntityId)}`);
    const url = URL.createObjectURL(await response.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };
  const exportXlsx = useMutation({
    mutationFn: () => download('/api/export/vat.xlsx', t('exportFile', { period, org: getCurrentOrg() ?? 'org' })),
  });
  const exportXml = useMutation({
    mutationFn: () =>
      download('/api/export/vat-01gtgt.xml', t('exportXmlFile', { period, org: getCurrentOrg() ?? 'org' }), { ...deductParams(deduct), carried: carried ?? '0' }),
  });
  const exportError = exportXlsx.error ?? exportXml.error;

  const wrongKindText = t('exportXmlWrongKind', {
    kind: filing === 'quarter' ? t('filingQuarterly') : t('filingMonthly'),
    kindOne: filing === 'quarter' ? t('kindQuarter') : t('kindMonth'),
  });
  // The same bucket's VAT (#8166): the XML is refused while any output invoice carries it.
  const otherVatInvoices = data ? otherRateVatInvoices(data) : [];
  const otherVatBlocked = otherVatInvoices.length > 0;
  const xmlButton = (
    <Button
      loading={exportXml.isPending}
      size="lg"
      className="max-md:min-h-11"
      onClick={() => exportXml.mutate()}
      disabled={exportXml.isPending || !data || !taxCode || wrongKind || carried === null || otherVatBlocked}
      title={org.data && !taxCode ? t('exportXmlNeedsTaxCode') : wrongKind ? wrongKindText : otherVatBlocked ? t('otherVat.exportBlocked') : undefined}>
      {t('exportXml')}
    </Button>
  );
  const indexes = choice.kind === 'month' ? Array.from({ length: 12 }, (_, i) => i + 1) : [1, 2, 3, 4];
  const rateRows = data ? data.input.totals.byRate.map((input, i) => ({ input, output: data.output.totals.byRate[i] })) : [];
  // Sales at a rate Ludy cannot place count in the totals but in no form indicator (issue #358).
  const otherSales = data?.output.totals.byRate.find((r) => r.rate === 'other')?.taxable ?? '0';

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          <Button loading={exportXlsx.isPending} size="lg" variant="outline" className="max-md:min-h-11" onClick={() => exportXlsx.mutate()} disabled={exportXlsx.isPending || !data}>
            {t('export')}
          </Button>
        }
      />
      {org.data && !taxCode && (
        <CollapsibleAlertBar tone="info" title={t('xmlNoticeTitle')} defaultOpen className="mb-4">
          <p>{t('exportXmlNeedsTaxCode')}</p>
        </CollapsibleAlertBar>
      )}
      {org.data && taxCode && wrongKind && (
        <CollapsibleAlertBar tone="info" title={t('xmlNoticeTitle')} defaultOpen className="mb-4">
          <p>{wrongKindText}</p>
        </CollapsibleAlertBar>
      )}
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('kind')}</span>
          <NativeSelect aria-label={t('kind')} className="mt-1 w-32 max-md:min-h-11" value={choice.kind} onChange={(e) => setChoice(switchKind(choice, e.target.value as PeriodKind))}>
            <NativeSelectOption value="month">{t('month')}</NativeSelectOption>
            <NativeSelectOption value="quarter">{t('quarter')}</NativeSelectOption>
          </NativeSelect>
        </label>
        <label className="text-xs">
          <span className="text-subtle-foreground">{choice.kind === 'month' ? t('month') : t('quarter')}</span>
          <NativeSelect
            aria-label={choice.kind === 'month' ? t('month') : t('quarter')}
            className="mt-1 w-28 max-md:min-h-11"
            value={choice.index} onChange={(e) => setChoice({ ...choice, index: Number(e.target.value) })}>
            {indexes.map((n) => (
              <NativeSelectOption key={n} value={n}>
                {choice.kind === 'month' ? t('monthOption', { n: String(n) }) : t('quarterOption', { n: String(n) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('year')}</span>
          <NativeSelect aria-label={t('year')} className="mt-1 w-28 max-md:min-h-11" value={choice.year} onChange={(e) => setChoice({ ...choice, year: Number(e.target.value) })}>
            {yearOptions().map((y) => (
              <NativeSelectOption key={y} value={y}>
                {y}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        {data && (
          <p className="pb-1.5 text-sm text-muted-foreground" role="status" aria-live="polite" data-testid="vat-live-status">
            {t('range', { from: f.date(data.period.from), to: f.date(data.period.to) })}
          </p>
        )}
      </div>
      {exportError && (
        <div className="accounting-panel-reveal mb-4">
          <ErrorText>{errorMessage(exportError)}</ErrorText>
        </div>
      )}
      {report.isPending ? (
        <div className="space-y-6" data-testid="vat-skeleton">
          <Skeleton className="h-11 w-full rounded-lg" />
          <div className="rounded-lg border border-border bg-card p-4" data-testid="vat-strip-skeleton">
            <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
              <div className="space-y-2">
                <Skeleton className="h-3.5 w-32" />
                <Skeleton className="h-9 w-48" />
              </div>
              <Skeleton className="h-11 w-full rounded-md md:w-44" />
            </div>
            <StatStrip columns={4} className="mt-4 gap-3">
              {[0, 1, 2, 3].map((i) => (
                <CardSkeleton key={i} className="min-h-[84px]" />
              ))}
            </StatStrip>
          </div>
          <div className="flex gap-2">
            <Skeleton className="h-11 w-28 rounded-md" />
            <Skeleton className="h-11 w-32 rounded-md" />
            <Skeleton className="h-11 w-28 rounded-md" />
          </div>
          <div data-testid="vat-table-skeleton">
            <TableSkeleton columns={3} rows={8} rowClassName="min-h-11 py-2" />
          </div>
        </div>
      ) : report.error ? (
        <div className="accounting-panel-reveal">
          <LoadError error={report.error} refetch={report.refetch} isFetching={report.isFetching} />
        </div>
      ) : data ? (
        <div className="accounting-entry-reveal space-y-6">
          <Stepper
            steps={((): StepperStep[] => {
              const checksDone = data.paymentChecks.unchecked === 0;
              const isFiled = Boolean(data.filed);
              return [
                {
                  id: 'invoices',
                  label: t('stepper.checkInvoices'),
                  status: isFiled || (checksDone && activeTab !== 'invoices') ? 'completed' : activeTab === 'invoices' ? 'current' : 'upcoming',
                },
                {
                  id: 'return',
                  label: t('stepper.reviewReturn'),
                  status: isFiled ? 'completed' : activeTab === 'return' ? 'current' : 'upcoming',
                },
                {
                  id: 'rules',
                  label: t('stepper.exportAndFile'),
                  status: isFiled ? 'completed' : activeTab === 'rules' ? 'current' : 'upcoming',
                },
              ];
            })()}
            onStepClick={(_idx, step) => {
              if (step.id === 'invoices' || step.id === 'return' || step.id === 'rules') {
                setActiveTab(step.id);
              }
            }}
            ariaLabel={t('stepper.label')}
            completedLabel={t('stepper.completed')}
            data-testid="vat-filing-stepper"
          />
          <ResultStrip
            data={data}
            carried={carried}
            fileDeduct25={deductAmount(deduct, data.indicators.find((i) => i.code === '24')?.amount ?? '0', data.paymentChecks.suggested25)}
            action={xmlButton}
          />
          <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as (typeof VAT_TABS)[number])}>
            <div className="-mb-1 overflow-x-auto pb-1">
              <TabsList variant="line" className="w-max min-w-full justify-start border-b border-border">
                <TabsTrigger value="return" className="flex-none px-3 max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" data-testid="vat-tab-return">
                  {t('tabs.return')}
                </TabsTrigger>
                <TabsTrigger value="invoices" className="flex-none px-3 max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" data-testid="vat-tab-invoices">
                  {t('tabs.invoices')}
                </TabsTrigger>
                <TabsTrigger value="rules" className="flex-none px-3 max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" data-testid="vat-tab-rules">
                  {t('tabs.rules')}
                </TabsTrigger>
              </TabsList>
            </div>

            <TabsContent value="return" className="accounting-entry-reveal space-y-8 pt-4">
              <WorkingNote period={period} legalEntityId={entity.legalEntityId} ready={entity.ready} version={report.dataUpdatedAt} deduct={deduct} carryEdited={carried !== null && carried !== data.carryForward.amount} />
              <LedgerTie period={data.period} tie={ledgerTie.data} slug={slug} />
              {data.filed && <VatOffsetPanel key={`${period}:${entity.legalEntityId ?? ''}`} slug={slug} period={data.period.period} legalEntityId={entity.legalEntityId ?? undefined} />}
              <CarryForward data={data} text={carriedText} onChange={(text) => setCarriedEdit(text === null ? null : { period, text })} />
              <section>
                <h2 className="mb-2 text-base font-semibold text-foreground">{t('indicatorsTitle')}</h2>
                <div className="accounting-table-region">
                  <DataTable numeric={[2]} head={[t('columns.indicator'), t('columns.description'), t('columns.amount')]}>
                    {data.indicators.map((indicator) => (
                      <TableRow key={indicator.code}>
                        <TableCell className="font-mono text-xs text-foreground">[{indicator.code}]</TableCell>
                        <TableCell className="text-muted-foreground">
                          {indicator.label}
                          {locale === 'en' && INDICATOR_GLOSS[indicator.code] && <span className="block text-xs text-subtle-foreground">{INDICATOR_GLOSS[indicator.code]}</span>}
                        </TableCell>
                        <TableCell className={`${NUM} font-medium text-foreground`}>{f.money(indicator.amount, 'VND')}</TableCell>
                      </TableRow>
                    ))}
                  </DataTable>
                </div>
                {otherVatBlocked ? (
                  <div className="mt-2">
                    <OtherRateVat invoices={otherVatInvoices} slug={slug} />
                  </div>
                ) : (
                  !isZeroAmount(otherSales) && <p className="mt-2 text-sm text-warning">{t('otherSales', { amount: f.money(otherSales, 'VND') })}</p>
                )}
              </section>

              <FiledReturn
                key={`${data.period.period}:${entity.legalEntityId ?? ''}`}
                data={data}
                legalEntityId={entity.legalEntityId}
                carried={carried}
                deduct25={deductAmount(deduct, data.indicators.find((i) => i.code === '24')?.amount ?? '0', data.paymentChecks.suggested25)}
                canFile={data.filable ?? canMarkFiled(org.data?.role)}
              />

              <section className="accounting-below-fold">
                <h2 className="mb-2 text-base font-semibold text-foreground">{t('ratesTitle')}</h2>
                <div className="accounting-table-region">
                  <DataTable
                    numeric={[1, 2, 3, 4]}
                    head={[t('columns.rate'), t('columns.outputTaxable'), t('columns.outputVat'), t('columns.inputTaxable'), t('columns.inputVat')]}
                    foot={
                      <TableRow>
                        <TableCell className="text-foreground">{t('total')}</TableCell>
                        <TableCell className={NUM}>{f.money(data.output.totals.taxable, 'VND')}</TableCell>
                        <TableCell className={NUM}>{f.money(data.output.totals.vat, 'VND')}</TableCell>
                        <TableCell className={NUM}>{f.money(data.input.totals.taxable, 'VND')}</TableCell>
                        <TableCell className={NUM}>{f.money(data.input.totals.vat, 'VND')}</TableCell>
                      </TableRow>
                    }>
                    {rateRows.map(({ input, output }) => (
                      <TableRow key={input.rate}>
                        <TableCell className="text-foreground">{t(`rates.${input.rate}`)}</TableCell>
                        <TableCell className={NUM}>{f.money(output?.taxable ?? '0', 'VND')}</TableCell>
                        <TableCell className={NUM}>{f.money(output?.vat ?? '0', 'VND')}</TableCell>
                        <TableCell className={NUM}>{f.money(input.taxable, 'VND')}</TableCell>
                        <TableCell className={NUM}>{f.money(input.vat, 'VND')}</TableCell>
                      </TableRow>
                    ))}
                  </DataTable>
                </div>
              </section>

              <section className="accounting-below-fold">
                <h2 className="mb-2 text-base font-semibold text-foreground">{t('outputTitle', { count: f.number(data.output.documents.length) })}</h2>
                {!data.output.available ? (
                  <Empty title={t('outputUnavailable')} hint={t('outputUnavailableHint')} />
                ) : data.output.documents.length === 0 ? (
                  <Empty title={t('emptyOutput')} hint={t('emptyOutputHint')} />
                ) : (
                  <InvoiceTable key={`${data.period.period}:${entity.legalEntityId ?? ''}:output`} invoices={data.output.documents} partyLabel={t('columns.buyer')} />
                )}
              </section>

              <section className="accounting-below-fold">
                <h2 className="mb-2 text-base font-semibold text-foreground">{t('inputTitle', { count: f.number(data.input.documents.length) })}</h2>
                {data.input.documents.length === 0 ? (
                  <Empty title={t('emptyInput')} hint={t('emptyInputHint')} />
                ) : (
                  <InvoiceTable key={`${data.period.period}:${entity.legalEntityId ?? ''}:input`} invoices={data.input.documents} partyLabel={t('columns.seller')} />
                )}
              </section>
            </TabsContent>

            <TabsContent value="invoices" className="accounting-entry-reveal space-y-8 pt-4">
              <PaymentChecks data={data} canMark={canMarkPayment(org.data?.role)} legalEntityId={entity.legalEntityId} />

              <LateSummary data={data} legalEntityId={entity.legalEntityId} ready={entity.ready} version={report.dataUpdatedAt} />

              <SupplementaryItems data={data} />

              <LateSales data={data} />

              <SalesNumberGaps period={period} legalEntityId={entity.legalEntityId} enabled={entity.ready && data.output.available} />
            </TabsContent>

            <TabsContent value="rules" className="accounting-entry-reveal space-y-4 pt-4">
              <Card className="p-4" data-testid="vat-xml-deduct-card">
                <label className="block text-xs">
                  <span className="font-medium text-foreground">{t('xmlDeduct')}</span>
                  <NativeSelect aria-label={t('xmlDeduct')} className="mt-1.5 w-full max-w-md max-md:min-h-11" value={deduct} onChange={(e) => setDeduct(e.target.value as DeductChoice)}>
                    {DEDUCT_CHOICES.map((c) => (
                      <NativeSelectOption key={c} value={c}>
                        {c === 'suggested' ? t('xmlDeductSuggested', { amount: f.money(data.paymentChecks.suggested25, 'VND') }) : t(c === 'all' ? 'xmlDeductAll' : 'xmlDeductNone')}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </label>
                {deduct === 'suggested' && data.paymentChecks.unchecked > 0 && (
                  <p className="mt-1.5 text-xs text-warning">{t('xmlDeductUnchecked', { count: data.paymentChecks.unchecked })}</p>
                )}
              </Card>
              <CollapsibleAlertBar tone="info" title={t('rules.title')} defaultOpen data-testid="vat-rules">
                <div className="flex items-center gap-1.5">
                  <p className="text-xs text-subtle-foreground">{t('indicatorsNote')}</p>
                  <InfoPopover label={t('rules.title')} side="top" align="start">
                    {t('indicatorsNoteInfo')}
                  </InfoPopover>
                </div>
                <div className="mt-1 flex items-center gap-1.5">
                  <p className="text-xs text-subtle-foreground">{t('xmlNote')}</p>
                  <InfoPopover label={t('xmlDeduct')} side="top" align="start">
                    {t('xmlNoteInfo')}
                  </InfoPopover>
                </div>
              </CollapsibleAlertBar>
            </TabsContent>
          </Tabs>
        </div>
      ) : null}
    </PageCanvas>
  );
}
