// SPDX-License-Identifier: AGPL-3.0-only
// Sales e-invoice drafts ("Hóa đơn bán ra", #2500, ADR-0044): the drafts of the invoices a business will issue, made, checked and edited here. Nothing is
// issued and no provider is called from this screen yet: a draft is a working copy. The amounts are the server's, computed from the lines (the form has no
// total to type), and the checks of the invoice's required fields show on the fields as the draft is typed.
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ACCOUNTING_STANDARD_META, agreementRequirement, BUYER_IDENTITY_KINDS, BUYER_KINDS, EINVOICE_DRAFT_MAX_LINES, EINVOICE_RATE_NATURES, EINVOICE_SUGGEST_TEXT_MAX, isEInvoiceEodOverdue, isGlobalPack, isInternationalRegime, vietnamToday, type BuyerIdentityKind, type BuyerKind, type DraftIssueCode, EINVOICE_NOTICE_FIELDS, einvoiceNoticeSubject, einvoiceNoticeText, type EInvoiceCorrection, type EInvoiceCorrectionKind, type EInvoiceNotice, type EInvoiceNoticeField, type EInvoiceNoticeList, type EInvoiceNoticeMailStatus, type EInvoiceNoticeStep, type EInvoiceRateNature, type EInvoiceReasonSuggested, type EInvoiceDraft, type EInvoiceDraftForm, type EInvoiceDraftSummary, type EInvoicePrevious, type EInvoiceSuggested, type InternationalAccountingRegime } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Card, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { DateInput } from '../components/date-input.tsx';
import { DecimalInput } from '../components/decimal-input.tsx';
import { EInvoiceSeriesBadge } from '../components/einvoice-series-badge.tsx';
import { InvoiceCollectionPanel, isPaymentCollectionConfigured } from '../components/finance/virtual-account-panel.tsx';
import { RecurringInvoicesPanel } from '../components/finance/recurring-invoices-panel.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { DataTable, Empty, ErrorText, fieldControl, FieldError, fieldHintId, LoadError, PageCanvas, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { normalizeOrgCurrency, useFormat, useLocaleSetting, useOrgCurrency } from '../i18n/provider.tsx';
import type { Locale } from '../i18n/locale.ts';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { defaultCashRegisterSeries, quickRetailPresetSeriesId, seriesKindOf } from '../lib/einvoice-connections.ts';
import { reasonButtonOff, reasonFill } from '../lib/einvoice-reason.ts';
import { decimalToSend, showDecimal } from '../lib/decimal-input.ts';
import { applyPrevious } from '../lib/invoice-copy.ts';
import { closesNoticeConfirm } from '../lib/notice-confirm.ts';
import { useDebouncedValue } from '../lib/use-debounced-value.ts';
import { appendSource, bookingDay, bookingSourceText, dealSourceText } from '../lib/invoice-crm-source.ts';
import { ClientError, client, errorMessage, getCurrentOrg, isStepUpRequired, orpc, queryClient, uploadAgreement } from '../lib/api.ts';
import { ApiError } from '../lib/errors.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { formatSalesInvoicePrefillDescription, type SalesInvoiceHandoffSearch } from '../lib/project-acceptance-pdf.ts';
import {
  SALES_INVOICE_QUICK_FILTERS,
  buildSalesInvoicesCsv,
  countSalesInvoiceQuickFilters,
  downloadSalesInvoicesCsv,
  filterSalesInvoices,
  resolveSalesInvoiceCurrency,
  salesInvoicesCsvFilename,
  summarizeSalesInvoices,
  type SalesInvoiceQuickFilter,
} from '../lib/sales-invoices-csv.ts';

// How long the invoice form stays still before the live check asks the server (#8172).
const CHECK_DEBOUNCE_MS = 300;
const NUM = 'text-right tabular-nums';
const VAT_RATES = ['0%', '5%', '8%', '10%', 'KCT', 'KKKNT'] as const;
const INTL_TAX_RATES = ['0%', '5%', '7%', '8%', '9%', '10%', '15%', '20%', 'KCT'] as const;
const vatRateOptionsFor = (current: string | null | undefined, isInternational = false): readonly string[] => {
  const base: readonly string[] = isInternational ? INTL_TAX_RATES : VAT_RATES;
  const safeCurrent = typeof current === 'string' ? current : '';
  return safeCurrent === '' || base.includes(safeCurrent) ? base : [...base, safeCurrent];
};
const STATE_KEY = { draft: 'states.draft', submitting: 'states.submitting', pending: 'states.pending', issued: 'states.issued', rejected: 'states.rejected', failed: 'states.failed' } as const;

interface LineState {
  description: string;
  unit: string;
  quantity: string;
  unitPrice: string;
  vatRate: string;
  // Set while the line is the coworker's proposal and nobody has edited it (#2505): where its VAT rate came from. Any edit makes the line the person's own.
  ai: EInvoiceSuggested['lines'][number]['vatFrom'] | null;
}
interface FormState {
  draftId: string | null;
  currency: string | null;
  // The buyer is the coworker's proposal, from a customer's record, until a person edits it.
  buyerAi: boolean;
  date: string;
  // The day of the sale when it is not the invoice's day ('' is the same day), and the reason for an invoice later than the sale's next working day (#3535).
  saleDate: string;
  lateReason: string;
  seriesId: string;
  // Set when the draft is an adjusting or a replacing invoice (#2504): the form says so, and an adjustment may carry a negative price.
  correction: EInvoiceCorrection | null;
  // An individual's identity, one of CCCD, passport or budget code ('' is none); never sent for another kind of buyer.
  buyer: { kind: BuyerKind; partyId: string | null; taxCode: string; name: string; address: string; email: string; identityKind: BuyerIdentityKind | ''; identity: string; nationality: string };
  lines: LineState[];
}

const blankLine = (isInternational = false): LineState => ({ description: '', unit: '', quantity: '1', unitPrice: '', vatRate: isInternational ? '0%' : '10%', ai: null });
const blankForm = (seriesId: string, isInternational = false): FormState => ({ draftId: null, currency: null, buyerAi: false, date: vietnamToday(), saleDate: '', lateReason: '', seriesId, correction: null, buyer: { kind: 'business', partyId: null, taxCode: '', name: '', address: '', email: '', identityKind: '', identity: '', nationality: '' }, lines: [blankLine(isInternational)] });
const quickRetailForm = (series: readonly { id: string; symbol: string; isDefault: boolean }[]): FormState => {
  const form = blankForm(quickRetailPresetSeriesId(series));
  return {
    ...form,
    buyer: { ...form.buyer, kind: 'consumer' },
  };
};
// A quantity or a price comes from the server as a plain decimal ("1.5", "12500.5"): it enters the form once, written the reader's way, so what is on screen reads back as the same number (#8169).
export const fromDraft = (d: EInvoiceDraft, locale: Locale): FormState => ({
  draftId: d.id,
  currency: d.currency,
  buyerAi: false,
  date: d.date,
  saleDate: d.saleDate ?? '',
  lateReason: d.lateReason ?? '',
  seriesId: d.seriesId ?? '',
  correction: d.correction,
  buyer: { kind: d.buyer.kind as BuyerKind, partyId: d.buyer.partyId, taxCode: d.buyer.taxCode ?? '', name: d.buyer.name ?? '', address: d.buyer.address ?? '', email: d.buyer.email ?? '', identityKind: d.buyer.identity?.kind ?? '', identity: d.buyer.identity?.value ?? '', nationality: d.buyer.identity?.nationality ?? '' },
  lines: d.lines.map((l) => ({ description: l.description, unit: l.unit ?? '', quantity: showDecimal(l.quantity, locale), unitPrice: showDecimal(l.unitPrice, locale), vatRate: l.vatRate, ai: null })),
});
const orNull = (value: string): string | null => (value.trim() === '' ? null : value.trim());
const normalizeVatRateToSend = (rate: string | null | undefined): string => {
  const trimmed = typeof rate === 'string' ? rate.trim() : '';
  const lower = trimmed.toLowerCase().replace(/\s+/g, ' ');
  if (lower === 'exempt' || lower === 'not subject to tax' || lower === 'không chịu thuế' || lower === 'khong chiu thue') return 'KCT';
  if (lower === 'not declared' || lower === 'không kê khai' || lower === 'khong ke khai') return 'KKKNT';
  return trimmed.replace(/(\d),(\d)/g, '$1.$2');
};
// The form as the server takes it. A quantity or price is read the reader's way ("1.500.000", "1,5") into the plain decimal; one that is empty or unclear goes
// as empty, so the server's check says so on the field and the app never picks a meaning (#8169).
const toInput = (s: FormState, locale: Locale): EInvoiceDraftForm => ({
  date: s.date,
  saleDate: s.saleDate === '' ? null : s.saleDate,
  lateReason: orNull(s.lateReason),
  seriesId: s.seriesId === '' ? null : s.seriesId,
  // A sale to a consumer carries no buyer details: what the form held before the kind was chosen is not sent.
  buyer:
    s.buyer.kind === 'consumer'
      ? { kind: 'consumer', partyId: null, taxCode: null, name: null, address: null, email: null, identity: null }
      : {
          kind: s.buyer.kind,
          partyId: s.buyer.partyId,
          taxCode: orNull(s.buyer.taxCode),
          name: orNull(s.buyer.name),
          address: orNull(s.buyer.address),
          email: orNull(s.buyer.email),
          // Only an individual has one; a business keeps its tax code.
          // A passport carries the buyer's nationality (#3709), written in capitals; no other identity does.
          identity:
            s.buyer.kind === 'individual' && s.buyer.identityKind !== '' && orNull(s.buyer.identity) !== null
              ? { kind: s.buyer.identityKind, value: s.buyer.identity.trim(), nationality: s.buyer.identityKind === 'passport' ? (orNull(s.buyer.nationality)?.toUpperCase() ?? null) : null }
              : null,
        },
  lines: s.lines.map((l) => ({ description: l.description, unit: orNull(l.unit), quantity: decimalToSend(l.quantity, locale), unitPrice: decimalToSend(l.unitPrice, locale, { signed: s.correction?.kind === 'adjustment' }), vatRate: normalizeVatRateToSend(l.vatRate) })),
});

const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.einvoice.key() });

const isBlankLine = (l: LineState) => l.description.trim() === '' && l.unit.trim() === '' && l.unitPrice.trim() === '';

// What the coworker proposed, put into the form (#2505). The proposed lines take the place of the blank ones, or follow the lines a person already wrote (at most what a draft holds); the buyer is
// filled only while the form has none of its own. Everything is marked as the coworker's until it is edited, and nothing is saved.
export function applySuggestion(s: FormState, proposal: EInvoiceSuggested, locale: Locale): FormState {
  const proposed: LineState[] = proposal.lines.map((l) => ({ description: l.description, unit: l.unit ?? '', quantity: showDecimal(l.quantity, locale), unitPrice: showDecimal(l.unitPrice, locale), vatRate: l.vatRate, ai: l.vatFrom }));
  const kept = s.lines.filter((l) => !isBlankLine(l));
  const lines = [...kept, ...proposed].slice(0, EINVOICE_DRAFT_MAX_LINES);
  const b = s.buyer;
  const buyerEmpty = b.partyId === null && b.taxCode.trim() === '' && b.name.trim() === '' && b.address.trim() === '' && b.email.trim() === '' && b.identityKind === '' && b.identity.trim() === '';
  // A person who chose a consumer sale keeps it: the coworker's customer does not replace the choice.
  const buyer = proposal.buyer !== null && buyerEmpty && b.kind !== 'consumer' ? proposal.buyer : null;
  return {
    ...s,
    lines: lines.length > 0 ? lines : s.lines,
    ...(buyer ? { buyerAi: true, buyer: { kind: buyer.kind, partyId: buyer.partyId, taxCode: buyer.taxCode ?? '', name: buyer.name ?? '', address: buyer.address ?? '', email: buyer.email ?? '', identityKind: '', identity: '', nationality: '' } } : {}),
  };
}

/** The "previous invoice" source of the draft form (#2721): a person picks a customer, sees the last invoice issued to them, and either copies its lines (by code, works with AI off) or lets the coworker
 * read those lines together with the text. Reading goes through the person's own finance permission; nothing is saved or issued here. */
