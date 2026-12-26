// SPDX-License-Identifier: AGPL-3.0-only
// Recurring Sales Invoices tab (/$slug/sales-invoices/recurring; Wave 5C-A2, #10101; Refs #10099).
// Works 100% with AI off; with AI on, Ly surfaces an inline read-only billing brief via ProposalSurface +
// CoworkerAttribution (inline domain card only; zero conversational coworker UI per #1210 / DESIGN.md 1.1).
// Schedules generate UNISSUED sales e-invoice drafts so accountants review and approve before issuing.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useLocale, useTranslations } from 'use-intl';
import {
  BUYER_KINDS,
  RECURRING_SALES_INVOICE_CADENCES,
  RECURRING_SALES_LINES_MAX,
  isGlobalPack,
  vietnamToday,
  type BuyerKind,
  type RecurringSalesInvoice,
  type RecurringSalesInvoiceCadence,
  type RecurringSalesInvoiceRun,
  type RecurringSalesInvoiceStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { DateInput } from '../components/date-input.tsx';
import { DecimalInput } from '../components/decimal-input.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import {
  CardSkeleton,
  DataTable,
  Empty,
  ErrorText,
  FieldError,
  LoadError,
  MoneyText,
  Notice,
  PageCanvas,
  PageHeader,
  PeekSheet,
  RowsSkeleton,
  TableSkeleton,
  fieldErrorId,
  focusFirstInvalid,
} from '../components/ui.tsx';
import { useFormat, useLocaleSetting, useOrgCurrency } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  buildRecurringSalesInvoicesCsv,
  downloadRecurringSalesInvoicesCsv,
  recurringSalesInvoicesCsvFilename,
} from '../lib/recurring-sales-invoices-csv.ts';
import {
  RECURRING_SALES_CADENCE_FILTERS,
  RECURRING_SALES_FILTERS,
  RECURRING_SALES_INTL_TAX_RATES,
  RECURRING_SALES_VAT_RATES,
  blankRecurringForm,
  blankRecurringLine,
  buildCreateSchedulePayload,
  buildUpdateSchedulePayload,
  computeLineDraftTotals,
  computeMonthlyEstimatedVnd,
  filterRecurringSchedules,
  intlTaxRateText,
  isRecurringLineQuantityInvalid,
  isRecurringLineUnitPriceInvalid,
  normalizeIntlTaxRate,
  recurringFormFromSchedule,
  recurringRunStatusBadgeVariant,
  recurringStatusBadgeVariant,
  summarizeFilteredRecurringSchedules,
  summarizeRecurringCadences,
  validateRecurringScheduleForm,
  type RecurringSalesCadenceFilter,
  type RecurringSalesFilter,
  type RecurringScheduleFormErrors,
  type RecurringScheduleFormState,
  type RecurringScheduleLineForm,
} from '../lib/recurring-sales-invoices.ts';

const NUM = 'text-right tabular-nums';
const EMPTY_SCHEDULES: readonly RecurringSalesInvoice[] = [];

const KNOWN_DRAFT_STATES = new Set(['draft', 'submitting', 'pending', 'issued', 'rejected', 'failed'] as const);
type KnownDraftState = 'draft' | 'submitting' | 'pending' | 'issued' | 'rejected' | 'failed';

function isKnownDraftState(state: string): state is KnownDraftState {
  return (KNOWN_DRAFT_STATES as ReadonlySet<string>).has(state);
}

function vatRateOptionsFor(current: string): readonly string[] {
  return current === '' || (RECURRING_SALES_VAT_RATES as readonly string[]).includes(current)
    ? RECURRING_SALES_VAT_RATES
    : [...RECURRING_SALES_VAT_RATES, current];
}

/**
 * The tax rate of one line: the Vietnam GTGT list, or for a Global org a free percentage with suggestions, since its
 * rates differ by country and may be fractional.
 */