function PreviousInvoice({ date, legalEntityId, currency, onCopy, onPicked }: { date: string; legalEntityId: string | undefined; currency?: string | null | undefined; onCopy: (invoice: NonNullable<EInvoicePrevious['invoice']>) => { added: number; rateChanged: number }; onPicked: (source: { draftId: string; buyerPartyId: string } | null) => void }) {
  const t = useTranslations('salesInvoices.ai.previous');
  const f = useFormat();
  const [customerId, setCustomerId] = useState('');
  const [copied, setCopied] = useState<{ draftId: string; count: number; rateChanged: number } | null>(null);
  const customers = useQuery(orpc.parties.customers.queryOptions({ input: {} }));
  const previous = useQuery({ ...orpc.einvoice.drafts.previousInvoice.queryOptions({ input: { buyerPartyId: customerId, date, ...(legalEntityId ? { legalEntityId } : {}), ...(currency ? { currency } : {}) } }), enabled: customerId !== '' && date !== '' });
  const invoice = previous.data?.invoice ?? null;
  // The coworker reads the invoice only while it is the one on screen.
  const draftId = customerId !== '' && invoice ? invoice.draftId : null;
  useLayoutEffect(() => {
    onPicked(draftId === null ? null : { draftId, buyerPartyId: customerId });
  }, [draftId, customerId, onPicked]);
  return (
    <div className="mt-3 space-y-2 rounded-lg border border-border p-3" data-testid="invoice-previous">
      <Label htmlFor="sales-invoice-previous">{t('label')}</Label>
      <NativeSelect
        id="sales-invoice-previous"
        value={customerId}
        onChange={(e) => {
          setCustomerId(e.target.value);
          setCopied(null);
        }}
        data-testid="invoice-previous-customer"
      >
        <NativeSelectOption value="">{t('choose')}</NativeSelectOption>
        {(customers.data?.items ?? []).map((c) => (
          <NativeSelectOption key={c.id} value={c.id}>
            {c.name}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {previous.isError && <p className="text-xs text-foreground">{t('failed')}</p>}
      {customerId !== '' && previous.data && !invoice && (
        <p className="text-xs text-subtle-foreground" data-testid="invoice-previous-none">
          {t('none')}
        </p>
      )}
      {invoice && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-foreground" data-testid="invoice-previous-found">
            {invoice.number ? t('found', { number: invoice.number, date: f.date(invoice.date), count: String(invoice.lines.length) }) : t('foundNoNumber', { date: f.date(invoice.date), count: String(invoice.lines.length) })}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            disabled={copied?.draftId === invoice.draftId}
            onClick={() => {
              const done = onCopy(invoice);
              setCopied({ draftId: invoice.draftId, count: done.added, rateChanged: done.rateChanged });
            }}
            data-testid="invoice-previous-copy"
          >
            {t('copy')}
          </Button>
        </div>
      )}
      {copied && copied.draftId === invoice?.draftId && (
        <p className="text-xs text-foreground" role="status" aria-live="polite" data-testid="invoice-previous-copied">
          {t('copied', { count: String(copied.count) })} {copied.rateChanged > 0 && t('rateChanged', { count: String(copied.rateChanged) })}
        </p>
      )}
    </div>
  );
}

/** The deal and booking sources of the draft form (#2721): where the CRM is installed, a person picks one of the open deals or a past booking, and a sentence about it is added to the coworker's text box, where it
 * can be read and edited before asking. It reads only through the CRM's own queries under the person's own CRM permission; a query that is refused or fails hides the list. Nothing is saved or issued here. */
function CrmSource({ onAdd }: { onAdd: (sentence: string) => void }) {
  const t = useTranslations('salesInvoices.ai.crm');
  const f = useFormat();
  useModulesVersion(); // the apps of the org can change while this screen is open
  const installed = installedModules().includes('crm');
  const deals = useQuery({ ...orpc.crm.deals.list.queryOptions({ input: { status: 'open', limit: 50 } }), enabled: installed, retry: false });
  const bookings = useQuery({ ...orpc.crm.bookings.list.queryOptions({ input: { scope: 'mine', period: 'past' } }), enabled: installed, retry: false });
  const dealItems = deals.data?.items ?? [];
  const bookingItems = (bookings.data ?? []).filter((b) => b.status === 'confirmed').slice(0, 50);
  if (!installed || (dealItems.length === 0 && bookingItems.length === 0)) return null;
  return (
    <div className="mt-3 grid gap-3 sm:grid-cols-2" data-testid="invoice-crm">
      {dealItems.length > 0 && (
        <div className="space-y-1">
          <Label htmlFor="sales-invoice-deal">{t('deal')}</Label>
          <NativeSelect
            id="sales-invoice-deal"
            value=""
            onChange={(e) => {
              const deal = dealItems.find((d) => d.id === e.target.value);
              if (deal) onAdd(dealSourceText(deal));
            }}
            data-testid="invoice-crm-deal"
          >
            <NativeSelectOption value="">{t('choose')}</NativeSelectOption>
            {dealItems.map((d) => (
              <NativeSelectOption key={d.id} value={d.id}>
                {d.title} - {d.partyName}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      {bookingItems.length > 0 && (
        <div className="space-y-1">
          <Label htmlFor="sales-invoice-booking">{t('booking')}</Label>
          <NativeSelect
            id="sales-invoice-booking"
            value=""
            onChange={(e) => {
              const booking = bookingItems.find((b) => b.id === e.target.value);
              if (booking) onAdd(bookingSourceText(booking, f.date(bookingDay(booking.startsAt))));
            }}
            data-testid="invoice-crm-booking"
          >
            <NativeSelectOption value="">{t('choose')}</NativeSelectOption>
            {bookingItems.map((b) => (
              <NativeSelectOption key={b.id} value={b.id}>
                {b.eventType.title} - {f.date(bookingDay(b.startsAt))}
                {b.visitor.name ? ` - ${b.visitor.name}` : ''}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      <p className="text-xs text-subtle-foreground sm:col-span-2">{t('hint')}</p>
    </div>
  );
}

export function InternationalSalesInvoiceBanner({
  slug,
  regime,
}: {
  slug: string;
  regime: InternationalAccountingRegime | null;
}) {
  const t = useTranslations('salesInvoices');
  const meta = regime ? ACCOUNTING_STANDARD_META[regime] : null;
  return (
    <Card className="mb-4 p-4" data-testid="sales-invoices-intl-banner">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" data-testid="sales-invoices-intl-standard-badge">
              {meta ? meta.displayLabel : t('intl.standardNotConfigured')}
            </Badge>
            <span className="text-sm font-medium text-foreground">{t('intl.bannerTitle')}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {meta ? t('intl.bannerSubtitle', { standard: meta.displayLabel }) : t('intl.bannerSubtitleGeneric')}
          </p>
          <div className="flex flex-wrap items-center gap-1.5 pt-1" data-testid="sales-invoices-intl-coa-hints">
            <span className="text-xs text-subtle-foreground">{t('intl.coaHintsLabel')}</span>
            <Badge variant="outline" className="font-mono text-xs">
              1100 · {t('intl.coaAr')}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">
              4000 · {t('intl.coaRevenue')}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">
              1010 · {t('intl.coaBank')}
            </Badge>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/$slug/ledger"
            params={{ slug }}
            search={{ report: 'statements' }}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
            data-testid="sales-invoices-intl-statements-link"
          >
            {t('intl.openStatements')}
          </Link>
          {!meta && (
            <Link
              to="/$slug/settings/accounting"
              params={{ slug }}
              hash="books-regime"
              className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'min-h-11')}
              data-testid="sales-invoices-intl-settings-link"
            >
              {t('intl.openSettings')}
            </Link>
          )}
        </div>
      </div>
    </Card>
  );
}

/** The coworker's box on the draft form (#2505): a person pastes or types a text about the sale, and the coworker proposes the lines, the VAT rate the text states and the buyer. The form works the same
 * with AI off; a proposal only fills the fields, marked as the coworker's, and issuing keeps its own approval. */
export function CoworkerBox({ date, room, legalEntityId, draftCurrency, invoiceSource, buyerPartyId, text, onText, onProposal, isInternational = false }: { date: string; room: number; legalEntityId: string | undefined; draftCurrency?: string | null | undefined; invoiceSource: { draftId: string; buyerPartyId: string } | null; buyerPartyId: string | null; text: string; onText: (text: string) => void; onProposal: (proposal: EInvoiceSuggested) => void; isInternational?: boolean | undefined }) {
  const t = useTranslations('salesInvoices.ai');
  const tRoot = useTranslations('salesInvoices');
  const tp = useTranslations('salesInvoices.ai.previous');
  const current = useRef(date);
  // Written after the commit, not during render: a render React discards must not leave its date behind.
  useLayoutEffect(() => {
    current.current = date;
  }, [date]);
  const [state, setState] = useState<'filled' | 'partial' | 'stale' | Exclude<EInvoiceSuggested['ai'], 'used'> | null>(null);
  // Clear a previous status note as soon as the source text or invoice date changes (#4119).
  const [tracked, setTracked] = useState({ date, text });
  if (tracked.date !== date || tracked.text !== text) {
    setTracked({ date, text });
    if (state !== null) setState(null);
  }
  const ask = useMutation({
    // The date the request was made for travels in the mutation's variables: the options of a request still pending are replaced on every render, so a date taken from the closure could already be the new one.
    mutationFn: (asked: string) => client.einvoice.drafts.suggest({ text: text.trim(), date: asked === '' ? vietnamToday() : asked, ...(invoiceSource ? { invoiceDraftId: invoiceSource.draftId, buyerPartyId: invoiceSource.buyerPartyId } : {}), ...(buyerPartyId ? { formBuyerPartyId: buyerPartyId } : {}), ...(legalEntityId ? { legalEntityId } : {}), ...(draftCurrency ? { currency: draftCurrency } : {}) }),
    // Clear any lingering status note when a new request starts so it never shows during the run or beside a request error (#4119).
    onMutate: () => setState(null),
    onSuccess: (proposal, asked) => {
      // The VAT rates were checked for the date asked with: if the invoice date was changed meanwhile, nothing is filled.
      if (proposal.ai === 'used' && current.current !== asked) {
        setState('stale');
        return;
      }
      if (proposal.ai === 'used') onProposal(proposal);
      setState(proposal.ai === 'used' ? (proposal.lines.length > room ? 'partial' : 'filled') : proposal.ai);
    },
  });
  const askRef = useRef(ask);
  useLayoutEffect(() => {
    askRef.current = ask;
  });
  useEffect(() => {
    if (!askRef.current.isPending && askRef.current.isError) askRef.current.reset();
  }, [date, text]);
  return (
    <div className="mt-3 rounded-lg border border-dashed border-proposal/60 p-3" data-testid="invoice-ai">
      <div className="space-y-2">
        <Label htmlFor="sales-invoice-ai-text">{isInternational ? tRoot('intl.aiLabel') : t('label')}</Label>
        {/* Locked while a request is pending (#2713): an answer for the old text would otherwise fill the draft beside a text the person has since changed. */}
        <Textarea id="sales-invoice-ai-text" rows={2} value={text} maxLength={EINVOICE_SUGGEST_TEXT_MAX} placeholder={isInternational ? tRoot('intl.aiPlaceholder') : t('placeholder')} disabled={ask.isPending} onChange={(e) => onText(e.target.value)} data-testid="invoice-ai-text" />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" className="min-h-11 min-w-11" loading={ask.isPending} disabled={text.trim() === '' || ask.isPending} onClick={() => ask.mutate(date)} data-testid="invoice-ai-ask">
            {isInternational ? tRoot('intl.aiButton') : t('button')}
          </Button>
          <p className="text-xs text-subtle-foreground">{t('hint')}</p>
          {invoiceSource && <p className="text-xs text-subtle-foreground" data-testid="invoice-ai-source">{tp('askNote')}</p>}
        </div>
      </div>
      {/* Always-mounted live region so screen readers announce every status change while keeping invoice-ai-state absent when cleared. */}
      <div role="status" aria-live="polite">
        {state !== null && (
          <p className="mt-2 text-xs text-foreground" data-testid="invoice-ai-state" data-state={state}>
            {t(`state.${state}`)}
          </p>
        )}
      </div>
      {ask.error && <div className="mt-2"><ErrorText>{errorMessage(ask.error)}</ErrorText></div>}
    </div>
  );
}

// The warning of a sale invoiced after its next working day and the reason it asks for (#3535): the invoice is late, the fine is heavy, and the sale is declared in the period of its sale date.
export function LateSaleNotice({ id, reason, error, onChange }: { id: string; reason: string; error: string | null; onChange: (reason: string) => void }) {
  const t = useTranslations('salesInvoices');
  return (
    <div className="mt-3 space-y-1" role="alert" data-testid="invoice-late-sale">
      <div className="flex items-center gap-1.5">
        <p className="text-sm font-medium text-foreground">{t('lateWarning')}</p>
        <InfoPopover label={t('lateReason')} side="top" align="start">
          {t('lateWarningInfo')}
        </InfoPopover>
      </div>
      <Label htmlFor={`${id}-late-reason`}>{t('lateReason')}</Label>
      <Textarea {...fieldControl(`${id}-late-reason`, { error: error !== null })} rows={2} maxLength={500} value={reason} placeholder={t('lateReasonPlaceholder')} onChange={(e) => onChange(e.target.value)} data-testid="invoice-late-reason" />
      <FieldError id={`${id}-late-reason`}>{error}</FieldError>
    </div>
  );
}

function DraftForm({ initial, series, legalEntityId, originalNumber, handoffPrefill, quickRetail = false, isInternational = false, onClose }: { initial: FormState; originalNumber: string | null; series: Array<{ id: string; templateNo: string; symbol: string; description: string; isDefault: boolean }>; legalEntityId: string | undefined; handoffPrefill?: { active: boolean; reference: string | null; sourceKind?: string | null; envelopeId?: string | null }; quickRetail?: boolean; isInternational?: boolean | undefined; onClose: () => void }) {
  const t = useTranslations('salesInvoices');
  const tSeries = useTranslations('einvoiceSeries');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const [form, setForm] = useState(initial);
  const [sourceInvoice, setSourceInvoice] = useState<{ draftId: string; buyerPartyId: string } | null>(null);
  const [aiText, setAiText] = useState('');
  // The buyer of the invoice copied last: a second copy replaces that buyer, never one a person typed or a proposal brought.
  const copiedBuyer = useRef<string | null>(null);
  // The live check asks the server once the form has stayed still for CHECK_DEBOUNCE_MS (#8172), not on every keystroke. While it waits, or while the answer for the new text is on its way, the answer on screen is
  // the previous text's: it is shown as pending and Save waits, so a person never saves on a result of older text (the server validates the save again, as before).
  const deferred = useDebouncedValue(form, CHECK_DEBOUNCE_MS);
  const input = useMemo(
    () => ({
      ...toInput(deferred, locale),
      ...(deferred.currency ? { currency: deferred.currency } : {}),
      correction: deferred.correction
        ? { kind: deferred.correction.kind, originalDraftId: deferred.correction.originalDraftId, rateBasis: deferred.correction.rateBasis }
        : null,
    }),
    [deferred, locale],
  );
  const check = useQuery({ ...orpc.einvoice.drafts.check.queryOptions({ input }), placeholderData: (previous) => previous });
  const draftCurrency = form.currency ?? check.data?.currency ?? (isInternational ? undefined : 'VND');
  const formatDraftMoney = (amount: string) => (draftCurrency ? f.money(amount, draftCurrency) : f.money(amount));
  const savedEnvelopeDraftIdRef = useRef<string | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      const envelopeId = handoffPrefill?.envelopeId ?? null;
      let savedDraftId = savedEnvelopeDraftIdRef.current;
      if (!savedDraftId) {
        if (envelopeId && !form.draftId) {
          const current = await client.sign.post_seal.get({ envelopeId });
          if (current.state.salesInvoiceDraftId) {
            throw new ApiError('SIGN_POST_SEAL_INVOICE_ALREADY_RECORDED', 409, null);
          }
        }
        const saved = await client.einvoice.drafts.save({
          ...toInput(form, locale),
          draftId: form.draftId,
          legalEntityId: legalEntityId ?? null,
        });
        savedDraftId = saved?.id ?? null;
        if (envelopeId && !form.draftId && savedDraftId) {
          savedEnvelopeDraftIdRef.current = savedDraftId;
        }
      }
      if (envelopeId && !form.draftId && savedDraftId) {
        await client.sign.post_seal.record_action({
          envelopeId,
          salesInvoiceDraftId: savedDraftId,
          idempotencyKey: `post-seal-invoice:${envelopeId}:${savedDraftId}`,
        });
        savedEnvelopeDraftIdRef.current = null;
        void queryClient.invalidateQueries({ queryKey: ['sign', 'post-seal-state', envelopeId] });
      }
    },
    onSuccess: async () => {
      if (handoffPrefill?.envelopeId && typeof window !== 'undefined' && window.location.search) {
        window.history.replaceState(null, '', window.location.pathname);
      }
      await refresh();
      onClose();
    },
  });
  const checkPending = deferred !== form || check.isPlaceholderData;
  const rawIssues = check.data?.issues ?? [];
  const issues = isInternational
    ? rawIssues.filter(
        (i) =>
          i.code !== 'SERIES_REQUIRED' &&
          i.code !== 'SALE_DATE_INVALID' &&
          i.code !== 'SALE_DATE_AFTER_INVOICE' &&
          i.code !== 'LATE_REASON_REQUIRED',
      )
    : rawIssues;
  // What cannot be stored yet (a date, a quantity, a price, or an empty/oversized tax rate that violates the table check): the rest is saved with its issues shown.
  const unsaveable =
    rawIssues.some((i) =>
      (['DATE_REQUIRED', 'DATE_INVALID', 'SALE_DATE_INVALID', 'SALE_DATE_AFTER_INVOICE', 'RATE_DATE_INVALID', 'LINE_QUANTITY_INVALID', 'LINE_PRICE_INVALID', 'BUYER_NATIONALITY_REQUIRED', 'BUYER_NATIONALITY_INVALID'] as const).some((c) => c === i.code),
    ) ||
    form.lines.some((l) => {
      const rate = typeof l.vatRate === 'string' ? l.vatRate.trim() : '';
      return rate === '' || rate.length > 20;
    }) ||
    check.data === undefined;
  const bad = (field: string) => issues.some((i) => i.field === field);
  // The error of each of the two late-sale fields sits under it and is linked to it, and a field shows only its own (#3535).
  const saleDateIssue = issues.find((i) => i.field === 'saleDate');
  const lateReasonIssue = issues.find((i) => i.field === 'lateReason');
  const setBuyer = (patch: Partial<FormState['buyer']>) => setForm((s) => ({ ...s, buyerAi: false, buyer: { ...s.buyer, ...patch } }));
  // An edit makes the line the person's own: it loses the coworker's mark.
  const setLine = (index: number, patch: Partial<LineState>) => setForm((s) => ({ ...s, lines: s.lines.map((l, i) => (i === index ? { ...l, ai: null, ...patch } : l)) }));
  const id = 'sales-invoice';
  const buyer = form.buyer;
  const selectedSeries = series.find((s) => s.id === form.seriesId);
  const selectedSeriesKind = seriesKindOf(selectedSeries?.symbol);
  const missingCashSeries = quickRetail && series.length > 0 && !defaultCashRegisterSeries(series);
  return (
    <Card className="accounting-panel-reveal mb-6 block p-4" aria-label={t('formTitle')} data-testid="invoice-form">
      <h2 className="text-base font-medium text-foreground">{form.draftId ? t('editTitle') : t('newTitle')}</h2>
      {quickRetail && (
        <Alert className="mt-2" data-testid="invoice-quick-retail-banner">
          <AlertDescription className="text-xs">
            <p>{t('ai.quickRetailBanner')}</p>
            {missingCashSeries && <p className="mt-1 text-subtle-foreground" data-testid="invoice-quick-retail-no-cash-series">{t('quickRetailNoCashSeries')}</p>}
          </AlertDescription>
        </Alert>
      )}
      {handoffPrefill?.active && (
        <p className="mt-1 text-xs text-muted-foreground" data-testid="invoice-acceptance-prefill-note">
          {handoffPrefill.sourceKind === 'projects_time'
            ? handoffPrefill.reference
              ? t('timeHandoffPrefillNote', { reference: handoffPrefill.reference })
              : t('timeHandoffPrefillNoteNoRef')
            : handoffPrefill.reference
              ? t('acceptancePrefillNote', { reference: handoffPrefill.reference })
              : t('acceptancePrefillNoteNoRef')}
        </p>
      )}
      {form.correction && <div className="mt-2"><CorrectionBanner correction={form.correction} originalNumber={originalNumber} /></div>}
      <div className={cn('mt-3 grid gap-3 sm:grid-cols-2', isInternational ? 'lg:grid-cols-2' : 'lg:grid-cols-4')}>
        <div className="space-y-1">
          <Label htmlFor={`${id}-date`}>{t('date')}</Label>
          <DateInput id={`${id}-date`} value={form.date} max={vietnamToday()} aria-invalid={bad('date')} onChange={(date) => setForm((s) => ({ ...s, date }))} />
        </div>
        {!isInternational && (
          <div className="space-y-1">
            <Label htmlFor={`${id}-sale-date`}>{t('saleDate')}</Label>
            <DateInput {...fieldControl(`${id}-sale-date`, { hint: true, error: saleDateIssue !== undefined })} value={form.saleDate} max={form.date} onChange={(saleDate) => setForm((s) => ({ ...s, saleDate }))} />
            <p id={fieldHintId(`${id}-sale-date`)} className="text-xs text-subtle-foreground">
              {t('saleDateHint')}
            </p>
            <FieldError id={`${id}-sale-date`}>{saleDateIssue ? t(`issues.${saleDateIssue.code satisfies DraftIssueCode}`, { line: '' }) : null}</FieldError>
          </div>
        )}
        {!isInternational && (
          <div className="space-y-1">
            <Label htmlFor={`${id}-series`}>{t('series')}</Label>
            <NativeSelect id={`${id}-series`} value={form.seriesId} aria-invalid={bad('series')} onChange={(e) => setForm((s) => ({ ...s, seriesId: e.target.value }))}>
              <NativeSelectOption value="">{t('seriesChoose')}</NativeSelectOption>
              {series.map((s) => {
                const kind = seriesKindOf(s.symbol);
                return (
                  <NativeSelectOption key={s.id} value={s.id}>
                    {s.templateNo}/{s.symbol}
                    {kind ? ` (${tSeries(`kinds.${kind}`)})` : ''}
                    {s.description ? ` ${s.description}` : ''}
                  </NativeSelectOption>
                );
              })}
            </NativeSelect>
            {selectedSeriesKind && (
              <div className="pt-1">
                <EInvoiceSeriesBadge kind={selectedSeriesKind} dataTestId="invoice-form-series-badge" />
              </div>
            )}
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor={`${id}-kind`}>{t('buyerKind')}</Label>
          <NativeSelect id={`${id}-kind`} value={buyer.kind} onChange={(e) => setBuyer({ kind: e.target.value as BuyerKind })}>
            {BUYER_KINDS.map((k) => (
              <NativeSelectOption key={k} value={k}>
                {t(`kinds.${k}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>
      {!isInternational && selectedSeriesKind === 'non_coded' && (
        <Alert className="mt-3" data-testid="invoice-non-coded-notice">
          <AlertDescription className="text-xs">{tSeries('circular94Notice')}</AlertDescription>
        </Alert>
      )}
      {!isInternational && selectedSeriesKind === 'cash_register' && (
        <Alert className="mt-3" data-testid="invoice-cash-register-notice">
          <AlertDescription className="text-xs">{tSeries('circular91CashRegisterNotice')}</AlertDescription>
        </Alert>
      )}
      {!isInternational && check.data?.lateSale && <LateSaleNotice id={id} reason={form.lateReason} error={lateReasonIssue ? t(`issues.${lateReasonIssue.code satisfies DraftIssueCode}`, { line: '' }) : null} onChange={(lateReason) => setForm((s) => ({ ...s, lateReason }))} />}
      <PreviousInvoice
        date={form.saleDate || form.date}
        legalEntityId={legalEntityId}
        currency={form.currency}
        onPicked={setSourceInvoice}
        onCopy={(invoice) => {
          // The counts come from the form as it is now; the form itself changes through the updater, so a proposal that lands in the same tick is not overwritten.
          const replaceBuyerOf = copiedBuyer.current;
          const done = applyPrevious(form, invoice, replaceBuyerOf, locale);
          copiedBuyer.current = invoice.buyer.partyId;
          setForm((s) => applyPrevious(s, invoice, replaceBuyerOf, locale).state);
          return { added: done.added, rateChanged: done.rateChanged };
        }}
      />
      <CrmSource onAdd={(sentence) => setAiText((text) => appendSource(text, sentence, EINVOICE_SUGGEST_TEXT_MAX))} />
      <CoworkerBox date={form.date} room={EINVOICE_DRAFT_MAX_LINES - form.lines.filter((l) => !isBlankLine(l)).length} legalEntityId={legalEntityId} draftCurrency={form.currency} invoiceSource={sourceInvoice} buyerPartyId={form.buyer.kind !== 'consumer' ? form.buyer.partyId : null} text={aiText} onText={setAiText} onProposal={(proposal) => setForm((s) => applySuggestion(s, proposal, locale))} isInternational={isInternational} />
      {form.buyerAi && (
        <p className="mt-3 text-xs text-subtle-foreground" data-testid="invoice-buyer-ai">
          <Badge variant="proposal">{t('ai.badge')}</Badge> <span className="ml-1">{t('ai.buyerNote')}</span>
        </p>
      )}
      {buyer.kind !== 'consumer' && (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${id}-tax`}>{isInternational ? t('intl.taxCode') : t('taxCode')}</Label>
            <Input id={`${id}-tax`} value={buyer.taxCode} maxLength={20} inputMode={isInternational ? 'text' : 'numeric'} aria-invalid={bad('buyer.taxCode')} onChange={(e) => setBuyer({ taxCode: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-name`}>{t('buyerName')}</Label>
            <Input id={`${id}-name`} value={buyer.name} maxLength={400} aria-invalid={bad('buyer.name')} onChange={(e) => setBuyer({ name: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-address`}>{t('address')}</Label>
            <Input id={`${id}-address`} value={buyer.address} maxLength={500} aria-invalid={bad('buyer.address')} onChange={(e) => setBuyer({ address: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-email`}>{t('email')}</Label>
            <Input id={`${id}-email`} type="email" value={buyer.email} maxLength={254} aria-invalid={bad('buyer.email')} onChange={(e) => setBuyer({ email: e.target.value })} />
          </div>
          {/* An individual may give a personal ID number, a passport number or a budget unit code instead of a tax code (#3678): optional, one at a time. */}
          {!isInternational && buyer.kind === 'individual' && (
            <div className="space-y-1 sm:col-span-2" data-testid="invoice-buyer-identity">
              <Label htmlFor={`${id}-identity`}>{t('identityLabel')}</Label>
              <div className="flex flex-wrap gap-2">
                <NativeSelect aria-label={t('identityKind')} className="w-52" value={buyer.identityKind} onChange={(e) => setBuyer({ identityKind: e.target.value as BuyerIdentityKind | '', ...(e.target.value === '' ? { identity: '' } : {}), ...(e.target.value !== 'passport' ? { nationality: '' } : {}) })}>
                  <NativeSelectOption value="">{t('identityNone')}</NativeSelectOption>
                  {BUYER_IDENTITY_KINDS.map((k) => (
                    <NativeSelectOption key={k} value={k}>
                      {t(`identityKinds.${k}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {buyer.identityKind !== '' && <Input id={`${id}-identity`} className="max-w-xs" value={buyer.identity} maxLength={20} autoComplete="off" aria-invalid={bad('buyer.identity')} onChange={(e) => setBuyer({ identity: e.target.value })} />}
              </div>
              {/* A passport carries the buyer's nationality (Decree 254 Appendix point 4.b, #3709): required with it. */}
              {buyer.identityKind === 'passport' && (
                <div className="space-y-1" data-testid="invoice-buyer-nationality">
                  <Label htmlFor={`${id}-nationality`}>{t('nationalityLabel')}</Label>
                  <Input id={`${id}-nationality`} className="max-w-24 uppercase" value={buyer.nationality} maxLength={2} autoComplete="off" aria-invalid={bad('buyer.nationality')} onChange={(e) => setBuyer({ nationality: e.target.value.toUpperCase() })} />
                  <p className="text-xs text-subtle-foreground">{t('nationalityHint')}</p>
                </div>
              )}
              <p className="text-xs text-subtle-foreground">{t('identityHint')}</p>
            </div>
          )}
        </div>
      )}
      {buyer.kind === 'consumer' && <p className="mt-3 text-xs text-subtle-foreground">{isInternational ? t('intl.consumerHint') : t('consumerHint')}</p>}

      <div className="mt-4 space-y-2">
        <h3 className="text-sm font-medium text-foreground">{t('lines')}</h3>
        {isInternational && (
          <datalist id={`${id}-intl-tax-rates`}>
            {INTL_TAX_RATES.map((r) => (
              <option key={r} value={r}>
                {r === 'KCT' ? t('vatExempt') : r}
              </option>
            ))}
          </datalist>
        )}
        {form.lines.map((line, index) => {
          const at = (key: string) => `lines.${index + 1}.${key}`;
          const computed = check.data?.lines[index];
          return (
            <div key={index}>
            <div className={`grid items-end gap-2 sm:grid-cols-[2fr_0.6fr_0.8fr_1fr_0.8fr_1fr_auto]${line.ai !== null ? ' rounded-md border border-dashed border-proposal/60 p-2' : ''}`} data-testid="invoice-line">
              <div className="space-y-1">
                <Label htmlFor={`${id}-d${index}`} className={index === 0 ? undefined : 'sm:sr-only'}>
                  {t('description')}
                </Label>
                <Input id={`${id}-d${index}`} value={line.description} maxLength={500} aria-invalid={bad(at('description'))} onChange={(e) => setLine(index, { description: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${id}-u${index}`} className={index === 0 ? undefined : 'sm:sr-only'}>
                  {t('unit')}
                </Label>
                <Input id={`${id}-u${index}`} value={line.unit} maxLength={50} onChange={(e) => setLine(index, { unit: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${id}-q${index}`} className={index === 0 ? undefined : 'sm:sr-only'}>
                  {t('quantity')}
                </Label>
                <DecimalInput id={`${id}-q${index}`} value={line.quantity} aria-invalid={bad(at('quantity'))} onChange={(quantity) => setLine(index, { quantity })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${id}-p${index}`} className={index === 0 ? undefined : 'sm:sr-only'}>
                  {t('unitPrice')}
                </Label>
                <DecimalInput id={`${id}-p${index}`} value={line.unitPrice} signed={form.correction?.kind === 'adjustment'} aria-invalid={bad(at('unitPrice'))} onChange={(unitPrice) => setLine(index, { unitPrice })} />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${id}-v${index}`} className={index === 0 ? undefined : 'sm:sr-only'}>
                  {isInternational ? t('intl.taxRate') : t('vatRate')}
                </Label>
                {isInternational ? (
                  <Input
                    id={`${id}-v${index}`}
                    list={`${id}-intl-tax-rates`}
                    // A draft made by a recurring schedule stores a rate outside the Vietnam list as KHAC:<ratio>%.
                    value={(line.vatRate ?? '').replace(/^KHAC:(?=[\d.]+%$)/, '')}
                    maxLength={20}
                    placeholder="0%"
                    aria-invalid={bad(at('vatRate'))}
                    onChange={(e) => setLine(index, { vatRate: e.target.value })}
                    data-testid={`invoice-line-tax-rate-${index}`}
                  />
                ) : (
                  <NativeSelect id={`${id}-v${index}`} value={line.vatRate ?? ''} aria-invalid={bad(at('vatRate'))} onChange={(e) => setLine(index, { vatRate: e.target.value })}>
                    {vatRateOptionsFor(line.vatRate, false).map((r) => (
                      <NativeSelectOption key={r} value={r}>
                        {r === 'KCT' ? t('vatExempt') : r === 'KKKNT' ? t('vatUndeclared') : r.startsWith('KHAC:') ? t('vatOtherWithRate', { rate: r.slice(5) }) : r}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </div>
              <p className="pb-2 text-right text-sm tabular-nums" aria-label={t('lineAmount')} data-testid="invoice-line-amount">
                {computed ? formatDraftMoney(computed.amount) : ''}
              </p>
              <Button variant="ghost" size="sm" className="min-h-11 min-w-11" disabled={form.lines.length === 1} onClick={() => setForm((s) => ({ ...s, lines: s.lines.filter((_, i) => i !== index) }))} aria-label={t('removeLine', { n: String(index + 1) })}>
                {t('remove')}
              </Button>
            </div>
            {line.ai !== null && (
              <p className="mt-1 text-xs text-subtle-foreground" data-testid="invoice-line-ai">
                <Badge variant="proposal">{t('ai.badge')}</Badge> <span className="ml-1">{t(`ai.vatFrom.${line.ai}`)}</span>
              </p>
            )}
            </div>
          );
        })}
        <Button variant="outline" size="sm" className="min-h-11 min-w-11" disabled={form.lines.length >= EINVOICE_DRAFT_MAX_LINES} onClick={() => setForm((s) => ({ ...s, lines: [...s.lines, blankLine(isInternational)] }))} data-testid="invoice-add-line">
          {t('addLine')}
        </Button>
      </div>

      <dl className="mt-4 grid max-w-sm gap-1 text-sm" data-testid="invoice-totals">
        <div className="flex justify-between gap-4">
          <dt className="text-subtle-foreground">{t('subtotal')}</dt>
          <dd className="tabular-nums">{check.data ? formatDraftMoney(check.data.subtotal) : ''}</dd>
        </div>
        <div className="flex justify-between gap-4">
          <dt className="text-subtle-foreground">{isInternational ? t('intl.tax') : t('vat')}</dt>
          <dd className="tabular-nums">{check.data ? formatDraftMoney(check.data.vatAmount) : ''}</dd>
        </div>
        <div className="flex justify-between gap-4 font-medium">
          <dt>{t('total')}</dt>
          <dd className="tabular-nums" data-testid="invoice-total">
            {check.data ? formatDraftMoney(check.data.total) : ''}
          </dd>
        </div>
      </dl>
      <p className="mt-1 text-xs text-subtle-foreground">{t('computedHint')}</p>
      {isInternational && (
        <p className="mt-1 font-mono text-xs text-muted-foreground" data-testid="invoice-form-intl-coa-hint">
          {t('intl.formCoaHint')}
        </p>
      )}

      {checkPending && (
        <p className="mt-2 text-xs text-subtle-foreground" role="status" aria-live="polite" data-testid="invoice-check-pending">
          {t('checkPending')}
        </p>
      )}
      {issues.length > 0 && (
        <Alert className="mt-3" data-testid="invoice-issues">
          <AlertDescription>
            <p className="font-medium">{t('issuesTitle', { count: String(issues.length) })}</p>
            <ul className="mt-1 list-disc pl-5">
              {issues.map((issue, i) => {
                const line = /^lines\.(\d+)\./.exec(issue.field)?.[1] ?? '';
                const text =
                  isInternational && issue.code === 'LINE_VAT_RATE_INVALID'
                    ? t('intl.lineTaxRateInvalid', { line })
                    : t(`issues.${issue.code satisfies DraftIssueCode}`, { line });
                return <li key={`${issue.field}-${issue.code}-${i}`}>{text}</li>;
              })}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {check.error && <ErrorText>{errorMessage(check.error)}</ErrorText>}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button className="min-h-11 min-w-11" loading={save.isPending} disabled={unsaveable || checkPending} onClick={() => save.mutate()} data-testid="invoice-save">
          {t('save')}
        </Button>
        <Button className="min-h-11 min-w-11" variant="ghost" onClick={onClose}>
          {t('cancel')}
        </Button>
      </div>
      <p className="mt-3 text-xs text-subtle-foreground">{isInternational ? t('intl.notIssued') : t('notIssued')}</p>
    </Card>
  );
}

// What the form of an adjusting or a replacing invoice says about itself (#2504): which invoice it corrects, by which method, and why.
export function CorrectionBanner({ correction, originalNumber }: { correction: EInvoiceCorrection; originalNumber: string | null }) {
  const t = useTranslations('salesInvoices');
  const options = useQuery(orpc.einvoice.drafts.correctionOptions.queryOptions({ input: {} }));
  const label = options.data?.reasonCodes.find((c) => c.code === correction.reasonCode)?.label ?? correction.reasonCode;
  const number = originalNumber ?? '-';
  return (
    <Alert className="mb-3" data-testid="invoice-correction-banner">
      <AlertDescription>
        <p>{correction.kind === 'adjustment' ? t('correction.formAdjustment', { number }) : t('correction.formReplacement', { number })}</p>
        <p className="mt-1 text-xs">{t('correction.formReason', { label })}</p>
        <p className="mt-1 text-xs">{correction.rateBasis === 'correction_date' ? t('correction.formRateCorrectionDate') : t('correction.formRate')}</p>
      </AlertDescription>
    </Alert>
  );
}

// "Điều chỉnh" and "Thay thế" on an issued invoice (#2504). The method of an earlier correction is kept, the reason is one of Appendix XVII's (the list is empty until it is entered, and the
// panel says so), the signed agreement is attached when the buyer is a business or may be one (the shared rule, kernel-contract einvoice-agreement.ts, #5266). It makes a draft: issuing it is the same request and approval as any invoice. There is no cancel.
export function CorrectionAction({ draft, onStarted, openWith = null }: { draft: EInvoiceDraftSummary; onStarted: (draftId: string) => void; openWith?: EInvoiceCorrectionKind | null }) {
  const t = useTranslations('salesInvoices');
  const id = useId();
  const isCashRegister = (draft.seriesKind ?? seriesKindOf(draft.seriesSymbol)) === 'cash_register';
  const options = useQuery(orpc.einvoice.drafts.correctionOptions.queryOptions({ input: {} }));
  const [kind, setKind] = useState<EInvoiceCorrectionKind | null>(isCashRegister && openWith === 'adjustment' ? null : openWith);
  const [reason, setReason] = useState('');
  // The coworker's proposal of the reason code (#3690): the person describes the error, the select is filled with the code proposed and the why is shown as the coworker's; nothing is saved until the
  // correction is started. Once an answer says the model is off or the AI budget is spent, the button stays off.
  const [errorNote, setErrorNote] = useState('');
  const [reasonAi, setReasonAi] = useState<EInvoiceReasonSuggested['ai'] | null>(null);
  const [reasonWhy, setReasonWhy] = useState<string | null>(null);
  // An answer is for the question it was asked: what the person does meanwhile (picks a reason, edits the note, closes the panel) moves the ticket on, and a late answer is dropped.
  const ticket = useRef(0);
  const suggest = useMutation({
    mutationFn: (variables: { method: EInvoiceCorrectionKind; ticket: number }) => client.einvoice.drafts.suggestReason({ originalDraftId: draft.id, kind: variables.method, note: errorNote.trim() }),
    onMutate: () => setReasonWhy(null),
    onSuccess: (proposal, variables) => {
      if (variables.ticket !== ticket.current) return;
      setReasonAi(proposal.ai);
      // The code is one of the list the select holds; anything else fills nothing.
      const fill = reasonFill(proposal, options.data?.reasonCodes ?? []);
      setReasonWhy(fill?.why ?? null);
      if (fill) setReason(fill.code);
    },
  });
  const [file, setFile] = useState<File | null>(null);
  // What the correction is about decides the VAT rate (#3709): the code proposes the basis for it, the coworker may explain it, and the person confirms before the draft is made.
  const [nature, setNature] = useState<EInvoiceRateNature | ''>('');
  const [rateConfirmed, setRateConfirmed] = useState(false);
  const rate = useQuery({ ...orpc.einvoice.drafts.correctionRate.queryOptions({ input: { originalDraftId: draft.id, nature: nature === '' ? 'no_amount_change' : nature } }), enabled: kind !== null && nature !== '' });
  const proposal = nature !== '' && rate.data?.nature === nature ? rate.data : null;
  // Whether the buyer's signed agreement is required (Circular 91 Art. 10(1)(b), #5266): the one rule of the contract, fed by the invoice and by two answers of the person. An individual with a tax code
  // may be a business household or a sole trader, so the screen asks for the agreement until the person says the buyer is not a business; a platform sale is attested, never guessed.
  const [notBusiness, setNotBusiness] = useState(false);
  const [platformSale, setPlatformSale] = useState(false);
  const personWithTaxCode = draft.buyerKind === 'individual' && draft.buyerHasTaxCode;
  const buyerIsBusiness = personWithTaxCode && notBusiness ? false : null;
  const needsAgreement = agreementRequirement({ buyerKind: draft.buyerKind, buyerHasTaxCode: draft.buyerHasTaxCode, buyerIsBusiness, platformSale }).needed;
  // The attestation is offered only where the agreement would otherwise be asked.
  const platformOffered = agreementRequirement({ buyerKind: draft.buyerKind, buyerHasTaxCode: draft.buyerHasTaxCode, buyerIsBusiness, platformSale: false }).needed;
  const reasons = options.data?.reasonCodes ?? [];
  const start = useMutation({
    mutationFn: async (method: EInvoiceCorrectionKind) => {
      if (nature === '' || proposal === null) throw new ClientError('salesInvoices.correction.rateError', (tr) => tr('salesInvoices.correction.rateError'));
      // The invoice belongs to the organization on screen when the person pressed the button: if it changed while the agreement was uploading, nothing is started (the file is the first
      // organization's, the draft would be made in the second).
      const org = getCurrentOrg();
      // A file picked and then hidden (the person attested a platform sale, or said the buyer is no business) is not uploaded.
      const agreementFileId = needsAgreement && file ? await uploadAgreement(file) : null;
      if (getCurrentOrg() !== org) throw new ClientError('salesInvoices.correction.orgChanged', (tr) => tr('salesInvoices.correction.orgChanged'));
      return client.einvoice.drafts.startCorrection({ originalDraftId: draft.id, kind: method, reasonCode: reason, agreementFileId, buyerIsBusiness, platformSale: platformSale && platformOffered, rateNature: nature, rateBasis: proposal.basis });
    },
    onSuccess: async (made) => {
      await refresh();
      setKind(null);
      setFile(null);
      setNotBusiness(false);
      setPlatformSale(false);
      setNature('');
      setRateConfirmed(false);
      ticket.current += 1;
      setErrorNote('');
      setReasonAi(null);
      setReasonWhy(null);
      onStarted(made.id);
    },
  });
  // Nothing corrects an invoice that was replaced, nor an adjusting invoice (it is corrected through the invoice it adjusts).
  if (draft.replaced || draft.correction?.kind === 'adjustment') return null;
  const allowedMethods: EInvoiceCorrectionKind[] = isCashRegister ? ['replacement'] : ['adjustment', 'replacement'];
  const methods: EInvoiceCorrectionKind[] = draft.correctedBy ? allowedMethods.filter((m) => m === draft.correctedBy) : allowedMethods;
  if (methods.length === 0) return null;
  const number = draft.issuedNumber ?? '-';
  return (
    <div className="mt-2" data-testid="invoice-correction">
      {kind === null ? (
        <>
          <span className="flex flex-wrap gap-1">
            {methods.map((m) => (
              <Button key={m} variant="outline" size="sm" className="min-h-11 md:min-h-8" onClick={() => setKind(m)} data-testid={`invoice-correct-${m}`}>
                {m === 'adjustment' ? t('correction.adjust') : t('correction.replace')}
              </Button>
            ))}
          </span>
          {isCashRegister && (
            <p className="mt-1 text-xs text-subtle-foreground" data-testid="invoice-correction-cash-register-note">
              {t('correction.cashRegisterReplaceOnly')}
            </p>
          )}
        </>
      ) : (
        <Card className="accounting-panel-reveal block p-3" data-testid="invoice-correction-panel">
          <p className="text-sm font-medium">{kind === 'adjustment' ? t('correction.panelAdjust', { number }) : t('correction.panelReplace', { number })}</p>
          {isCashRegister && (
            <p className="mt-1 text-xs text-subtle-foreground" data-testid="invoice-correction-cash-register-note">
              {t('correction.cashRegisterReplaceOnly')}
            </p>
          )}
          {draft.correctedBy && <p className="mt-1 text-xs text-subtle-foreground">{t('correction.methodKept', { method: draft.correctedBy === 'adjustment' ? t('correction.methodAdjustment') : t('correction.methodReplacement') })}</p>}
          {options.error ? (
            <div className="mt-2" data-testid="invoice-correction-options-error">
              <ErrorText>{errorMessage(options.error)}</ErrorText>
              <p className="text-xs text-subtle-foreground">{t('correction.optionsRetryHint')}</p>
              <Button className="mt-1 max-md:min-h-11" size="sm" variant="outline" loading={options.isFetching} onClick={() => void options.refetch()} data-testid="invoice-correction-options-retry">
                {t('correction.optionsRetry')}
              </Button>
            </div>
          ) : options.data && reasons.length === 0 ? (
            <p className="mt-2 text-xs text-warning" data-testid="invoice-correction-no-reasons">{t('correction.reasonEmpty')}</p>
          ) : (
            <div className="mt-2">
              <Label htmlFor={`${id}-reason`}>{t('correction.reason')}</Label>
              <NativeSelect
                id={`${id}-reason`}
                value={reason}
                onChange={(e) => {
                  ticket.current += 1;
                  setReasonWhy(null);
                  setReason(e.target.value);
                }}
                data-testid="invoice-correction-reason"
              >
                <NativeSelectOption value="">{t('correction.reasonPick')}</NativeSelectOption>
                {reasons.map((r) => (
                  <NativeSelectOption key={r.code} value={r.code}>
                    {r.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {/* "Gợi ý lý do" (#3690): the person says what is wrong and the coworker proposes a code of the list; the person can change it. */}
              <div className="mt-2 space-y-1" data-testid="invoice-correction-reason-ai">
                <Label htmlFor={`${id}-error-note`}>{t('correction.reasonNote')}</Label>
                <Textarea id={`${id}-error-note`} rows={2} maxLength={600} value={errorNote}
                  placeholder={t('correction.reasonNotePlaceholder')}
                  onChange={(e) => {
                    ticket.current += 1;
                    setReasonWhy(null);
                    setErrorNote(e.target.value);
                  }}
                  data-testid="invoice-correction-error-note"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="max-md:min-h-11"
                    loading={suggest.isPending}
                    disabled={reasonButtonOff({ note: errorNote, pending: suggest.isPending, last: reasonAi })}
                    onClick={() => suggest.mutate({ method: kind, ticket: ticket.current })}
                    data-testid="invoice-correction-reason-suggest"
                  >
                    {t('correction.reasonSuggest')}
                  </Button>
                  {reasonAi !== null && reasonAi !== 'used' && (
                    <p className="text-xs text-subtle-foreground" role="status" aria-live="polite" data-testid="invoice-correction-reason-state" data-state={reasonAi}>
                      {t(`correction.reasonState.${reasonAi}`)}
                    </p>
                  )}
                </div>
                {reasonWhy !== null && (
                  <p className="text-xs text-foreground" role="status" aria-live="polite" data-testid="invoice-correction-reason-why">
                    {t('ai.reasonWhy', { why: reasonWhy })}
                  </p>
                )}
                {suggest.error && <ErrorText>{errorMessage(suggest.error)}</ErrorText>}
              </div>
            </div>
          )}
          <div className="mt-2">
            {personWithTaxCode && (
              <label className="mb-2 flex min-h-11 items-center gap-2 text-xs" data-testid="invoice-correction-not-business-row">
                <Checkbox checked={notBusiness} onCheckedChange={(on) => setNotBusiness(on === true)} data-testid="invoice-correction-not-business" />
                <span>{t('correction.buyerNotBusiness')}</span>
              </label>
            )}
            {platformOffered && (
              <label className="mb-2 flex min-h-11 items-center gap-2 text-xs" data-testid="invoice-correction-platform-row">
                <Checkbox checked={platformSale} onCheckedChange={(on) => setPlatformSale(on === true)} data-testid="invoice-correction-platform" />
                <span>{t('correction.platformSale')}</span>
              </label>
            )}
            {needsAgreement ? (
              <>
                <Label htmlFor={`${id}-file`}>{t('correction.agreement')}</Label>
                <Input id={`${id}-file`} type="file" accept="application/pdf,image/jpeg,image/png,image/webp" onChange={(e) => setFile(e.target.files?.[0] ?? null)} data-testid="invoice-correction-file" />
                <p className="mt-1 text-xs text-subtle-foreground">{personWithTaxCode ? t('correction.agreementHintUnclear') : t('correction.agreementHint')}</p>
              </>
            ) : platformSale ? (
              <p className="text-xs text-subtle-foreground" data-testid="invoice-correction-platform-none">{t('correction.agreementNonePlatform')}</p>
            ) : (
              <p className="text-xs text-subtle-foreground">{t('correction.agreementNone')}</p>
            )}
          </div>
          <div className="mt-2" data-testid="invoice-correction-rate">
            <Label htmlFor={`${id}-nature`}>{t('correction.rateNature')}</Label>
            <NativeSelect
              id={`${id}-nature`}
              value={nature}
              onChange={(e) => {
                setNature(e.target.value as EInvoiceRateNature | '');
                setRateConfirmed(false);
              }}
              data-testid="invoice-correction-nature"
            >
              <NativeSelectOption value="">{t('correction.rateNaturePick')}</NativeSelectOption>
              {EINVOICE_RATE_NATURES.map((n) => (
                <NativeSelectOption key={n} value={n}>
                  {t(`correction.rateNatures.${n}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {nature !== '' && rate.isLoading && <p className="mt-1 text-xs text-subtle-foreground">{t('correction.rateLoading')}</p>}
            {nature !== '' && rate.error && <ErrorText>{t('correction.rateError')}</ErrorText>}
            {proposal && (
              <div className="mt-2 rounded-md border border-border p-2 text-xs" data-testid="invoice-correction-rate-proposal">
                <p className="font-medium">{t('correction.rateProposal')}</p>
                <p className="mt-1">{proposal.changes.length === 0 ? t('correction.rateKept') : proposal.changes.map((c) => t('correction.rateChange', { from: c.from, to: c.to })).join('; ')}</p>
                <p className="mt-1 text-subtle-foreground">{proposal.basis === 'correction_date' ? t('correction.rateByCorrectionDate', { date: proposal.correctionDate }) : t('correction.rateByOriginal', { date: proposal.originalDate })}</p>
                {/* The reason the code wrote: always there, with or without the coworker. */}
                <p className="mt-1" data-testid="invoice-correction-rate-reason">{proposal.reason}</p>
                {proposal.explanation && (
                  <p className="mt-1 text-subtle-foreground" data-testid="invoice-correction-rate-explanation">
                    <span className="font-medium">{t('ai.rateCoworker')}: </span>
                    {proposal.explanation}
                  </p>
                )}
                {proposal.precedentNote && <p className="mt-1 text-subtle-foreground" data-testid="invoice-correction-rate-precedent">{proposal.precedentNote}</p>}
                <label className="mt-2 flex min-h-11 items-center gap-2">
                  <Checkbox checked={rateConfirmed} onCheckedChange={(on) => setRateConfirmed(on === true)} data-testid="invoice-correction-rate-confirm" />
                  <span>{t('correction.rateConfirm')}</span>
                </label>
              </div>
            )}
          </div>
          {start.error && <ErrorText>{errorMessage(start.error)}</ErrorText>}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" className="min-h-11 md:min-h-8" loading={start.isPending} disabled={reason === '' || (needsAgreement && file === null) || proposal === null || !rateConfirmed} onClick={() => start.mutate(kind)} data-testid="invoice-correction-start">
              {t('correction.start')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              onClick={() => {
                // Closing forgets the agreement picked: a reopened panel shows an empty picker, so nothing hidden is uploaded.
                setKind(null);
                setFile(null);
                setNotBusiness(false);
                setPlatformSale(false);
                setNature('');
                setRateConfirmed(false);
                ticket.current += 1;
                setReason('');
                setErrorNote('');
                setReasonAi(null);
                setReasonWhy(null);
              }}
            >
              {t('correction.cancel')}
            </Button>
          </div>
          <p className="mt-2 text-xs text-subtle-foreground">{t('correction.noCancel')}</p>
        </Card>
      )}
    </div>
  );
}

const NOTICE_FIELD_KEY = { buyer_name: 'notice.fieldBuyerName', buyer_address: 'notice.fieldBuyerAddress', amount_in_words: 'notice.fieldAmountInWords' } as const;

function noticeMailStatusKey(status: EInvoiceNoticeMailStatus | null) {
  switch (status) {
    case 'queued':
    case 'sending':
      return 'notice.mailQueued' as const;
    case 'sent':
    case 'delivered':
      return 'notice.mailSent' as const;
    case 'suppressed':
      return 'notice.mailSuppressed' as const;
    case 'ambiguous':
      return 'notice.mailAmbiguous' as const;
    case 'failed':
    case 'bounced':
    case 'complained':
      return 'notice.mailFailed' as const;
    case null:
      return null;
  }
}

// One recorded error: the text of the notice to the buyer (built by code, reviewed by the person, queued through Ludy's mail queue on approval or ticked manually) and the two steps (#2504, #3697).
function NoticeCard({ notice, reference, draftId }: { notice: EInvoiceNotice; reference: EInvoiceNoticeList['reference']; draftId: string }) {
  const t = useTranslations('salesInvoices');
  const [copied, setCopied] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const sendOpenRef = useRef<HTMLButtonElement>(null);
  const confirmPanelRef = useRef<HTMLDivElement>(null);
  const confirmHeadingId = useId();
  const text = einvoiceNoticeText({ ...reference, field: notice.field, correctText: notice.correctText });
  const buyerEmail = reference.buyerEmail?.trim() ?? '';
  const subject = einvoiceNoticeSubject({ number: reference.number, symbol: reference.symbol });
  const mailStatusKey = noticeMailStatusKey(notice.buyerNoticeMailStatus);
  const mailInFlight = notice.buyerNoticeMailStatus === 'queued' || notice.buyerNoticeMailStatus === 'sending';
  const mailDelivered = notice.buyerNoticeMailStatus === 'sent' || notice.buyerNoticeMailStatus === 'delivered';
  const canSendEmail = notice.buyerNoticeState === 'todo' && buyerEmail !== '' && !mailInFlight && !mailDelivered;
  const tick = useMutation({
    mutationFn: (step: EInvoiceNoticeStep) => client.einvoice.drafts.noticeStep({ noticeId: notice.id, step }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.noticeList.key({ input: { draftId } }) }),
  });
  const sendMail = useMutation({
    mutationFn: () => client.einvoice.drafts.noticeSend({ noticeId: notice.id, approved: true, expectedHash: notice.reviewHash }),
    onSuccess: async () => {
      setConfirmOpen(false);
      await queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.noticeList.key({ input: { draftId } }) });
    },
  });
  const openConfirm = () => {
    sendMail.reset();
    setConfirmOpen(true);
    requestAnimationFrame(() => confirmPanelRef.current?.focus());
  };
  const closeConfirm = () => {
    setConfirmOpen(false);
    requestAnimationFrame(() => sendOpenRef.current?.focus());
  };
  const copy = () => {
    // The clipboard can be refused (an older app view); the text stays selectable in the box.
    void navigator.clipboard.writeText(text).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  return (
    <div className="mt-2 rounded-md border border-border p-3" data-testid="invoice-notice">
      <p className="text-sm font-medium">
        {t(NOTICE_FIELD_KEY[notice.field])}: {notice.correctText}
      </p>
      <Label htmlFor={`notice-${notice.id}`} className="mt-2 block text-xs">
        {t('notice.textLabel')}
      </Label>
      <Textarea id={`notice-${notice.id}`} readOnly rows={7} value={text} data-testid="invoice-notice-text" />
      <p className="mt-1 text-xs text-subtle-foreground">{buyerEmail ? t('notice.buyerEmail', { email: buyerEmail }) : t('notice.noEmail')}</p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={copy}>
          {copied ? t('notice.copied') : t('notice.copy')}
        </Button>
        {canSendEmail && !confirmOpen && (
          <Button ref={sendOpenRef} size="sm" className="max-md:min-h-11" onClick={openConfirm} data-testid="invoice-notice-send-open">
            {notice.buyerNoticeMailStatus ? t('notice.sendRetry') : t('notice.sendOpen')}
          </Button>
        )}
        {notice.buyerNoticeState === 'todo' && !mailStatusKey && !canSendEmail && (
          <span className="text-xs text-subtle-foreground">{t('notice.notSent')}</span>
        )}
      </div>
      {canSendEmail && confirmOpen && (
        <div
          ref={confirmPanelRef}
          tabIndex={-1}
          role="group"
          aria-labelledby={confirmHeadingId}
          // Escape closes it as the Close button does (#5257), and the key goes no further once it has.
          onKeyDown={(e) => {
            if (!closesNoticeConfirm(e.key, sendMail.isPending)) return;
            e.stopPropagation();
            closeConfirm();
          }}
          className="accounting-panel-reveal mt-2 space-y-2 rounded-md border border-border p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/50" data-testid="invoice-notice-send-confirm">
          <p id={confirmHeadingId} className="text-sm font-medium">{t('notice.sendConfirmTitle')}</p>
          <p className="text-xs text-subtle-foreground">{t('notice.sendSubject', { subject })}</p>
          <p className="text-xs text-subtle-foreground">{t('notice.sendConfirmNote', { email: buyerEmail })}</p>
          {sendMail.error && <ErrorText>{errorMessage(sendMail.error)}</ErrorText>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" className="max-md:min-h-11" loading={sendMail.isPending} onClick={() => sendMail.mutate()} data-testid="invoice-notice-send-confirm-button">
              {t('notice.sendConfirm')}
            </Button>
            <Button size="sm" variant="ghost" className="max-md:min-h-11" disabled={sendMail.isPending} onClick={closeConfirm}>
              {t('notice.close')}
            </Button>
          </div>
        </div>
      )}
      {mailStatusKey && (
        <p className="mt-2 text-xs text-subtle-foreground" role="status" aria-live="polite" data-testid="invoice-notice-mail-status">
          {t(mailStatusKey)}
        </p>
      )}
      <ul className="mt-3 space-y-2">
        <li className="flex flex-wrap items-center gap-2" data-testid="invoice-notice-step-buyer">
          {notice.buyerNoticeState === 'sent' ? (
            <span className="text-sm">{t('notice.stepBuyerDone')}</span>
          ) : (
            <>
              <span className="text-sm">{t('notice.stepBuyer')}</span>
              <Button size="sm" className="max-md:min-h-11" loading={tick.isPending} onClick={() => tick.mutate('buyer_notice')}>
                {t('notice.stepBuyerTick')}
              </Button>
            </>
          )}
        </li>
        <li className="flex flex-wrap items-center gap-2" data-testid="invoice-notice-step-form">
          {notice.formState === 'filed' ? (
            <span className="text-sm">{t('notice.stepFormDone')}</span>
          ) : (
            <>
              <span className="text-sm">{t('notice.stepForm')}</span>
              <Button size="sm" className="max-md:min-h-11" loading={tick.isPending} onClick={() => tick.mutate('tax_form')}>
                {t('notice.stepFormTick')}
              </Button>
            </>
          )}
        </li>
      </ul>
      <div className="mt-2 flex items-center gap-1.5">
        <p className="text-xs text-subtle-foreground">{t('notice.formNote')}</p>
        <InfoPopover label="04/SS-HĐĐT" side="top" align="start">
          {t('notice.formNoteInfo')}
        </InfoPopover>
      </div>
      {tick.error && <ErrorText>{errorMessage(tick.error)}</ErrorText>}
    </div>
  );
}

// "Sai sót không cần hóa đơn mới" on an issued invoice (#2504): an error only in the buyer's name or address or in the amount in words. No new invoice, no cancel: the person records the
// error and the text that is right, reads the notice the code built, sends it to the buyer themselves and ticks it, and ticks the form 04/SS-HĐĐT when it is filed.
export function NoticeAction({ draft, openWith = false }: { draft: EInvoiceDraftSummary; openWith?: boolean }) {
  const t = useTranslations('salesInvoices');
  const id = useId();
  const [open, setOpen] = useState(openWith);
  const [field, setField] = useState<EInvoiceNoticeField>('buyer_name');
  const [correctText, setCorrectText] = useState('');
  const list = useQuery({
    ...orpc.einvoice.drafts.noticeList.queryOptions({ input: { draftId: draft.id } }),
    enabled: open,
    refetchInterval: (query) => (query.state.data?.notices.some((n) => n.buyerNoticeMailStatus === 'queued' || n.buyerNoticeMailStatus === 'sending') ? 3000 : false),
  });
  const record = useMutation({
    mutationFn: (sent: string) => client.einvoice.drafts.noticeOpen({ draftId: draft.id, field, correctText: sent }),
    onSuccess: async (_data, sent) => {
      // Clear the box only when it still holds what was sent: text typed while the request ran stays.
      setCorrectText((now) => (now.trim() === sent ? '' : now));
      await queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.noticeList.key({ input: { draftId: draft.id } }) });
    },
  });
  if (!open) {
    return (
      <div className="mt-2">
        <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setOpen(true)} data-testid="invoice-notice-open">
          {t('notice.open')}
        </Button>
      </div>
    );
  }
  return (
    <Card className="accounting-panel-reveal mt-2 block p-3" data-testid="invoice-notice-panel">
      <div className="flex items-center gap-1.5">
        <p className="text-sm font-medium">{t('notice.title', { number: draft.issuedNumber ?? '-' })}</p>
        <InfoPopover label={t('notice.title', { number: draft.issuedNumber ?? '-' })} side="top" align="start">
          {t('notice.introInfo')}
        </InfoPopover>
      </div>
      <p className="mt-1 text-xs text-subtle-foreground">{t('notice.intro')}</p>
      {list.error && <ErrorText>{errorMessage(list.error)}</ErrorText>}
      {list.data && (list.data.notices.length === 0 ? <p className="mt-2 text-xs text-subtle-foreground">{t('notice.none')}</p> : list.data.notices.map((n) => <NoticeCard key={n.id} notice={n} reference={list.data.reference} draftId={draft.id} />))}
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`${id}-field`}>{t('notice.field')}</Label>
          <NativeSelect id={`${id}-field`} value={field} onChange={(e) => setField(e.target.value as EInvoiceNoticeField)} data-testid="invoice-notice-field">
            {EINVOICE_NOTICE_FIELDS.map((f) => (
              <NativeSelectOption key={f} value={f}>
                {t(NOTICE_FIELD_KEY[f])}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${id}-text`}>{t('notice.correctText')}</Label>
          <Input id={`${id}-text`} value={correctText} maxLength={500} onChange={(e) => setCorrectText(e.target.value)} data-testid="invoice-notice-text-input" />
        </div>
      </div>
      {record.error && <ErrorText>{errorMessage(record.error)}</ErrorText>}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" className="max-md:min-h-11" loading={record.isPending} disabled={correctText.trim() === ''} onClick={() => record.mutate(correctText.trim())} data-testid="invoice-notice-record">
          {t('notice.record')}
        </Button>
        <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setOpen(false)}>
          {t('notice.close')}
        </Button>
      </div>
    </Card>
  );
}

// The codes the draft's `errorCode` can hold, in words (never a provider's own text).
const DRAFT_ERRORS = [
  'PROVIDER_NOT_READY',
  'TAX_CODE_NEEDED',
  'SELLER_TAX_CODE_CHANGED',
  'SELLER_NAME_CHANGED',
  'DRAFT_MISMATCH',
  'CREDENTIALS',
  'PROVIDER_UNAVAILABLE',
  'STATUS_UNKNOWN',
  'REJECTED_INVALID_DATA',
  'REJECTED_SERIES_UNKNOWN',
  'REJECTED_BY_TAX_AUTHORITY',
  'REJECTED_BY_PROVIDER',
  'FILES_UNAVAILABLE',
] as const;
type DraftErrorCode = (typeof DRAFT_ERRORS)[number];
const isDraftError = (code: string): code is DraftErrorCode => (DRAFT_ERRORS as readonly string[]).includes(code);

// Deleting a draft cannot be taken back, so the button asks first, naming the buyer, the total and the date (#8169).
export function DraftDeleteAction({ draft, pending, isInternational = false, onDelete }: { draft: EInvoiceDraftSummary; pending: boolean; isInternational?: boolean | undefined; onDelete: () => void }) {
  const t = useTranslations('salesInvoices');
  const f = useFormat();
  const rowCurrency = draft.currency ?? (isInternational ? undefined : 'VND');
  return (
    <ConfirmDialog
      title={t('deleteConfirm.title', { total: rowCurrency ? f.money(draft.total, rowCurrency) : f.money(draft.total) })}
      description={t('deleteConfirm.description', { buyer: draft.buyerName ?? t('consumerName'), date: f.date(draft.date) })}
      confirm={t('deleteConfirm.yes')}
      cancel={t('deleteConfirm.keep')}
      destructive
      render={<Button variant="ghost" size="sm" className="min-h-11" loading={pending} data-testid="invoice-delete" />}
      onConfirm={onDelete}
    >
      {t('delete')}
    </ConfirmDialog>
  );
}

// Asking to issue a draft (ADR-0044 point 3): the request is made here and the approval is an owner's or an admin's, who may be the one asking when nobody else can
// approve (the one-person path). The approval needs a fresh second factor; where another person must approve, the request waits in the Inbox.
export function IssueAction({
  draft,
  canApprove,
  bookCurrency,
}: {
  draft: EInvoiceDraftSummary;
  canApprove: boolean;
  bookCurrency?: string | undefined;
}) {
  const t = useTranslations('salesInvoices');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug =
    slug === undefined
      ? true
      : !org.isPending && org.data !== undefined && (org.data.slug === undefined || org.data.slug === slug);
  const resolvedBookCurrency = orgMatchesSlug
    ? normalizeOrgCurrency(bookCurrency ?? org.data?.baseCurrency ?? orgCurrency)
    : 'VND';
  const issueCurrency = resolveSalesInvoiceCurrency(draft.currency, resolvedBookCurrency);
  const [requestKey] = useState(() => crypto.randomUUID());
  const [approveKey] = useState(() => crypto.randomUUID());
  const [proposalId, setProposalId] = useState<string | null>(null);
  const [notice, setNotice] = useState<'awaiting' | 'sent' | null>(null);
  const approve = useMutation({
    mutationFn: (id: string) => client.inbox.approve({ id, revision: 1, idempotencyKey: approveKey }),
    onSuccess: async () => {
      setNotice('sent');
      await refresh();
    },
    onError: (error) => {
      // Someone else has to approve (four-eyes, or not an approver): the request stays in the Inbox for them.
      const code = (error as { code?: string } | null)?.code;
      if (code === 'FOUR_EYES_REQUIRED' || code === 'NOT_ELIGIBLE') setNotice('awaiting');
    },
  });
  const request = useMutation({
    mutationFn: () => client.inbox.request({ command: 'finance.einvoice.issue', input: { draftId: draft.id }, idempotencyKey: requestKey }),
    onSuccess: (result) => {
      setProposalId(result.proposalId);
      if (canApprove) approve.mutate(result.proposalId);
      else setNotice('awaiting');
    },
  });
  const stepUp = approve.error !== null && isStepUpRequired(approve.error) && proposalId !== null;
  const busy = request.isPending || approve.isPending;
  return (
    <div className="mt-2" data-testid="invoice-issue">
      {notice === null && !stepUp && (
        <div className="inline-flex items-center gap-1.5">
          {/* An issued invoice cannot be edited or taken back, so the button asks first, naming the buyer and the total (#8169). */}
          <ConfirmDialog
            disabled={busy}
            title={t('issueConfirm.title', { total: f.money(draft.total, issueCurrency) })}
            description={t('issueConfirm.description', { buyer: draft.buyerName ?? t('consumerName'), date: f.date(draft.date) })}
            confirm={t('issueConfirm.yes')}
            cancel={t('issueConfirm.keep')}
            render={
              <Button
                size="sm"
                className="min-h-11 min-w-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
                loading={busy}
                data-testid="invoice-issue-button"
                title={t('issueHint')}
              />
            }
            onConfirm={() => (proposalId !== null && canApprove ? approve.mutate(proposalId) : request.mutate())}
          >
            {t('issue')}
          </ConfirmDialog>
          <InfoPopover label={t('issue')} side="top" align="start">
            {t('issueHintInfo')}
          </InfoPopover>
        </div>
      )}
      {stepUp && proposalId !== null && <StepUpPrompt action={t('issueStepUp', { total: f.money(draft.total, issueCurrency) })} onVerified={() => approve.mutate(proposalId)} onCancel={() => approve.reset()} />}
      {notice === 'awaiting' && <p role="status" aria-live="polite" className="text-xs text-subtle-foreground" data-testid="invoice-issue-awaiting">{t('issueAwaiting')}</p>}
      {notice === 'sent' && <p role="status" aria-live="polite" className="text-xs text-subtle-foreground" data-testid="invoice-issue-sent">{t('issueSent')}</p>}
      {request.error && <ErrorText>{errorMessage(request.error)}</ErrorText>}
      {approve.error && !stepUp && notice === null && <ErrorText>{errorMessage(approve.error)}</ErrorText>}
    </div>
  );
}

// The words of what stopped a draft, or null.
function DraftNote({ draft }: { draft: EInvoiceDraftSummary }) {
  const t = useTranslations('salesInvoices');
  if (draft.errorCode === null) return null;
  return (
    <p className="mt-1 text-xs text-warning" data-testid="invoice-error">
      {isDraftError(draft.errorCode) ? t(`draftErrors.${draft.errorCode}`) : t('draftErrors.UNKNOWN')}
    </p>
  );
}

// Stepped polling interval for in-flight e-invoice drafts: issued drafts awaiting original files only poll while
// errorCode is null, and polling backs off and stops after 20 ticks so deferred provider fetches never hammer the server.
export function einvoiceDraftsPollInterval(
  drafts: readonly Pick<EInvoiceDraftSummary, 'state' | 'evidenceStored' | 'errorCode'>[] | undefined,
  attempt: number,
): number | false {
  const hasInFlight =
    drafts?.some(
      (d) =>
        d.state === 'submitting' ||
        d.state === 'pending' ||
        (d.state === 'issued' && !d.evidenceStored && d.errorCode === null),
    ) ?? false;
  if (!hasInFlight) return false;
  if (attempt <= 5) return 3000;
  if (attempt <= 10) return 6000;
  if (attempt <= 15) return 15000;
  if (attempt <= 20) return 30000;
  return false;
}

function EodTransmissionBadge({ draft }: { draft: EInvoiceDraftSummary }) {
  const t = useTranslations('salesInvoices');
  const isCashRegister = (draft.seriesKind ?? seriesKindOf(draft.seriesSymbol)) === 'cash_register';
  if (draft.state !== 'issued' || !isCashRegister || draft.eodTransmissionState === 'not_applicable') return null;
  const overdue = isEInvoiceEodOverdue(draft);
  const variant =
    draft.eodTransmissionState === 'transmitted'
      ? 'success'
      : draft.eodTransmissionState === 'failed'
        ? 'destructive'
        : overdue
          ? 'warning'
          : 'secondary';
  const labelKey =
    draft.eodTransmissionState === 'transmitted'
      ? 'eod.transmitted'
      : draft.eodTransmissionState === 'failed'
        ? 'eod.failed'
        : 'eod.pending';
  return (
    <Badge
      variant={variant}
      className="accounting-status-badge ml-2"
      data-testid="invoice-eod-badge"
      data-eod-state={draft.eodTransmissionState}
      data-eod-overdue={overdue ? 'true' : 'false'}
    >
      {t(labelKey)}
    </Badge>
  );
}

function EodTransmissionAlert({ draft }: { draft: EInvoiceDraftSummary }) {
  const t = useTranslations('salesInvoices');
  const isCashRegister = (draft.seriesKind ?? seriesKindOf(draft.seriesSymbol)) === 'cash_register';
  if (draft.state !== 'issued' || !isCashRegister) return null;
  if (draft.eodTransmissionState === 'failed') {
    return (
      <p className="mt-1 text-xs text-warning" role="alert" data-testid="invoice-eod-alert">
        {t('eod.failedAlert')}
      </p>
    );
  }
  if (isEInvoiceEodOverdue(draft)) {
    return (
      <p className="mt-1 text-xs text-warning" role="alert" data-testid="invoice-eod-alert">
        {t('eod.overdueAlert')}
      </p>
    );
  }
  return null;
}

export function SalesInvoicesPage({ prefill }: { prefill?: SalesInvoiceHandoffSearch } = {}) {
  const t = useTranslations('salesInvoices');
  const tSeries = useTranslations('einvoiceSeries');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const { locale } = useLocaleSetting();
  const entity = useChosenEntity();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug =
    !org.isPending && org.data !== undefined && (org.data.slug === undefined || org.data.slug === slug);
  const isGlobalOrg = org.data?.slug === slug && isGlobalPack(org.data);
  const defaultCurrency = orgMatchesSlug
    ? normalizeOrgCurrency(org.data?.baseCurrency ?? orgCurrency)
    : 'VND';
  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {},
    }),
    enabled: isGlobalOrg && entity.ready,
  });
  const activeIntlRegime: InternationalAccountingRegime | null =
    isGlobalOrg && booksEffective.data && isInternationalRegime(booksEffective.data.regime)
      ? booksEffective.data.regime
      : null;
  const canWrite = org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member';
  const canSync = org.data?.role === 'owner' || org.data?.role === 'admin';
  // Owners and admins approve an issue (the one who asked too, when nobody else can); a member asks and an approver decides in the Inbox.
  const canApprove = canSync;
  const vnEinvoiceQueriesEnabled = !org.isPending && orgMatchesSlug && !isGlobalOrg;
  const status = useQuery({ ...orpc.einvoice.status.queryOptions(), enabled: vnEinvoiceQueriesEnabled });
  const seriesQuery = useQuery({ ...orpc.einvoice.series.list.queryOptions(), enabled: vnEinvoiceQueriesEnabled });
  // The Integrations section of Settings draws only where the deployment offers a provider or the sandbox, so the link to it does too (#3602).
  const providers = useQuery({ ...orpc.einvoice.providers.queryOptions(), enabled: vnEinvoiceQueriesEnabled });
  const collectionAvailable = vnEinvoiceQueriesEnabled && isPaymentCollectionConfigured();
  const collectionIntents = useQuery({
    ...orpc.paymentCollection.listIntents.queryOptions({ input: { limit: 100 } }),
    enabled: collectionAvailable,
  });
  const collectionIntentsComplete =
    collectionIntents.data !== undefined && collectionIntents.data.length < 100;
  const intentsByRef = useMemo(() => {
    const map = new Map<string, NonNullable<typeof collectionIntents.data>>();
    for (const intent of collectionIntents.data ?? []) {
      const bucket = map.get(intent.referenceId);
      if (bucket) bucket.push(intent);
      else map.set(intent.referenceId, [intent]);
    }
    return map;
  }, [collectionIntents.data]);
  // An invoice on its way (being sent, waiting for the tax authority, or issued with its original still to store and no error yet)
  // is looked at again with stepped backoff until it settles. Keyset-paginated via listPage (#8507).
  const pollAttemptsRef = useRef(0);
  const pollLastFetchCountRef = useRef(0);
  type DraftCursor = { invoiceDate: string; id: string };
  const drafts = useInfiniteQuery({
    ...orpc.einvoice.drafts.listPage.infiniteOptions({
      input: (before: DraftCursor | undefined) => ({
        legalEntityId: entity.legalEntityId,
        ...(before ? { before } : {}),
      }),
      initialPageParam: undefined as DraftCursor | undefined,
      getNextPageParam: (lastPage) => (lastPage.truncated && lastPage.nextCursor ? lastPage.nextCursor : undefined),
    }),
    enabled: entity.ready,
    refetchInterval: (query) => {
      const allLoaded = query.state.data?.pages.flatMap((p) => p.items);
      if (einvoiceDraftsPollInterval(allLoaded, 1) === false) {
        pollAttemptsRef.current = 0;
        pollLastFetchCountRef.current = 0;
        return false;
      }
      const fetchCount = query.state.dataUpdateCount + query.state.errorUpdateCount;
      if (fetchCount !== pollLastFetchCountRef.current) {
        pollLastFetchCountRef.current = fetchCount;
        pollAttemptsRef.current += 1;
      }
      return einvoiceDraftsPollInterval(allLoaded, pollAttemptsRef.current);
    },
  });
  const loadedDrafts = useMemo(() => {
    const pages = drafts.data?.pages;
    if (!pages) return [];
    const seen = new Set<string>();
    const out: EInvoiceDraftSummary[] = [];
    for (const page of pages) {
      for (const item of page.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          out.push(item);
        }
      }
    }
    return out;
  }, [drafts.data?.pages]);
  const lastDraftsPage = drafts.data?.pages[drafts.data.pages.length - 1];
  const isTruncated = Boolean(lastDraftsPage?.truncated);
  const [editing, setEditing] = useState<FormState | null>(null);
  const [editingMode, setEditingMode] = useState<'standard' | 'quick_retail'>('standard');
  const [prefillDismissedKey, setPrefillDismissedKey] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState('');
  const [filterState, setFilterState] = useState<string>('all');
  const [quickFilter, setQuickFilter] = useState<SalesInvoiceQuickFilter>('all');
  const [exportAnnouncement, setExportAnnouncement] = useState<string | null>(null);
  const deferredFilterQuery = useDeferredValue(filterQuery.trim().toLowerCase());
  const quickFilterCounts = useMemo(
    () => countSalesInvoiceQuickFilters(loadedDrafts),
    [loadedDrafts],
  );
  const filteredDrafts = useMemo(
    () =>
      filterSalesInvoices(loadedDrafts, {
        quickFilter,
        state: filterState,
        query: deferredFilterQuery,
        isGlobal: isGlobalOrg,
      }),
    [loadedDrafts, quickFilter, filterState, deferredFilterQuery, isGlobalOrg],
  );
  const summary = useMemo(
    () => summarizeSalesInvoices(filteredDrafts, { defaultCurrency }),
    [filteredDrafts, defaultCurrency],
  );
  const hasActiveFilter = filterQuery.trim().length > 0 || filterState !== 'all' || quickFilter !== 'all';
  const resetFilters = () => {
    setFilterQuery('');
    setFilterState('all');
    setQuickFilter('all');
    setExportAnnouncement(null);
  };
  useEffect(() => {
    setFilterQuery('');
    setFilterState('all');
    setQuickFilter('all');
    setExportAnnouncement(null);
  }, [slug, entity.legalEntityId]);
  useEffect(() => {
    setExportAnnouncement(null);
  }, [quickFilter, filterState, deferredFilterQuery, slug, entity.legalEntityId, loadedDrafts.length]);
  const sync = useMutation({ mutationFn: () => client.einvoice.series.sync({ legalEntityId: entity.legalEntityId ?? null, provider: 'sandbox' }), onSuccess: refresh });
  const remove = useMutation({
    mutationFn: (draftId: string) => client.einvoice.drafts.delete({ draftId }),
    onSuccess: async () => {
      await Promise.all([
        refresh(),
        queryClient.invalidateQueries({ queryKey: orpc.financeRecurringInvoices.key() }),
      ]);
    },
  });
  // The series of the entity on screen; an entity with none yet sees none (a series belongs to one entity).
  const series = (seriesQuery.data ?? []).filter((s) => entity.legalEntityId === undefined || s.legalEntityId === entity.legalEntityId);
  const defaultSeries = series.find((s) => s.isDefault) ?? series[0];

  const prefillDescription = prefill ? formatSalesInvoicePrefillDescription(prefill) : '';
  const prefillFingerprint = prefill
    ? [
        prefillDescription,
        prefill.quantity ?? '',
        prefill.unit ?? '',
        prefill.unitPrice ?? '',
        prefill.vatRate ?? '',
        prefill.buyerName ?? '',
        prefill.buyerTaxCode ?? '',
        prefill.partyId ?? '',
        prefill.sourceKind ?? '',
      ]
        .filter(Boolean)
        .join('|')
    : '';
  const activePrefillKey = prefillFingerprint ? `${slug}:${prefillFingerprint}` : null;
  const shouldLookupParty = Boolean(prefill?.partyId) && canWrite && editing === null && prefillDismissedKey !== activePrefillKey;
  const prefillCustomersQuery = useQuery({
    ...orpc.parties.pick.queryOptions({
      input: {
        all: true,
        ...(prefill?.partyId ? { include: [prefill.partyId] } : {}),
      },
    }),
    enabled: shouldLookupParty,
    retry: false,
  });
  const prefilledCustomer =
    prefill?.partyId && prefillCustomersQuery.data?.items
      ? (prefillCustomersQuery.data.items.find((c) => c.id.toLowerCase() === prefill.partyId?.toLowerCase()) ?? null)
      : null;
  const prefillActive =
    editing === null &&
    canWrite &&
    activePrefillKey !== null &&
    prefillDismissedKey !== activePrefillKey &&
    (isGlobalOrg || !seriesQuery.isPending) &&
    !(shouldLookupParty && prefillCustomersQuery.isPending);
  const basePrefillForm = prefillActive ? blankForm(defaultSeries?.id ?? '', isGlobalOrg) : null;
  const prefillBuyerName = prefill?.buyerName || prefilledCustomer?.name || '';
  const prefillBuyerTaxCode = prefill?.buyerTaxCode || prefilledCustomer?.taxCode || '';
  const hasPrefillBuyer = Boolean(prefilledCustomer || prefillBuyerName || prefillBuyerTaxCode);
  const activeForm: FormState | null =
    editing ??
    (basePrefillForm
      ? {
          ...basePrefillForm,
          ...(hasPrefillBuyer
            ? {
                buyer: {
                  ...basePrefillForm.buyer,
                  ...(prefilledCustomer ? { partyId: prefilledCustomer.id } : {}),
                  ...(prefillBuyerName ? { name: prefillBuyerName } : {}),
                  ...(prefillBuyerTaxCode ? { taxCode: prefillBuyerTaxCode } : {}),
                  ...(prefilledCustomer?.address ? { address: prefilledCustomer.address } : {}),
                  ...(prefilledCustomer?.email ? { email: prefilledCustomer.email } : {}),
                },
              }
            : {}),
          lines: [
            {
              ...blankLine(isGlobalOrg),
              description: prefillDescription,
              ...(prefill?.unit ? { unit: prefill.unit } : {}),
              ...(prefill?.quantity ? { quantity: showDecimal(prefill.quantity, locale) } : {}),
              ...(prefill?.unitPrice ? { unitPrice: showDecimal(prefill.unitPrice, locale) } : {}),
              ...(prefill?.vatRate ? { vatRate: prefill.vatRate } : {}),
            },
          ],
        }
      : null);
  const activeFormKey = editing
    ? (editing.draftId ?? (editingMode === 'quick_retail' ? 'quick-retail' : 'new'))
    : `prefill:${activePrefillKey}:${defaultSeries?.id ?? ''}:${prefilledCustomer?.id ?? ''}`;

  const openQuickRetail = () => {
    if (activePrefillKey) setPrefillDismissedKey(activePrefillKey);
    setEditingMode('quick_retail');
    setEditing(quickRetailForm(series));
  };

  const open = async (draftId: string | null) => {
    if (activePrefillKey) setPrefillDismissedKey(activePrefillKey);
    setEditingMode('standard');
    if (draftId === null) {
      setEditing(blankForm(defaultSeries?.id ?? '', isGlobalOrg));
      return;
    }
    setEditing(fromDraft(await client.einvoice.drafts.get({ draftId }), locale));
  };

  const stateLabelOf = (state: string) => {
    if (isGlobalOrg && state === 'pending') return t('intl.states.pending');
    return t(STATE_KEY[state as keyof typeof STATE_KEY] ?? 'states.failed');
  };

  const exportDisabled = filteredDrafts.length === 0 || org.isPending || !orgMatchesSlug;

  const handleExportCsv = () => {
    if (exportDisabled) return;
    const csv = buildSalesInvoicesCsv({
      rows: filteredDrafts,
      defaultCurrency,
      isGlobal: isGlobalOrg,
      isTruncated,
      labels: {
        headers: {
          date: t('csv.headers.date'),
          buyer: isGlobalOrg ? t('csv.headers.customer') : t('csv.headers.buyer'),
          buyerKind: isGlobalOrg ? t('csv.headers.customerKind') : t('csv.headers.buyerKind'),
          series: t('csv.headers.series'),
          seriesKind: t('csv.headers.seriesKind'),
          invoiceNumber: t('csv.headers.invoiceNumber'),
          total: t('csv.headers.total'),
          currency: t('csv.headers.currency'),
          status: t('csv.headers.status'),
          eodTransmission: t('csv.headers.eodTransmission'),
          issueCount: t('csv.headers.issueCount'),
          correction: t('csv.headers.correction'),
          notes: t('csv.headers.notes'),
        },
        consumerName: t('consumerName'),
        buyerKinds: {
          business: t('kinds.business'),
          individual: t('kinds.individual'),
          consumer: t('kinds.consumer'),
        },
        resolveStateLabel: stateLabelOf,
        resolveSeriesKindLabel: (kind, symbol) => {
          const resolved = kind ?? seriesKindOf(symbol);
          return resolved ? tSeries(`kinds.${resolved}`) : '';
        },
        resolveEodLabel: (row) => {
          const isCashRegister = (row.seriesKind ?? seriesKindOf(row.seriesSymbol)) === 'cash_register';
          if (row.state !== 'issued' || !isCashRegister || row.eodTransmissionState === 'not_applicable') {
            return '';
          }
          if (row.eodTransmissionState === 'transmitted') return t('eod.transmitted');
          if (row.eodTransmissionState === 'failed') return t('eod.failed');
          if (isEInvoiceEodOverdue(row)) return t('csv.eodOverdue');
          return t('eod.pending');
        },
        resolveErrorLabel: (code) => (isDraftError(code) ? t(`draftErrors.${code}`) : t('draftErrors.UNKNOWN')),
        corrections: {
          adjustment: t('correction.badgeAdjustment'),
          replacement: t('correction.badgeReplacement'),
        },
        replacedNote: t('csv.notesReplaced'),
        truncatedRowLabel: t('csv.truncatedRowLabel'),
        truncatedNotice: t('csv.truncatedNotice', {
          exported: filteredDrafts.length,
          loaded: loadedDrafts.length,
        }),
      },
    });
    const filename = salesInvoicesCsvFilename({
      todayIso: vietnamToday(),
      quickFilter,
      state: filterState,
      orgSlug: slug,
    });
    const exported = downloadSalesInvoicesCsv(filename, csv);
    if (exported) {
      setExportAnnouncement(
        isTruncated
          ? t('summary.exportedTruncated', { count: filteredDrafts.length })
          : t('summary.exported', { count: filteredDrafts.length }),
      );
    }
  };

  return (
    <PageCanvas>
      <PageHeader
        title={isGlobalOrg ? t('intl.title') : t('title')}
        subtitle={isGlobalOrg ? t('intl.subtitle') : t('subtitle')}
        info={isGlobalOrg ? t('intl.subtitleInfo') : t('subtitleInfo')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/$slug/sales-invoices/recurring"
              params={{ slug }}
              className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11 min-w-11')}
              data-testid="invoice-recurring-link"
            >
              {t('recurringLink')}
            </Link>
            {canWrite && (
              <>
                {!isGlobalOrg && (
                  <Button variant="outline" className="min-h-11 min-w-11" disabled={activeForm !== null} onClick={openQuickRetail} data-testid="invoice-quick-retail">
                    {t('quickRetail')}
                  </Button>
                )}
                <Button className="min-h-11 min-w-11" disabled={activeForm !== null} onClick={() => void open(null)} data-testid="invoice-new">
                  {isGlobalOrg ? t('intl.new') : t('new')}
                </Button>
              </>
            )}
          </div>
        }
      />
      {isGlobalOrg && booksEffective.error && !booksEffective.data ? (
        <LoadError error={booksEffective.error} refetch={booksEffective.refetch} isFetching={booksEffective.isFetching} />
      ) : (
        isGlobalOrg && !booksEffective.isPending && <InternationalSalesInvoiceBanner slug={slug} regime={activeIntlRegime} />
      )}
      {vnEinvoiceQueriesEnabled && series.length === 0 && !seriesQuery.isPending && (
        <Card className="accounting-panel-reveal mb-4 block p-4" data-testid="invoice-no-series">
          <p className="text-sm text-foreground">{t('noSeries')}</p>
          {/* The next step (#3602): the provider is connected in Cài đặt, section Kết nối; a deployment that runs the offline sandbox can also read its sample series. */}
          <p className="mt-2 text-sm text-muted-foreground">
            {status.data?.sandbox ? t('noSeriesSandbox') : t('noProvider')}
            {(providers.data?.length ?? 0) > 0 && (
              <>
                {' '}
                <Link to="/$slug/settings/connections" params={{ slug }} hash="integrations" className="inline-flex min-h-11 items-center rounded-sm text-link underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0" data-testid="invoice-open-connections">
                  {t('openConnections')}
                </Link>
              </>
            )}
          </p>
          {status.data?.sandbox && canSync && (
            <Button className="mt-3 max-md:min-h-11" variant="outline" size="sm" loading={sync.isPending} onClick={() => sync.mutate()} data-testid="invoice-sync">
              {t('syncSandbox')}
            </Button>
          )}
          {sync.error && <ErrorText>{errorMessage(sync.error)}</ErrorText>}
        </Card>
      )}
      {activeForm && (
        <DraftForm
          key={activeFormKey}
          initial={activeForm}
          series={series}
          legalEntityId={entity.legalEntityId}
          originalNumber={activeForm.correction ? (loadedDrafts.find((d) => d.id === activeForm.correction?.originalDraftId)?.issuedNumber ?? null) : null}
          quickRetail={!isGlobalOrg && editing !== null && editingMode === 'quick_retail'}
          isInternational={isGlobalOrg}
          {...(prefillActive
            ? {
                handoffPrefill: {
                  active: true,
                  reference: prefill?.reference?.trim() || null,
                  sourceKind: prefill?.sourceKind ?? null,
                  envelopeId: prefill?.envelopeId ?? null,
                },
              }
            : {})}
          onClose={() => {
            setEditing(null);
            setEditingMode('standard');
            if (activePrefillKey) setPrefillDismissedKey(activePrefillKey);
          }}
        />
      )}
      {activeForm === null && (
        <RecurringInvoicesPanel
          slug={slug}
          legalEntityId={entity.legalEntityId}
          orgMatchesSlug={orgMatchesSlug}
          canManage={canApprove}
          canGenerate={canWrite}
          defaultCurrency={defaultCurrency}
          isGlobalOrg={isGlobalOrg}
          onDraftsGenerated={refresh}
          onOpenDraft={(draftId) => void open(draftId)}
        />
      )}
      {drafts.isPending ? (
        <TableSkeleton columns={5} rows={6} rowClassName="min-h-11 py-2" />
      ) : drafts.error && loadedDrafts.length === 0 ? (
        <LoadError error={drafts.error} refetch={drafts.refetch} isFetching={drafts.isFetching} />
      ) : loadedDrafts.length === 0 ? (
        <Empty title={t('empty')} hint={isGlobalOrg ? t('intl.emptyHint') : t('emptyHint')} />
      ) : (
        <Card className="overflow-hidden gap-0 py-0">
          <CardHeader className="border-b py-3">
            <CardTitle className="text-sm font-medium">{isGlobalOrg ? t('intl.listTitle') : t('listTitle')}</CardTitle>
          </CardHeader>
          <FilterBar
            variant="embedded"
            search={
              <Input
                className="w-full max-w-xs max-md:min-h-11"
                placeholder={isGlobalOrg ? t('intl.filterSearch') : t('filterSearch')}
                aria-label={isGlobalOrg ? t('intl.filterSearch') : t('filterSearch')}
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                data-testid="sales-invoices-search-input"
              />
            }
            filters={
              <div className="flex flex-wrap items-center gap-2">
                <div
                  role="group"
                  aria-label={t('filters.quickLabel')}
                  className="flex flex-wrap items-center gap-1.5"
                  data-testid="sales-invoices-quick-filters"
                >
                  {SALES_INVOICE_QUICK_FILTERS.map((key) => {
                    const active = quickFilter === key;
                    const label =
                      key === 'all'
                        ? t('filters.all', { count: quickFilterCounts.all })
                        : key === 'needs_attention'
                          ? t('filters.needsAttention', { count: quickFilterCounts.needs_attention })
                          : t('filters.corrections', { count: quickFilterCounts.corrections });
                    return (
                      <Button
                        key={key}
                        type="button"
                        size="sm"
                        variant={active ? 'default' : 'outline'}
                        aria-pressed={active}
                        className="max-md:min-h-11 tabular-nums focus-visible:ring-2"
                        onClick={() => setQuickFilter(key)}
                        data-testid={`sales-invoices-quick-filter-${key}`}
                      >
                        {label}
                      </Button>
                    );
                  })}
                </div>
                <NativeSelect
                  aria-label={t('filterState')}
                  className="w-44 [&_select]:max-md:min-h-11"
                  value={filterState}
                  onChange={(e) => setFilterState(e.target.value)}
                  data-testid="sales-invoices-state-filter"
                >
                  <NativeSelectOption value="all">{t('filterAllStates')}</NativeSelectOption>
                  {Object.keys(STATE_KEY).map((key) => (
                    <NativeSelectOption key={key} value={key}>
                      {stateLabelOf(key)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            }
            actions={
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-md:min-h-11 focus-visible:ring-2"
                disabled={exportDisabled}
                aria-label={t('csv.exportAria', { count: filteredDrafts.length })}
                onClick={handleExportCsv}
                data-testid="sales-invoices-export-csv-btn"
              >
                {t('csv.export')}
              </Button>
            }
            hasActiveFilters={hasActiveFilter}
            onClearAll={resetFilters}
            clearLabel={t('filterClear')}
          />
          <div
            data-testid="sales-invoices-summary-strip"
            className="accounting-panel-reveal flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-border bg-muted/20 px-4 py-2.5 text-xs"
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <p
                role="status"
                aria-live="polite"
                data-testid="sales-invoices-live-status"
                className="text-muted-foreground tabular-nums"
              >
                {t('summary.showing', { shown: filteredDrafts.length, total: loadedDrafts.length })}
                {exportAnnouncement ? ` · ${exportAnnouncement}` : ''}
              </p>
              <span
                data-testid="sales-invoices-summary-counts"
                className="flex flex-wrap items-center gap-x-2 gap-y-1 text-subtle-foreground tabular-nums"
              >
                <span>{t('summary.draftCount', { count: summary.draftCount })}</span>
                <span aria-hidden="true">·</span>
                <span>{t('summary.issuedCount', { count: summary.issuedCount })}</span>
                <span aria-hidden="true">·</span>
                <span className={summary.needsAttentionCount > 0 ? 'font-medium text-warning' : undefined}>
                  {t('summary.needsAttentionCount', { count: summary.needsAttentionCount })}
                </span>
              </span>
              {summary.replacedExcludedCount > 0 && (
                <span
                  data-testid="sales-invoices-summary-replaced-note"
                  className="text-subtle-foreground tabular-nums"
                >
                  {t('summary.replacedExcluded', { count: summary.replacedExcludedCount })}
                </span>
              )}
              {summary.pendingReplacementExcludedCount > 0 && (
                <span
                  data-testid="sales-invoices-summary-pending-replacement-note"
                  className="text-subtle-foreground tabular-nums"
                >
                  {t('summary.pendingReplacementExcluded', { count: summary.pendingReplacementExcludedCount })}
                </span>
              )}
              {isTruncated && (
                <span
                  data-testid="sales-invoices-summary-loaded-only"
                  className="text-subtle-foreground"
                >
                  {t('summary.loadedOnly')}
                </span>
              )}
            </div>
            <div
              className="flex flex-wrap items-center gap-x-5 gap-y-1"
              data-testid="sales-invoices-summary-totals"
            >
              {summary.byCurrency.length === 0 ? (
                <dl className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <div className="flex items-baseline gap-1.5">
                    <dt className="text-subtle-foreground">{t('summary.total')}:</dt>
                    <dd
                      data-testid={`sales-invoices-summary-total-${defaultCurrency}`}
                      className="font-semibold text-foreground tabular-nums"
                    >
                      {f.money('0', defaultCurrency)}
                    </dd>
                  </div>
                </dl>
              ) : (
                summary.byCurrency.map((group) => (
                  <div
                    key={group.currency}
                    data-testid={`sales-invoices-summary-currency-${group.currency}`}
                    className="flex flex-wrap items-baseline gap-x-2 gap-y-1"
                  >
                    {summary.byCurrency.length > 1 && (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs font-medium text-foreground">
                        {group.currency}
                      </span>
                    )}
                    <dl className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                      <div className="flex items-baseline gap-1">
                        <dt className="text-subtle-foreground">{t('summary.total')}:</dt>
                        <dd
                          data-testid={`sales-invoices-summary-total-${group.currency}`}
                          className="font-semibold text-foreground tabular-nums"
                        >
                          {f.money(group.total, group.currency)}
                        </dd>
                      </div>
                    </dl>
                  </div>
                ))
              )}
            </div>
          </div>
          {filteredDrafts.length === 0 ? (
            <div className="p-4">
              <Empty
                title={t('noMatch')}
                compact
                action={
                  hasActiveFilter ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="max-md:min-h-11 focus-visible:ring-2"
                      onClick={resetFilters}
                      data-testid="sales-invoices-empty-clear-filters"
                    >
                      {t('filterClear')}
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <div className="accounting-table-region accounting-stacked-cv [&>div]:rounded-none [&>div]:border-0">
              <DataTable stacked head={[t('date'), t('buyer'), t('total'), t('status'), '']} numeric={[2]}>
                {filteredDrafts.map((d) => (
            <TableRow key={d.id} data-testid="invoice-draft">
              <TableCell data-label={t('date')} className="tabular-nums">{f.date(d.date)}</TableCell>
              <TableCell data-label={t('buyer')}>{d.buyerName ?? t('consumerName')}</TableCell>
              <TableCell data-label={t('total')} className={NUM}>
                {f.money(d.total, resolveSalesInvoiceCurrency(d.currency, defaultCurrency))}
              </TableCell>
              <TableCell data-label={t('status')}>
                <Badge variant="secondary" className="accounting-status-badge">{stateLabelOf(d.state)}</Badge>
                {!isGlobalOrg && (d.seriesSymbol !== null || d.seriesKind !== null) && (
                  <span className="ml-2 inline-flex flex-wrap items-center gap-1" data-testid="invoice-draft-series">
                    {d.seriesSymbol && <span className="text-xs text-subtle-foreground tabular-nums">{d.seriesSymbol}</span>}
                    <EInvoiceSeriesBadge kind={d.seriesKind} symbol={d.seriesSymbol} />
                  </span>
                )}
                {d.issuedNumber !== null && <span className="ml-2 text-xs text-subtle-foreground">{t('issuedNumber', { number: d.issuedNumber })}</span>}
                {!isGlobalOrg && d.state === 'issued' && !d.evidenceStored && <span className="ml-2 text-xs text-subtle-foreground">{t('evidencePending')}</span>}
                {d.issueCount > 0 && <span className="ml-2 text-xs text-subtle-foreground">{t('issueCount', { count: String(d.issueCount) })}</span>}
                {d.correction && (
                  <Badge variant="outline" className="accounting-status-badge ml-2" data-testid="invoice-correction-badge">
                    {d.correction.kind === 'adjustment' ? t('correction.badgeAdjustment') : t('correction.badgeReplacement')}
                  </Badge>
                )}
                {!isGlobalOrg && <EodTransmissionBadge draft={d} />}
                {d.replaced && <span className="ml-2 text-xs text-subtle-foreground" data-testid="invoice-replaced">{t('correction.replacedNote')}</span>}
                {!isGlobalOrg && <EodTransmissionAlert draft={d} />}
                <DraftNote draft={d} />
                {!isGlobalOrg && canWrite && d.state === 'issued' && d.evidenceStored && activeForm === null && !d.replaced && <NoticeAction key={`notice-${d.id}`} draft={d} />}
                {!isGlobalOrg && canWrite && d.state === 'issued' && d.evidenceStored && activeForm === null && <CorrectionAction key={`${d.id}:${d.updatedAt}`} draft={d} onStarted={(draftId) => void open(draftId)} />}
                {/* Issuing needs a provider this deployment has switched on: with none, the request would be approved and nothing would send it. */}
                {!isGlobalOrg && canWrite && d.state === 'draft' && d.issueCount === 0 && status.data?.sandbox && <IssueAction key={`${d.id}:${d.updatedAt}`} draft={d} canApprove={canApprove} bookCurrency={defaultCurrency} />}
              </TableCell>
              <TableCell className="text-right">
                <span className="flex flex-wrap items-center justify-end gap-1">
                  {collectionAvailable && d.state === 'issued' && !d.replaced && (
                    <InvoiceCollectionPanel
                      referenceId={d.id}
                      referenceLabel={d.issuedNumber ?? d.id}
                      buyerName={d.buyerName}
                      amount={d.total}
                      canEdit={canWrite}
                      preloadedIntents={
                        intentsByRef.get(d.id) ?? (collectionIntentsComplete ? [] : undefined)
                      }
                    />
                  )}
                  {canWrite && d.state === 'draft' && (
                    <>
                      <Button variant="ghost" size="sm" className="min-h-11" disabled={activeForm !== null} onClick={() => void open(d.id)} data-testid="invoice-edit">
                        {t('edit')}
                      </Button>
                      <DraftDeleteAction draft={d} pending={remove.isPending && remove.variables === d.id} isInternational={isGlobalOrg} onDelete={() => remove.mutate(d.id)} />
                    </>
                  )}
                </span>
              </TableCell>
            </TableRow>
          ))}
              </DataTable>
            </div>
          )}
          {drafts.error && loadedDrafts.length > 0 && (
            <div className="border-t border-border p-3" data-testid="sales-invoices-load-more-error">
              <LoadError
                error={drafts.error}
                refetch={drafts.isFetchNextPageError ? () => drafts.fetchNextPage() : drafts.refetch}
                isFetching={drafts.isFetchNextPageError ? drafts.isFetchingNextPage : drafts.isFetching}
              />
            </div>
          )}
          {isTruncated && (
            <div
              data-testid="sales-invoices-truncated-notice"
              className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/30 px-4 py-3"
            >
              <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
                {t('truncatedNotice', { count: loadedDrafts.length })}
              </p>
              {drafts.hasNextPage && (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 px-4"
                  loading={drafts.isFetchingNextPage}
                  disabled={drafts.isFetchingNextPage}
                  onClick={() => void drafts.fetchNextPage()}
                  data-testid="sales-invoices-load-more"
                >
                  {drafts.isFetchingNextPage ? t('loadingMore') : t('loadMore')}
                </Button>
              )}
            </div>
          )}
        </Card>
      )}
      {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
    </PageCanvas>
  );
}