export function RecurringLineTaxField({
  id,
  value,
  onChange,
  isInternational,
  invalid = false,
  describedBy,
}: {
  id: string;
  value: string;
  onChange: (vatRate: string) => void;
  isInternational: boolean;
  invalid?: boolean | undefined;
  describedBy?: string | undefined;
}) {
  const t = useTranslations('recurringSalesInvoices');
  const labels = { exempt: t('form.vatExempt'), undeclared: t('form.vatUndeclared') };
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{isInternational ? t('intl.lineTaxRate') : t('form.lineVatRate')}</Label>
      {isInternational ? (
        <>
          <Input
            id={id}
            list={`${id}-rates`}
            value={intlTaxRateText(value, labels)}
            maxLength={24}
            placeholder="0%"
            aria-invalid={invalid}
            aria-describedby={describedBy}
            onChange={(e) => onChange(e.target.value)}
            className="min-h-11 pointer-coarse:min-h-11 tabular-nums"
            data-testid="recurring-sales-line-tax-rate"
          />
          <datalist id={`${id}-rates`}>
            {[...RECURRING_SALES_INTL_TAX_RATES, labels.exempt].map((rate) => (
              <option key={rate} value={rate} />
            ))}
          </datalist>
        </>
      ) : (
        <NativeSelect id={id} value={value} onChange={(e) => onChange(e.target.value)} className="min-h-11 pointer-coarse:min-h-11">
          {vatRateOptionsFor(value).map((rate) => (
            <NativeSelectOption key={rate} value={rate}>
              {rate === 'KCT'
                ? labels.exempt
                : rate === 'KKKNT'
                  ? labels.undeclared
                  : rate.startsWith('KHAC:')
                    ? t('form.vatOtherWithRate', { rate: rate.slice(5) })
                    : rate}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      )}
    </div>
  );
}

export function RecurringSalesInvoicesPage() {
  const t = useTranslations('recurringSalesInvoices');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const { locale: localeSetting } = useLocaleSetting();
  const bookCurrency = useOrgCurrency();
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const entity = useChosenEntity();

  const org = useQuery(orpc.org.get.queryOptions());
  // The org of the previous address can still be cached while a switch loads: its pack never decides for this one.
  const isGlobalOrg = org.data?.slug === slug && isGlobalPack(org.data);
  const orgMatchesSlug = org.data?.slug === undefined || org.data.slug === slug;
  const canWrite = org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member';
  const canDelete = org.data?.role === 'owner' || org.data?.role === 'admin';

  const [statusFilter, setStatusFilter] = useState<RecurringSalesFilter>('all');
  const [cadenceFilter, setCadenceFilter] = useState<RecurringSalesCadenceFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [exportAnnouncement, setExportAnnouncement] = useState<string | null>(null);
  const [selectedMonth, setSelectedMonth] = useState<string>(() => vietnamToday().slice(0, 7));

  // Create / Edit PeekSheet state
  const [formOpen, setFormOpen] = useState(false);
  const [formState, setFormState] = useState<RecurringScheduleFormState>(() => blankRecurringForm('', bookCurrency));
  const [formErrors, setFormErrors] = useState<RecurringScheduleFormErrors>({});

  // Run History PeekSheet state
  const [historyScheduleId, setHistoryScheduleId] = useState<string | null>(null);

  // Delete ConfirmDialog state
  const [deleteTarget, setDeleteTarget] = useState<RecurringSalesInvoice | null>(null);

  // Action feedback banners (with scroll + focus)
  const [feedbackNotice, setFeedbackNotice] = useState<{
    text: string;
    showDraftsLink?: boolean;
    failedDetails?: readonly { scheduleName: string; message: string }[];
  } | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [busyScheduleId, setBusyScheduleId] = useState<string | null>(null);

  const topFocusRef = useRef<HTMLDivElement | null>(null);
  const noticeRef = useRef<HTMLDivElement | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const formErrorRef = useRef<HTMLDivElement | null>(null);

  // Accessible IDs
  const filterGroupId = useId();
  const cadenceFilterGroupId = useId();
  const searchInputId = useId();
  const generateMonthInputId = useId();
  const formId = useId();
  const nameId = useId();
  const nameErrId = useId();
  const cadenceId = useId();
  const dayOfMonthId = useId();
  const dayOfMonthErrId = useId();
  const startDateId = useId();
  const startDateErrId = useId();
  const endDateId = useId();
  const endDateErrId = useId();
  const seriesId = useId();
  const attachPaymentLinkId = useId();
  const customerPickId = useId();
  const buyerKindId = useId();
  const buyerNameId = useId();
  const buyerNameErrId = useId();
  const buyerTaxCodeId = useId();
  const buyerAddressId = useId();
  const buyerEmailId = useId();
  const buyerEmailErrId = useId();
  const linesErrId = useId();
  const noteId = useId();

  const entityScopeInput = useMemo(
    () => (entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
    [entity.legalEntityId],
  );

  const listQuery = useQuery({
    ...orpc.einvoice.recurringSales.list.queryOptions({ input: entityScopeInput }),
    enabled: entity.ready,
    staleTime: 60_000,
  });

  const summaryQuery = useQuery({
    ...orpc.einvoice.recurringSales.summary.queryOptions({
      input: { horizonDays: 7, ...entityScopeInput },
    }),
    enabled: entity.ready,
    staleTime: 60_000,
  });

  const briefQuery = useQuery({
    ...orpc.einvoice.recurringSales.brief.queryOptions({
      input: { horizonDays: 7, lang: locale, ...entityScopeInput },
    }),
    enabled: entity.ready && summaryQuery.isSuccess,
    staleTime: 60_000,
    retry: false,
  });

  const seriesQuery = useQuery({
    ...orpc.einvoice.series.list.queryOptions(),
    enabled: entity.ready && !org.isPending && orgMatchesSlug && !isGlobalOrg,
    staleTime: 60_000,
  });

  const customersQuery = useQuery({
    ...orpc.parties.customers.queryOptions({ input: {} }),
    enabled: formOpen,
    staleTime: 60_000,
  });

  const detailQuery = useQuery({
    ...orpc.einvoice.recurringSales.get.queryOptions({
      input: { id: historyScheduleId ?? '', ...entityScopeInput },
    }),
    enabled: Boolean(historyScheduleId) && entity.ready,
    staleTime: 60_000,
  });

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.einvoice.recurringSales.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.einvoice.drafts.key() }),
    ]);
  };

  const saveMutation = useMutation({
    mutationFn: async (state: RecurringScheduleFormState) => {
      const scheduleCurrency = state.currency ?? bookCurrency;
      if (state.id) {
        return client.einvoice.recurringSales.update(
          buildUpdateSchedulePayload(state.id, state, localeSetting, entity.legalEntityId, scheduleCurrency, isGlobalOrg),
        );
      }
      return client.einvoice.recurringSales.create(
        buildCreateSchedulePayload(state, localeSetting, entity.legalEntityId, scheduleCurrency, isGlobalOrg),
      );
    },
    onSuccess: async (_saved, vars) => {
      setFormOpen(false);
      setFormErrors({});
      setFeedbackError(null);
      setFeedbackNotice({ text: vars.id ? t('feedback.updated') : t('feedback.created') });
      await invalidateAll();
    },
  });

  const statusMutation = useMutation({
    mutationFn: async (vars: { id: string; status: RecurringSalesInvoiceStatus }) => {
      setBusyScheduleId(vars.id);
      const updateStatus = client.einvoice.recurringSales.setStatus;
      return updateStatus({
        id: vars.id,
        status: vars.status,
        ...entityScopeInput,
      });
    },
    onSuccess: async (_res, vars) => {
      setFeedbackError(null);
      setFeedbackNotice({
        text: vars.status === 'paused' ? t('feedback.paused') : t('feedback.resumed'),
      });
      await invalidateAll();
    },
    onError: (err) => {
      setFeedbackError(errorMessage(err));
    },
    onSettled: () => {
      setBusyScheduleId(null);
    },
  });

  const runNowMutation = useMutation({
    mutationFn: async (schedule: RecurringSalesInvoice) => {
      setBusyScheduleId(schedule.id);
      return client.einvoice.recurringSales.runPeriod({
        id: schedule.id,
        ...entityScopeInput,
      });
    },
    onSuccess: async (result) => {
      setFeedbackError(null);
      setFeedbackNotice({
        text: result.created
          ? t('feedback.runCreated', { period: result.run.billingPeriod })
          : t('feedback.runAlreadyExists', { period: result.run.billingPeriod }),
        showDraftsLink: Boolean(result.einvoiceDraftId),
      });
      await invalidateAll();
    },
    onError: (err) => {
      setFeedbackError(errorMessage(err));
    },
    onSettled: () => {
      setBusyScheduleId(null);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (schedule: RecurringSalesInvoice) => {
      setBusyScheduleId(schedule.id);
      return client.einvoice.recurringSales.delete({
        id: schedule.id,
        ...entityScopeInput,
      });
    },
    onSuccess: async (_res, schedule) => {
      setDeleteTarget(null);
      if (historyScheduleId === schedule.id) setHistoryScheduleId(null);
      setFeedbackError(null);
      setFeedbackNotice({ text: t('feedback.deleted') });
      await invalidateAll();
    },
    onError: (err) => {
      setFeedbackError(errorMessage(err));
    },
    onSettled: () => {
      setBusyScheduleId(null);
    },
  });

  const generateForMonthMutation = useMutation({
    mutationFn: async (month: string) =>
      client.einvoice.recurringSales.generateForMonth({
        month,
        ...entityScopeInput,
      }),
    onSuccess: async (result) => {
      setFeedbackError(null);
      const nameById = new Map((listQuery.data?.items ?? EMPTY_SCHEDULES).map((s) => [s.id, s.name]));
      setFeedbackNotice({
        text: t('feedback.generateForMonthSummary', {
          month: result.month,
          created: String(result.created.length),
          skipped: String(result.skipped.length),
          failed: String(result.failed.length),
        }),
        showDraftsLink: result.created.length > 0,
        ...(result.failed.length > 0
          ? {
              failedDetails: result.failed.map((fItem) => ({
                scheduleName: nameById.get(fItem.scheduleId) ?? fItem.scheduleId,
                message: fItem.message,
              })),
            }
          : {}),
      });
      await invalidateAll();
    },
    onError: (err) => {
      setFeedbackError(errorMessage(err));
    },
  });

  const resetMutationsRef = useRef(() => {
    saveMutation.reset();
    statusMutation.reset();
    runNowMutation.reset();
    deleteMutation.reset();
    generateForMonthMutation.reset();
  });
  resetMutationsRef.current = () => {
    saveMutation.reset();
    statusMutation.reset();
    runNowMutation.reset();
    deleteMutation.reset();
    generateForMonthMutation.reset();
  };

  // Clean state reset whenever the org slug or chosen legal entity changes.
  useEffect(() => {
    setFormOpen(false);
    setFormErrors({});
    setHistoryScheduleId(null);
    setDeleteTarget(null);
    setFeedbackNotice(null);
    setFeedbackError(null);
    setStatusFilter('all');
    setCadenceFilter('all');
    setSearchQuery('');
    setExportAnnouncement(null);
    resetMutationsRef.current();
  }, [slug, entity.legalEntityId]);

  useEffect(() => {
    if (feedbackNotice && noticeRef.current) {
      noticeRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      noticeRef.current.focus?.({ preventScroll: true });
    }
  }, [feedbackNotice]);

  useEffect(() => {
    if (feedbackError && errorRef.current) {
      errorRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      errorRef.current.focus?.({ preventScroll: true });
    }
  }, [feedbackError]);

  useEffect(() => {
    if (formOpen && saveMutation.error && formErrorRef.current) {
      formErrorRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      formErrorRef.current.focus?.({ preventScroll: true });
    }
  }, [formOpen, saveMutation.error]);

  const seriesList = isGlobalOrg ? [] : (seriesQuery.data ?? []);
  const defaultSeriesId = seriesList.find((s) => s.isDefault)?.id ?? seriesList[0]?.id ?? '';
  const items = listQuery.data?.items ?? EMPTY_SCHEDULES;
  const summary = summaryQuery.data;

  const monthlyEstimatedVnd = useMemo(
    () => computeMonthlyEstimatedVnd(items, bookCurrency),
    [items, bookCurrency],
  );
  const statusAndSearchItems = useMemo(
    () => filterRecurringSchedules(items, statusFilter, searchQuery, 'all'),
    [items, statusFilter, searchQuery],
  );
  const cadenceCounts = useMemo(
    () => summarizeRecurringCadences(statusAndSearchItems),
    [statusAndSearchItems],
  );
  const visibleItems = useMemo(
    () => filterRecurringSchedules(items, statusFilter, searchQuery, cadenceFilter),
    [items, statusFilter, searchQuery, cadenceFilter],
  );
  const filteredSummary = useMemo(
    () => summarizeFilteredRecurringSchedules(visibleItems, bookCurrency),
    [visibleItems, bookCurrency],
  );
  const hasActiveFilters =
    statusFilter !== 'all' || cadenceFilter !== 'all' || searchQuery.trim() !== '';

  const resetFilters = () => {
    setStatusFilter('all');
    setCadenceFilter('all');
    setSearchQuery('');
    setExportAnnouncement(null);
  };

  useEffect(() => {
    setExportAnnouncement(null);
  }, [statusFilter, cadenceFilter, searchQuery, slug, entity.legalEntityId, items]);

  const handleExportCsv = () => {
    if (visibleItems.length === 0) return;
    const csv = buildRecurringSalesInvoicesCsv({
      items: visibleItems,
      defaultCurrency: bookCurrency,
      labels: {
        headers: {
          name: t('csv.headers.name'),
          status: t('csv.headers.status'),
          cadence: t('csv.headers.cadence'),
          dayOfMonth: t('csv.headers.dayOfMonth'),
          startDate: t('csv.headers.startDate'),
          endDate: t('csv.headers.endDate'),
          nextRunOn: t('csv.headers.nextRunOn'),
          lastRunOn: t('csv.headers.lastRunOn'),
          buyerName: t('csv.headers.buyerName'),
          buyerTaxId: isGlobalOrg ? t('intl.buyerTaxId') : t('form.buyerTaxCodeLabel'),
          buyerEmail: t('csv.headers.buyerEmail'),
          subtotal: t('csv.headers.subtotal'),
          taxAmount: isGlobalOrg ? t('intl.taxAmount') : t('form.vatAmount'),
          cycleTotal: t('csv.headers.cycleTotal'),
          estimatedMrr: t('csv.headers.estimatedMrr'),
          currency: t('csv.headers.currency'),
          note: t('csv.headers.note'),
        },
        statuses: {
          active: t('status.active'),
          paused: t('status.paused'),
          ended: t('status.ended'),
        },
        cadences: {
          monthly: t('cadence.monthly'),
          quarterly: t('cadence.quarterly'),
          yearly: t('cadence.yearly'),
        },
        consumerFallback: t('buyer.consumerFallback'),
      },
    });
    const filename = recurringSalesInvoicesCsvFilename({
      todayIso: vietnamToday(),
      status: statusFilter,
      cadence: cadenceFilter,
      orgSlug: slug,
    });
    try {
      const exported = downloadRecurringSalesInvoicesCsv(filename, csv);
      if (exported) {
        setFeedbackError(null);
        setExportAnnouncement(t('summary.exported', { count: visibleItems.length }));
      } else {
        setExportAnnouncement(null);
        setFeedbackError(t('feedback.exportFailed'));
      }
    } catch {
      setExportAnnouncement(null);
      setFeedbackError(t('feedback.exportFailed'));
    }
  };
  const formCurrency = formState.currency ?? bookCurrency;
  const draftTotals = useMemo(
    () => computeLineDraftTotals(formState.lines, localeSetting, formCurrency),
    [formState.lines, localeSetting, formCurrency],
  );

  const brief = briefQuery.data;
  const briefAiUsed = brief?.ai === 'used' && Boolean(brief.text);
  const briefBodyText = briefAiUsed ? (brief?.text ?? '') : (brief?.fallbackText ?? t('brief.quietText'));

  const openCreateSheet = () => {
    setFormState(blankRecurringForm(defaultSeriesId, bookCurrency, isGlobalOrg));
    setFormErrors({});
    setFeedbackError(null);
    saveMutation.reset();
    setFormOpen(true);
  };

  const openEditSheet = (schedule: RecurringSalesInvoice) => {
    setFormState(recurringFormFromSchedule(schedule, localeSetting));
    setFormErrors({});
    setFeedbackError(null);
    saveMutation.reset();
    setFormOpen(true);
  };

  const updateLine = (index: number, patch: Partial<RecurringScheduleLineForm>) => {
    setFormState((prev) => ({
      ...prev,
      lines: prev.lines.map((line, i) => (i === index ? { ...line, ...patch } : line)),
    }));
  };

  const handleSubmitForm = (event: React.FormEvent) => {
    event.preventDefault();
    const errors = validateRecurringScheduleForm(formState, localeSetting, isGlobalOrg);
    flushSync(() => setFormErrors(errors));
    if (Object.keys(errors).length > 0) {
      focusFirstInvalid(formRef.current);
      return;
    }
    saveMutation.mutate(formState);
  };

  const seriesSymbolById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of seriesList) map.set(s.id, s.symbol);
    return map;
  }, [seriesList]);

  const customers = customersQuery.data?.items ?? [];

  return (
    <PageCanvas>
      <div ref={topFocusRef} tabIndex={-1} className="outline-hidden focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
        <PageHeader
          title={t('title')}
          subtitle={isGlobalOrg ? t('intl.subtitle') : t('subtitle')}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to="/$slug/sales-invoices"
                params={{ slug }}
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
                data-testid="recurring-sales-open-drafts"
              >
                {t('actions.openDrafts')}
              </Link>
              {canWrite && (
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={openCreateSheet}
                  data-testid="recurring-sales-new"
                >
                  {t('actions.newSchedule')}
                </Button>
              )}
            </div>
          }
        />
      </div>

      {feedbackNotice && (
        <div ref={noticeRef} tabIndex={-1} className="accounting-panel-reveal mb-4 outline-hidden focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" role="status" aria-live="polite" data-testid="recurring-sales-notice">
          <Notice>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{feedbackNotice.text}</span>
              {feedbackNotice.showDraftsLink && (
                <Link
                  to="/$slug/sales-invoices"
                  params={{ slug }}
                  className="inline-flex min-h-11 pointer-coarse:min-h-11 items-center rounded-sm text-link underline underline-offset-2 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid="recurring-sales-notice-drafts-link"
                >
                  {t('actions.viewGeneratedDraft')}
                </Link>
              )}
            </div>
            {feedbackNotice.failedDetails && feedbackNotice.failedDetails.length > 0 && (
              <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-destructive" data-testid="recurring-sales-generate-failed-list">
                {feedbackNotice.failedDetails.map((item, idx) => (
                  <li key={idx}>
                    <span className="font-medium">{item.scheduleName}:</span> {item.message}
                  </li>
                ))}
              </ul>
            )}
          </Notice>
        </div>
      )}

      {feedbackError && (
        <div ref={errorRef} tabIndex={-1} className="accounting-panel-reveal mb-4 outline-hidden focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" role="alert" data-testid="recurring-sales-error">
          <ErrorText>{feedbackError}</ErrorText>
        </div>
      )}

      {listQuery.isError ? (
        <LoadError
          error={listQuery.error}
          refetch={() => void listQuery.refetch()}
          isFetching={listQuery.isFetching}
        />
      ) : listQuery.isPending || summaryQuery.isPending ? (
        // The KPI strip, the 3-row filter/summary card and the table, near the heights they load into.
        <>
          <p className="sr-only" role="status" aria-live="polite" data-testid="recurring-sales-live-status" />
          <div className="accounting-shimmer" data-testid="recurring-sales-skeleton">
            <StatStrip columns={4} className="mb-6">
              {[0, 1, 2, 3].map((i) => (
                <CardSkeleton key={i} className="min-h-[110px]" />
              ))}
            </StatStrip>
            <Skeleton className="mb-4 h-[260px] w-full rounded-xl sm:h-[168px]" />
            <TableSkeleton columns={5} rows={5} rowClassName="min-h-15 py-2" />
          </div>
        </>
      ) : (
        <>
          {items.length === 0 && (
            <p className="sr-only" role="status" aria-live="polite" data-testid="recurring-sales-live-status">
              {t('summary.showing', { shown: '0', total: '0' })}
            </p>
          )}
          {/* Top 4 StatStrip KPIs (responsive 360px typography & min-w-0 per Audit R8) */}
          <StatStrip columns={4} className="accounting-entry-reveal mb-6" data-testid="recurring-sales-kpis">
            <StatCard
              label={t('kpi.activeSchedules')}
              value={
                <span className="tabular-nums">
                  {String(summary?.activeScheduleCount ?? items.filter((i) => i.status === 'active').length)}
                </span>
              }
              hint={t('kpi.activeSchedulesHint', {
                paused: String(summary?.pausedScheduleCount ?? 0),
                ended: String(summary?.endedScheduleCount ?? 0),
              })}
              active={statusFilter === 'active'}
              onClick={() => setStatusFilter((cur) => (cur === 'active' ? 'all' : 'active'))}
              className="accounting-card-hover min-w-0"
              data-testid="recurring-sales-kpi-active"
            />
            <StatCard
              label={t('kpi.dueIn7d')}
              value={
                <span
                  className={cn(
                    'tabular-nums',
                    (summary?.dueTodayCount ?? 0) > 0 && 'text-warning',
                  )}
                >
                  {String(summary?.dueWithinHorizonCount ?? 0)}
                </span>
              }
              hint={t('kpi.dueIn7dHint', {
                today: String(summary?.dueTodayCount ?? 0),
                total: f.money(summary?.dueWithinHorizonTotal ?? '0'),
              })}
              className="min-w-0"
              data-testid="recurring-sales-kpi-due7d"
            />
            <StatCard
              label={t('kpi.unissuedDrafts')}
              value={
                <span
                  className={cn(
                    'tabular-nums',
                    (summary?.overdueUnissuedDraftCount ?? 0) > 0 && 'text-destructive',
                  )}
                >
                  {String(summary?.unissuedDraftCount ?? 0)}
                </span>
              }
              hint={t('kpi.unissuedDraftsHint', {
                overdue: String(summary?.overdueUnissuedDraftCount ?? 0),
                total: f.money(summary?.unissuedDraftTotal ?? '0'),
              })}
              className="min-w-0"
              data-testid="recurring-sales-kpi-unissued"
            />
            <StatCard
              label={t('kpi.monthlyEstimated')}
              value={
                <MoneyText className="text-base sm:text-xl lg:text-2xl whitespace-normal break-words sm:whitespace-nowrap">
                  {f.money(monthlyEstimatedVnd)}
                </MoneyText>
              }
              hint={t('kpi.monthlyEstimatedHint')}
              className="min-w-0"
              data-testid="recurring-sales-kpi-monthly"
            />
          </StatStrip>

          {/* Inline Read-Only Ly Billing Brief (ProposalSurface + CoworkerAttribution ONLY; zero chat buttons per #1210) */}
          {brief && (
            <ProposalSurface
              as="section"
              proposed={briefAiUsed}
              className="accounting-panel-reveal mb-6"
              data-testid="recurring-sales-ly-brief"
              data-ai-mode={briefAiUsed ? 'ai' : 'fallback'}
            >
              <CoworkerAttribution
                coworker="finance"
                title={t('brief.title')}
                titleAs="h2"
                badgeLabel={briefAiUsed ? t('brief.aiBadge') : t('brief.fallbackBadge')}
                badgeVariant={briefAiUsed ? 'proposal' : 'secondary'}
                source={briefAiUsed ? t('brief.sourceAi') : t('brief.sourceFallback')}
                tag={briefAiUsed ? 'ai' : 'rule'}
              />
              <p
                className="mt-2.5 text-sm leading-relaxed text-foreground"
                data-testid="recurring-sales-brief-text"
              >
                {briefBodyText}
              </p>
              {summary && (summary.unissuedDraftCount > 0 || summary.failedRunCount > 0) && (
                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/70 pt-3">
                  {summary.unissuedDraftCount > 0 && (
                    <Link
                      to="/$slug/sales-invoices"
                      params={{ slug }}
                      className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
                      data-testid="recurring-sales-brief-drafts-link"
                    >
                      {t('brief.reviewDraftsLink', { count: String(summary.unissuedDraftCount) })}
                    </Link>
                  )}
                  {summary.failedRunCount > 0 && (
                    <Badge variant="destructive" className="accounting-status-badge" data-testid="recurring-sales-brief-failed-badge">
                      {t('brief.failedRunsBadge', { count: String(summary.failedRunCount) })}
                    </Badge>
                  )}
                </div>
              )}
            </ProposalSurface>
          )}

          {/* Filter Strip, Cadence Pills, CSV Export & Filtered MRR Summary */}
          <Card className="mb-4 p-3 sm:p-4" data-testid="recurring-sales-filters">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div role="group" aria-labelledby={filterGroupId} className="flex flex-wrap items-center gap-1.5">
                  <span id={filterGroupId} className="sr-only">
                    {t('filters.groupLabel')}
                  </span>
                  {RECURRING_SALES_FILTERS.map((key) => (
                    <Button
                      key={key}
                      type="button"
                      size="sm"
                      variant={statusFilter === key ? 'default' : 'outline'}
                      aria-pressed={statusFilter === key}
                      className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => setStatusFilter(key)}
                      data-testid={`recurring-sales-filter-${key}`}
                    >
                      {t(`filters.${key}`)}
                    </Button>
                  ))}
                </div>
                <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                  <div className="min-w-0 flex-1 sm:w-64 sm:flex-none">
                    <Label htmlFor={searchInputId} className="sr-only">
                      {t('filters.searchLabel')}
                    </Label>
                    <Input
                      id={searchInputId}
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder={isGlobalOrg ? t('intl.searchPlaceholder') : t('filters.searchPlaceholder')}
                      className="min-h-11 pointer-coarse:min-h-11"
                      data-testid="recurring-sales-search"
                    />
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    disabled={visibleItems.length === 0}
                    aria-label={t('csv.exportAria', { count: visibleItems.length })}
                    onClick={handleExportCsv}
                    data-testid="recurring-sales-export-csv"
                  >
                    {t('csv.export')}
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
                <div
                  role="group"
                  aria-labelledby={cadenceFilterGroupId}
                  className="flex flex-wrap items-center gap-1.5"
                  data-testid="recurring-sales-cadence-filters"
                >
                  <span id={cadenceFilterGroupId} className="sr-only">
                    {t('filters.cadenceGroupLabel')}
                  </span>
                  {RECURRING_SALES_CADENCE_FILTERS.map((key) => {
                    const active = cadenceFilter === key;
                    const label =
                      key === 'all'
                        ? t('filters.cadenceAll', { count: String(cadenceCounts.all) })
                        : key === 'monthly'
                          ? t('filters.cadenceMonthly', { count: String(cadenceCounts.monthly) })
                          : key === 'quarterly'
                            ? t('filters.cadenceQuarterly', { count: String(cadenceCounts.quarterly) })
                            : t('filters.cadenceYearly', { count: String(cadenceCounts.yearly) });
                    return (
                      <Button
                        key={key}
                        type="button"
                        size="sm"
                        variant={active ? 'default' : 'outline'}
                        aria-pressed={active}
                        className="min-h-11 pointer-coarse:min-h-11 tabular-nums focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={() => setCadenceFilter(key)}
                        data-testid={`recurring-sales-cadence-filter-${key}`}
                      >
                        {label}
                      </Button>
                    );
                  })}
                </div>
                {hasActiveFilters && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={resetFilters}
                    data-testid="recurring-sales-clear-filters"
                  >
                    {t('filters.clear')}
                  </Button>
                )}
              </div>

              {canWrite && items.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
                  <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                    <Label htmlFor={generateMonthInputId} className="text-xs font-medium text-muted-foreground">
                      {t('actions.generateMonthLabel')}
                    </Label>
                    <Input
                      id={generateMonthInputId}
                      type="month"
                      value={selectedMonth}
                      onChange={(e) => setSelectedMonth(e.target.value)}
                      className="min-h-11 pointer-coarse:min-h-11 w-full sm:w-44 tabular-nums"
                      data-testid="recurring-sales-generate-month"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                      disabled={!/^20\d{2}-(0[1-9]|1[0-2])$/.test(selectedMonth) || generateForMonthMutation.isPending}
                      loading={generateForMonthMutation.isPending}
                      onClick={() => generateForMonthMutation.mutate(selectedMonth)}
                      data-testid="recurring-sales-generate-for-month"
                    >
                      {t('actions.generateForMonth')}
                    </Button>
                  </div>
                </div>
              )}

              {items.length > 0 && (
                <div
                  data-testid="recurring-sales-summary-strip"
                  className="accounting-panel-reveal flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-border/70 pt-3 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <p
                      role="status"
                      aria-live="polite"
                      data-testid="recurring-sales-live-status"
                      className="text-muted-foreground tabular-nums"
                    >
                      {t('summary.showing', {
                        shown: String(visibleItems.length),
                        total: String(items.length),
                      })}
                      {exportAnnouncement ? ` · ${exportAnnouncement}` : ''}
                    </p>
                    {filteredSummary.byCurrency.length > 1 && (
                      <span
                        data-testid="recurring-sales-summary-mixed-currencies"
                        className="text-subtle-foreground"
                      >
                        {t('summary.mixedCurrencies')}
                      </span>
                    )}
                  </div>
                  <dl className="flex flex-wrap items-center gap-x-5 gap-y-1">
                    <div className="flex flex-wrap items-baseline gap-1.5">
                      <dt className="text-subtle-foreground">{t('summary.cycleTotal')}:</dt>
                      <dd
                        data-testid="recurring-sales-summary-cycle-total"
                        className="font-medium text-foreground tabular-nums"
                      >
                        {filteredSummary.byCurrency.length === 0 ? (
                          <MoneyText>{f.money('0')}</MoneyText>
                        ) : (
                          filteredSummary.byCurrency.map((group, idx) => (
                            <span
                              key={group.currency}
                              data-testid={`recurring-sales-summary-cycle-${group.currency}`}
                            >
                              {idx > 0 ? ' · ' : ''}
                              <MoneyText>{f.money(group.cycleTotal, group.currency)}</MoneyText>
                            </span>
                          ))
                        )}
                      </dd>
                    </div>
                    <div className="flex flex-wrap items-baseline gap-1.5">
                      <dt className="text-subtle-foreground">{t('summary.estimatedMrr')}:</dt>
                      <dd
                        data-testid="recurring-sales-summary-mrr"
                        className="font-semibold text-foreground tabular-nums"
                      >
                        {filteredSummary.byCurrency.length === 0 ? (
                          <MoneyText>{f.money('0')}</MoneyText>
                        ) : (
                          filteredSummary.byCurrency.map((group, idx) => (
                            <span
                              key={group.currency}
                              data-testid={`recurring-sales-summary-mrr-${group.currency}`}
                            >
                              {idx > 0 ? ' · ' : ''}
                              <MoneyText>{f.money(group.estimatedMrr, group.currency)}</MoneyText>
                            </span>
                          ))
                        )}
                      </dd>
                    </div>
                  </dl>
                </div>
              )}
            </div>
          </Card>

          {/* Schedule Table (DataTable stacked for 360-390px mobile cards, >= 44px touch targets) */}
          {items.length === 0 ? (
            <Empty
              title={t('empty.title')}
              hint={t('empty.hint')}
              action={
                canWrite ? (
                  <Button
                    type="button"
                    className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={openCreateSheet}
                    data-testid="recurring-sales-empty-new"
                  >
                    {t('actions.newSchedule')}
                  </Button>
                ) : undefined
              }
            />
          ) : visibleItems.length === 0 ? (
            <Empty
              title={t('empty.noMatchTitle')}
              hint={t('empty.noMatchHint')}
              compact
              action={
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={resetFilters}
                  data-testid="recurring-sales-empty-clear-filters"
                >
                  {t('filters.clear')}
                </Button>
              }
            />
          ) : (
            <div className="accounting-table-region accounting-stacked-cv">
            <DataTable
              stacked
              head={[
                t('table.scheduleBuyer'),
                t('table.cadenceNextRun'),
                t('table.amount'),
                t('table.status'),
                t('table.actions'),
              ]}
              numeric={[2]}
            >
              {visibleItems.map((schedule) => {
                const isBusy = busyScheduleId === schedule.id;
                const seriesSymbol = schedule.seriesId ? seriesSymbolById.get(schedule.seriesId) : null;
                return (
                  <TableRow key={schedule.id} data-testid={`recurring-sales-row-${schedule.id}`}>
                    <TableCell data-label={t('table.scheduleBuyer')}>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="font-medium text-foreground">{schedule.name}</p>
                          {schedule.attachPaymentLink && !isGlobalOrg && (
                            <Badge variant="secondary" className="text-xs" data-testid="recurring-sales-payment-link-badge">
                              {t('table.paymentLinkBadge')}
                            </Badge>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {schedule.buyer.name ?? t('buyer.consumerFallback')}
                          {schedule.buyer.taxCode ? ` · ${schedule.buyer.taxCode}` : ''}
                          {seriesSymbol ? ` · ${seriesSymbol}` : ''}
                        </p>
                      </div>
                    </TableCell>
                    <TableCell data-label={t('table.cadenceNextRun')}>
                      <div className="text-sm text-foreground">
                        {t(`cadence.${schedule.cadence}`)} · {t('table.dayOfMonth', { day: String(schedule.dayOfMonth) })}
                      </div>
                      <div className="text-xs text-muted-foreground tabular-nums">
                        {schedule.nextRunOn
                          ? t('table.nextRun', { date: f.date(schedule.nextRunOn) })
                          : t('table.noNextRun')}
                        {schedule.lastRunOn ? ` · ${t('table.lastRun', { date: f.date(schedule.lastRunOn) })}` : ''}
                      </div>
                    </TableCell>
                    <TableCell data-label={t('table.amount')} className={NUM}>
                      <MoneyText>{f.money(schedule.total, schedule.currency?.trim() || undefined)}</MoneyText>
                    </TableCell>
                    <TableCell data-label={t('table.status')}>
                      <Badge variant={recurringStatusBadgeVariant(schedule.status)} className="accounting-status-badge">
                        {t(`status.${schedule.status}`)}
                      </Badge>
                    </TableCell>
                    <TableCell data-label={t('table.actions')}>
                      <div className="flex flex-wrap items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                          aria-label={t('actions.scopedLabel', { action: t('actions.history'), target: schedule.name })}
                          onClick={() => setHistoryScheduleId(schedule.id)}
                          data-testid={`recurring-sales-history-${schedule.id}`}
                        >
                          {t('actions.history')}
                        </Button>
                        {canWrite && schedule.status !== 'ended' && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                            disabled={isBusy}
                            loading={runNowMutation.isPending && busyScheduleId === schedule.id}
                            aria-label={t('actions.scopedLabel', { action: t('actions.runNow'), target: schedule.name })}
                            onClick={() => runNowMutation.mutate(schedule)}
                            data-testid={`recurring-sales-run-${schedule.id}`}
                          >
                            {t('actions.runNow')}
                          </Button>
                        )}
                        {canWrite && schedule.status !== 'ended' && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                            disabled={isBusy}
                            loading={statusMutation.isPending && busyScheduleId === schedule.id}
                            aria-label={t('actions.scopedLabel', {
                              action: schedule.status === 'active' ? t('actions.pause') : t('actions.resume'),
                              target: schedule.name,
                            })}
                            onClick={() =>
                              statusMutation.mutate({
                                id: schedule.id,
                                status: schedule.status === 'active' ? 'paused' : 'active',
                              })
                            }
                            data-testid={`recurring-sales-toggle-${schedule.id}`}
                          >
                            {schedule.status === 'active' ? t('actions.pause') : t('actions.resume')}
                          </Button>
                        )}
                        {canWrite && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                            disabled={isBusy}
                            aria-label={t('actions.scopedLabel', { action: t('actions.edit'), target: schedule.name })}
                            onClick={() => openEditSheet(schedule)}
                            data-testid={`recurring-sales-edit-${schedule.id}`}
                          >
                            {t('actions.edit')}
                          </Button>
                        )}
                        {canDelete && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="min-h-11 pointer-coarse:min-h-11 text-destructive hover:text-destructive focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                            disabled={isBusy}
                            aria-label={t('actions.scopedLabel', { action: t('actions.delete'), target: schedule.name })}
                            onClick={() => setDeleteTarget(schedule)}
                            data-testid={`recurring-sales-delete-${schedule.id}`}
                          >
                            {t('actions.delete')}
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </DataTable>
            </div>
          )}
        </>
      )}

      {/* Create / Edit Schedule PeekSheet (uses SheetBody & SheetFooter / PhoneActionBar internally) */}
      <PeekSheet
        open={formOpen}
        onClose={() => setFormOpen(false)}
        peekId="recurring-sales-form"
        size="wide"
        title={formState.id ? t('form.editTitle') : t('form.createTitle')}
        description={t('form.description')}
        data-testid="recurring-sales-form-sheet"
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setFormOpen(false)}
              disabled={saveMutation.isPending}
            >
              {t('actions.cancel')}
            </Button>
            <Button
              type="submit"
              form={formId}
              className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              loading={saveMutation.isPending}
              data-testid="recurring-sales-form-submit"
            >
              {formState.id ? t('actions.saveChanges') : t('actions.createSchedule')}
            </Button>
          </>
        }
      >
        <form id={formId} ref={formRef} onSubmit={handleSubmitForm} className="space-y-5" noValidate>
          {saveMutation.error && (
            <div
              ref={formErrorRef}
              tabIndex={-1}
              className="accounting-panel-reveal outline-hidden focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              role="alert"
              data-testid="recurring-sales-form-error"
            >
              <ErrorText>{errorMessage(saveMutation.error)}</ErrorText>
            </div>
          )}
          {/* Schedule Basics */}
          <div className="space-y-3">
            <h3 className="text-sm font-medium text-foreground">{t('form.sectionSchedule')}</h3>
            <div className="space-y-1.5">
              <Label htmlFor={nameId}>{t('form.nameLabel')}</Label>
              <Input
                id={nameId}
                value={formState.name}
                onChange={(e) => setFormState((prev) => ({ ...prev, name: e.target.value }))}
                placeholder={t('form.namePlaceholder')}
                aria-invalid={Boolean(formErrors.name)}
                aria-describedby={formErrors.name ? fieldErrorId(nameErrId) : undefined}
                className="min-h-11 pointer-coarse:min-h-11"
                data-testid="recurring-sales-input-name"
              />
              {formErrors.name && (
                <FieldError id={nameErrId}>{t('form.errors.nameRequired')}</FieldError>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={cadenceId}>{t('form.cadenceLabel')}</Label>
                <NativeSelect
                  id={cadenceId}
                  value={formState.cadence}
                  onChange={(e) =>
                    setFormState((prev) => ({
                      ...prev,
                      cadence: e.target.value as RecurringSalesInvoiceCadence,
                    }))
                  }
                  className="min-h-11 pointer-coarse:min-h-11"
                  data-testid="recurring-sales-input-cadence"
                >
                  {RECURRING_SALES_INVOICE_CADENCES.map((c) => (
                    <NativeSelectOption key={c} value={c}>
                      {t(`cadence.${c}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={dayOfMonthId}>{t('form.dayOfMonthLabel')}</Label>
                <Input
                  id={dayOfMonthId}
                  type="number"
                  min={1}
                  max={31}
                  value={formState.dayOfMonth}
                  onChange={(e) => setFormState((prev) => ({ ...prev, dayOfMonth: e.target.value }))}
                  aria-invalid={Boolean(formErrors.dayOfMonth)}
                  aria-describedby={formErrors.dayOfMonth ? fieldErrorId(dayOfMonthErrId) : undefined}
                  className="min-h-11 pointer-coarse:min-h-11 tabular-nums"
                  data-testid="recurring-sales-input-day"
                />
                {formErrors.dayOfMonth && (
                  <FieldError id={dayOfMonthErrId}>{t('form.errors.dayOfMonthInvalid')}</FieldError>
                )}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={startDateId}>{t('form.startDateLabel')}</Label>
                <DateInput
                  id={startDateId}
                  value={formState.startDate}
                  onChange={(val) => setFormState((prev) => ({ ...prev, startDate: val }))}
                  aria-invalid={Boolean(formErrors.startDate)}
                  aria-describedby={formErrors.startDate ? fieldErrorId(startDateErrId) : undefined}
                  inputClassName="min-h-11 pointer-coarse:min-h-11"
                  data-testid="recurring-sales-input-start-date"
                />
                {formErrors.startDate && (
                  <FieldError id={startDateErrId}>{t('form.errors.startDateRequired')}</FieldError>
                )}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={endDateId}>{t('form.endDateLabel')}</Label>
                <DateInput
                  id={endDateId}
                  value={formState.endDate}
                  onChange={(val) => setFormState((prev) => ({ ...prev, endDate: val }))}
                  aria-invalid={Boolean(formErrors.endDate)}
                  aria-describedby={formErrors.endDate ? fieldErrorId(endDateErrId) : undefined}
                  inputClassName="min-h-11 pointer-coarse:min-h-11"
                  data-testid="recurring-sales-input-end-date"
                />
                {formErrors.endDate && (
                  <FieldError id={endDateErrId}>{t('form.errors.endDateBeforeStart')}</FieldError>
                )}
              </div>
            </div>

            {!isGlobalOrg && (
              <div className="space-y-1.5">
                <Label htmlFor={seriesId}>{t('form.seriesLabel')}</Label>
                <NativeSelect
                  id={seriesId}
                  value={formState.seriesId}
                  onChange={(e) => setFormState((prev) => ({ ...prev, seriesId: e.target.value }))}
                  className="min-h-11 pointer-coarse:min-h-11"
                  data-testid="recurring-sales-input-series"
                >
                  <NativeSelectOption value="">{t('form.seriesDefaultOption')}</NativeSelectOption>
                  {seriesList.map((s) => (
                    <NativeSelectOption key={s.id} value={s.id}>
                      {s.symbol}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}

            {!isGlobalOrg && (
              <div className="space-y-1 pt-1">
                <div className="flex min-h-11 items-center gap-2.5">
                  <Checkbox
                    id={attachPaymentLinkId}
                    checked={formState.attachPaymentLink}
                    onCheckedChange={(checked) =>
                      setFormState((prev) => ({ ...prev, attachPaymentLink: checked === true }))
                    }
                    data-testid="recurring-sales-input-attach-payment-link"
                  />
                  <Label htmlFor={attachPaymentLinkId} className="cursor-pointer text-sm font-normal text-foreground">
                    {t('form.attachPaymentLinkLabel')}
                  </Label>
                </div>
                <p className="pl-6.5 text-xs text-muted-foreground">{t('form.attachPaymentLinkHint')}</p>
              </div>
            )}
          </div>

          {/* Buyer Details */}
          <div className="space-y-3 border-t border-border pt-4">
            <h3 className="text-sm font-medium text-foreground">{t('form.sectionBuyer')}</h3>
            {customers.length > 0 && (
              <div className="space-y-1.5">
                <Label htmlFor={customerPickId}>{t('form.pickCustomerLabel')}</Label>
                <NativeSelect
                  id={customerPickId}
                  value={formState.buyerPartyId ?? ''}
                  onChange={(e) => {
                    const picked = customers.find((c) => c.id === e.target.value);
                    if (!picked) {
                      setFormState((prev) => ({ ...prev, buyerPartyId: null }));
                      return;
                    }
                    setFormState((prev) => ({
                      ...prev,
                      buyerKind: picked.taxCode ? 'business' : prev.buyerKind,
                      buyerPartyId: picked.id,
                      buyerName: picked.name,
                      buyerTaxCode: picked.taxCode ?? '',
                      buyerAddress: picked.address ?? '',
                      buyerEmail: picked.email ?? '',
                    }));
                  }}
                  className="min-h-11 pointer-coarse:min-h-11"
                  data-testid="recurring-sales-pick-customer"
                >
                  <NativeSelectOption value="">{t('form.pickCustomerPlaceholder')}</NativeSelectOption>
                  {customers.map((c) => (
                    <NativeSelectOption key={c.id} value={c.id}>
                      {c.name}
                      {c.taxCode ? ` (${c.taxCode})` : ''}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor={buyerKindId}>{t('form.buyerKindLabel')}</Label>
              <NativeSelect
                id={buyerKindId}
                value={formState.buyerKind}
                onChange={(e) =>
                  setFormState((prev) => ({
                    ...prev,
                    buyerKind: e.target.value as BuyerKind,
                  }))
                }
                className="min-h-11 pointer-coarse:min-h-11"
                data-testid="recurring-sales-input-buyer-kind"
              >
                {BUYER_KINDS.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`buyer.kind.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            {formState.buyerKind !== 'consumer' && (
              <>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={buyerNameId}>{t('form.buyerNameLabel')}</Label>
                    <Input
                      id={buyerNameId}
                      value={formState.buyerName}
                      onChange={(e) => setFormState((prev) => ({ ...prev, buyerName: e.target.value }))}
                      aria-invalid={Boolean(formErrors.buyerName)}
                      aria-describedby={formErrors.buyerName ? fieldErrorId(buyerNameErrId) : undefined}
                      className="min-h-11 pointer-coarse:min-h-11"
                      data-testid="recurring-sales-input-buyer-name"
                    />
                    {formErrors.buyerName && (
                      <FieldError id={buyerNameErrId}>{t('form.errors.buyerNameRequired')}</FieldError>
                    )}
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={buyerTaxCodeId}>{isGlobalOrg ? t('intl.buyerTaxId') : t('form.buyerTaxCodeLabel')}</Label>
                    <Input
                      id={buyerTaxCodeId}
                      value={formState.buyerTaxCode}
                      onChange={(e) => setFormState((prev) => ({ ...prev, buyerTaxCode: e.target.value }))}
                      className="min-h-11 pointer-coarse:min-h-11 tabular-nums"
                      data-testid="recurring-sales-input-buyer-taxcode"
                    />
                  </div>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor={buyerAddressId}>{t('form.buyerAddressLabel')}</Label>
                    <Input
                      id={buyerAddressId}
                      value={formState.buyerAddress}
                      onChange={(e) => setFormState((prev) => ({ ...prev, buyerAddress: e.target.value }))}
                      className="min-h-11 pointer-coarse:min-h-11"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={buyerEmailId}>{t('form.buyerEmailLabel')}</Label>
                    <Input
                      id={buyerEmailId}
                      type="email"
                      value={formState.buyerEmail}
                      onChange={(e) => setFormState((prev) => ({ ...prev, buyerEmail: e.target.value }))}
                      aria-invalid={Boolean(formErrors.buyerEmail)}
                      aria-describedby={formErrors.buyerEmail ? fieldErrorId(buyerEmailErrId) : undefined}
                      className="min-h-11 pointer-coarse:min-h-11"
                    />
                    {formErrors.buyerEmail && (
                      <FieldError id={buyerEmailErrId}>{t('form.errors.buyerEmailTooShort')}</FieldError>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>

          {/* Line Items */}
          <div className="space-y-3 border-t border-border pt-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-foreground">{t('form.sectionLines')}</h3>
              {formState.lines.length < RECURRING_SALES_LINES_MAX && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() =>
                    setFormState((prev) => ({ ...prev, lines: [...prev.lines, blankRecurringLine(isGlobalOrg)] }))
                  }
                  data-testid="recurring-sales-add-line"
                >
                  {t('form.addLine')}
                </Button>
              )}
            </div>

            {formErrors.lines && (
              <FieldError id={linesErrId}>{formErrors.lines === 'taxRate' ? t('intl.taxRateInvalid') : t('form.errors.linesInvalid')}</FieldError>
            )}

            <div className="space-y-3">
              {formState.lines.map((line, index) => {
                const descId = `${formId}-line-desc-${line.id}`;
                const unitId = `${formId}-line-unit-${line.id}`;
                const qtyId = `${formId}-line-qty-${line.id}`;
                const priceId = `${formId}-line-price-${line.id}`;
                const vatId = `${formId}-line-vat-${line.id}`;
                return (
                  <div
                    key={line.id}
                    className="space-y-2.5 rounded-lg border border-border p-3"
                    data-testid={`recurring-sales-line-${index}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-muted-foreground">
                        {t('form.lineTitle', { index: String(index + 1) })}
                      </span>
                      {formState.lines.length > 1 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11 pointer-coarse:min-h-11 text-destructive hover:text-destructive focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                          aria-label={t('form.removeLineAria', { index: String(index + 1) })}
                          onClick={() =>
                            setFormState((prev) => ({
                              ...prev,
                              lines: prev.lines.filter((_, i) => i !== index),
                            }))
                          }
                          data-testid={`recurring-sales-remove-line-${index}`}
                        >
                          {t('form.removeLine')}
                        </Button>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={descId}>{t('form.lineDescription')}</Label>
                      <Input
                        id={descId}
                        value={line.description}
                        onChange={(e) => updateLine(index, { description: e.target.value })}
                        placeholder={t('form.lineDescriptionPlaceholder')}
                        aria-invalid={Boolean(formErrors.lines && line.description.trim() === '')}
                        aria-describedby={formErrors.lines ? fieldErrorId(linesErrId) : undefined}
                        className="min-h-11 pointer-coarse:min-h-11"
                      />
                    </div>
                    <div className="grid gap-2.5 sm:grid-cols-4">
                      <div className="space-y-1.5">
                        <Label htmlFor={unitId}>{t('form.lineUnit')}</Label>
                        <Input
                          id={unitId}
                          value={line.unit}
                          onChange={(e) => updateLine(index, { unit: e.target.value })}
                          placeholder={t('form.lineUnitPlaceholder')}
                          className="min-h-11 pointer-coarse:min-h-11"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor={qtyId}>{t('form.lineQuantity')}</Label>
                        <DecimalInput
                          id={qtyId}
                          value={line.quantity}
                          onChange={(val) => updateLine(index, { quantity: val })}
                          aria-invalid={Boolean(
                            formErrors.lines && isRecurringLineQuantityInvalid(line.quantity, localeSetting),
                          )}
                          aria-describedby={formErrors.lines ? fieldErrorId(linesErrId) : undefined}
                          className="min-h-11 pointer-coarse:min-h-11 tabular-nums"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor={priceId}>{t('form.lineUnitPrice', { currency: formCurrency })}</Label>
                        <DecimalInput
                          id={priceId}
                          value={line.unitPrice}
                          onChange={(val) => updateLine(index, { unitPrice: val })}
                          aria-invalid={Boolean(
                            formErrors.lines && isRecurringLineUnitPriceInvalid(line.unitPrice, localeSetting),
                          )}
                          aria-describedby={formErrors.lines ? fieldErrorId(linesErrId) : undefined}
                          className="min-h-11 pointer-coarse:min-h-11 tabular-nums"
                        />
                      </div>
                      <RecurringLineTaxField
                        id={vatId}
                        value={line.vatRate}
                        onChange={(vatRate) => updateLine(index, { vatRate })}
                        isInternational={isGlobalOrg}
                        invalid={Boolean(formErrors.lines && normalizeIntlTaxRate(line.vatRate) === null)}
                        describedBy={formErrors.lines ? fieldErrorId(linesErrId) : undefined}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Live Decimal Preview Totals */}
            <div
              className="rounded-lg bg-muted/40 p-3 text-sm"
              data-testid="recurring-sales-form-totals"
            >
              <div className="flex items-center justify-between text-muted-foreground">
                <span>{t('form.subtotal')}</span>
                <MoneyText>{f.money(draftTotals.subtotal, formCurrency)}</MoneyText>
              </div>
              <div className="mt-1 flex items-center justify-between text-muted-foreground">
                <span>{isGlobalOrg ? t('intl.taxAmount') : t('form.vatAmount')}</span>
                <MoneyText>{f.money(draftTotals.vatAmount, formCurrency)}</MoneyText>
              </div>
              <div className="mt-1.5 flex items-center justify-between border-t border-border/70 pt-1.5 font-medium text-foreground">
                <span>{t('form.total')}</span>
                <MoneyText>{f.money(draftTotals.total, formCurrency)}</MoneyText>
              </div>
            </div>
          </div>

          {/* Note */}
          <div className="space-y-1.5 border-t border-border pt-4">
            <Label htmlFor={noteId}>{t('form.noteLabel')}</Label>
            <Textarea
              id={noteId}
              rows={2}
              value={formState.note}
              onChange={(e) => setFormState((prev) => ({ ...prev, note: e.target.value }))}
              placeholder={t('form.notePlaceholder')}
            />
          </div>
        </form>
      </PeekSheet>

      {/* Run History PeekSheet */}
      <PeekSheet
        open={Boolean(historyScheduleId)}
        onClose={() => setHistoryScheduleId(null)}
        peekId="recurring-sales-history"
        size="default"
        title={detailQuery.data ? detailQuery.data.name : t('history.title')}
        description={t('history.description')}
        data-testid="recurring-sales-history-sheet"
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setHistoryScheduleId(null)}
            >
              {t('actions.close')}
            </Button>
            {canWrite && detailQuery.data && detailQuery.data.status !== 'ended' && (
              <Button
                type="button"
                className="min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                loading={runNowMutation.isPending && busyScheduleId === detailQuery.data.id}
                onClick={() => {
                  if (detailQuery.data) runNowMutation.mutate(detailQuery.data);
                }}
                data-testid="recurring-sales-history-run-now"
              >
                {t('actions.runNow')}
              </Button>
            )}
          </>
        }
      >
        {detailQuery.isError ? (
          <LoadError
            error={detailQuery.error}
            refetch={() => void detailQuery.refetch()}
            isFetching={detailQuery.isFetching}
          />
        ) : detailQuery.isPending || !detailQuery.data ? (
          <div className="accounting-shimmer">
            <RowsSkeleton rows={3} className="mt-0" />
          </div>
        ) : detailQuery.data.runs.length === 0 ? (
          <Empty title={t('history.emptyTitle')} hint={t('history.emptyHint')} compact />
        ) : (
          <ul className="space-y-2.5" data-testid="recurring-sales-history-list">
            {detailQuery.data.runs.map((run: RecurringSalesInvoiceRun) => (
              <li
                key={run.id}
                className="rounded-lg border border-border p-3 text-sm"
                data-testid={`recurring-sales-run-item-${run.id}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground tabular-nums">
                    {run.billingPeriod}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={recurringRunStatusBadgeVariant(run.status)} className="accounting-status-badge">
                      {t(`history.runStatus.${run.status}`)}
                    </Badge>
                    {run.einvoiceDraftState && (
                      <Badge variant="secondary" className="accounting-status-badge">
                        {t('history.draftState', {
                          state: isKnownDraftState(run.einvoiceDraftState)
                            ? isGlobalOrg && run.einvoiceDraftState === 'pending'
                              ? t('intl.draftPending')
                              : t(`history.draftStates.${run.einvoiceDraftState}`)
                            : run.einvoiceDraftState,
                        })}
                      </Badge>
                    )}
                  </div>
                </div>
                <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                  {f.date(run.runDate)} · {t(`history.trigger.${run.triggerKind}`)}
                </p>
                {run.errorCode && (
                  <p className="mt-1 text-xs text-destructive" role="alert">
                    {t('history.errorCode', { code: run.errorCode })}
                  </p>
                )}
                {run.einvoiceDraftId && (
                  <div className="mt-2">
                    <Link
                      to="/$slug/sales-invoices"
                      params={{ slug }}
                      className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 pointer-coarse:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring')}
                      data-testid={`recurring-sales-run-draft-link-${run.id}`}
                    >
                      {t('actions.viewGeneratedDraft')}
                    </Link>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </PeekSheet>

      {/* Delete ConfirmDialog with finalFocus */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null);
        }}
        finalFocus={topFocusRef}
        title={t('deleteDialog.title')}
        description={t('deleteDialog.description', { name: deleteTarget?.name ?? '' })}
        confirm={t('deleteDialog.confirm')}
        cancel={t('actions.cancel')}
        destructive
        onConfirm={() => {
          if (deleteTarget) deleteMutation.mutate(deleteTarget);
        }}
      />
    </PageCanvas>
  );
}
