import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearch } from '@tanstack/react-router';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { isGlobalPack } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Menu, MenuChevron, MenuContent, MenuItem, MenuTrigger } from '@ludy/ui/components/menu';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { DateInput } from '../components/date-input.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { RecordNotesPanel, notesInstalled } from '../components/notes-panel.tsx';
import { MisaCheckPanel } from '../components/misa-check-panel.tsx';
import { ExportLifecycleGuardBanner, isEinvoiceLifecycleExportBlockedError } from '../components/finance/export-lifecycle-guard-banner.tsx';
import { ExportTemplateDrawer } from '../components/export-template-drawer.tsx';
import { Empty, ErrorText, LoadError, PageCanvas, PageHeader } from '../components/ui.tsx';
import { apiFetch, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { isZeroAmount } from '../lib/decimal.ts';
import {
  JOURNAL_SEARCH_MAX_LENGTH,
  JOURNAL_SOURCE_FILTERS,
  buildJournalCsv,
  countJournalSources,
  downloadJournalCsv,
  filterJournalEntries,
  journalCsvFilename,
  summarizeJournalEntries,
  type JournalSourceFilter,
} from '../lib/journal-csv.ts';
import { exportQuery } from '../lib/legal-entity-choice.ts';
import { OPENING_BALANCE_SOURCE, canImportOpeningBalance } from '../lib/opening-balance.ts';
import { MAX_REASON_LENGTH, canAskReversal, defaultReversalDate, reversalErrorMessage, reversalFormError } from '../lib/reversal.ts';
import { canEnterVoucher } from '../lib/vouchers.ts';
import { InvoiceCorrections } from '../components/invoice-corrections.tsx';
import { JournalVoucherFormPanel } from './journal-voucher.tsx';
import { isCopyableJournalEntry, journalCopyOf, type JournalCopy } from '../lib/journal-voucher.ts';
import { YearClosingFormCard } from './year-closing.tsx';

interface Entry {
  id: string;
  entryDate: string;
  sourceType: string;
  document?: { direction: 'purchase' | 'sale'; series: string; number: string; partyName: string } | undefined;
}

// Asks for a reversal (#165): a proposal that an owner or admin approves like any posting (R3, four-eyes, fresh MFA).
// How many entries of the journal the page loads at a time (#8172).
const JOURNAL_PAGE = 100;

function ReversalForm({ entry, slug, onClose }: { entry: Entry; slug: string; onClose: () => void }) {
  const root = useTranslations();
  const locale = useLocale();
  const t = useTranslations('reversal');
  const f = useFormat();
  // An opening entry (#320) is reversed on its own date only; the kernel refuses any other.
  const opening = entry.sourceType === OPENING_BALANCE_SOURCE;
  const [entryDate, setEntryDate] = useState(() => (opening ? entry.entryDate : defaultReversalDate(entry.entryDate)));
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  // One key per form: a retry of the same request returns the same proposal.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  // Refreshes after a refusal too: one for a request already pending (REVERSAL_PENDING) makes the journal show it.
  const request = useMutation(orpc.inbox.request.mutationOptions({ onSettled: () => void queryClient.invalidateQueries() }));
  const problem = reversalFormError({ entryDate, reason }, entry.entryDate, root, f.date);
  // Refused because another request for the entry is pending: its proposal, one click away.
  const refusal = request.error as { code?: unknown; data?: { proposalId?: unknown } } | null;
  const pendingId = refusal?.code === 'REVERSAL_PENDING' && typeof refusal.data?.proposalId === 'string' ? refusal.data.proposalId : null;

  if (request.data) {
    return (
      <Alert role="status" aria-live="polite" className="accounting-panel-reveal mt-3">
        <AlertDescription>
          {t('created')}{' '}
          <Link
            to="/$slug/inbox/$id"
            params={{ slug, id: request.data.proposalId }}
            className="inline-flex items-center rounded-sm text-link underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
          >
            {t('viewProposal')}
          </Link>
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <form
      className="accounting-panel-reveal mt-3 space-y-3 rounded-lg border bg-muted/40 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (problem) return;
        request.mutate({ command: 'finance.journal.reverse', input: { entryId: entry.id, entryDate, reason: reason.trim() }, idempotencyKey });
      }}
    >
      <p className="text-sm text-muted-foreground">{t('intro')}</p>
      {entry.document && (
        <p className="text-sm text-warning">
          {entry.document.direction === 'sale'
            ? t('saleDocumentNote', {
                document: `${entry.document.series ? `${entry.document.series}-` : ''}${entry.document.number}`,
                customer: entry.document.partyName,
              })
            : t('documentNote', {
                document: `${entry.document.series ? `${entry.document.series}-` : ''}${entry.document.number}`,
                vendor: entry.document.partyName,
              })}
        </p>
      )}
      {opening && <p className="text-sm text-muted-foreground">{t('openingNote', { date: f.date(entry.entryDate) })}</p>}
      <label className="block text-xs">
        <span className="text-subtle-foreground">{t('date')}</span>
        <DateInput
          required
          min={entry.entryDate}
          {...(opening ? { max: entry.entryDate, readOnly: true } : {})}
          value={entryDate}
          onChange={setEntryDate}
          className="mt-1 w-44"
          inputClassName="max-md:min-h-11"
        />
      </label>
      <label className="block text-xs">
        <span className="text-subtle-foreground">{t('reason')}</span>
        <Input
          required
          maxLength={MAX_REASON_LENGTH}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="mt-1 max-md:min-h-11"
          placeholder={t('reasonPlaceholder')}
        />
      </label>
      {touched && problem && <ErrorText>{problem}</ErrorText>}
      {request.error && <ErrorText>{reversalErrorMessage(request.error, root, locale)}</ErrorText>}
      {pendingId && (
        <Link
          to="/$slug/inbox/$id"
          params={{ slug, id: pendingId }}
          className="inline-flex items-center rounded-sm text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
        >
          {t('viewProposal')}
        </Link>
      )}
      <div className="flex gap-2">
        <Button loading={request.isPending} type="submit" className="max-md:min-h-11">
          {t('submit')}
        </Button>
        <Button type="button" variant="ghost" className="max-md:min-h-11" onClick={onClose} disabled={request.isPending}>
          {root('common.cancel')}
        </Button>
      </div>
    </form>
  );
}

// An entry's notes (#1672), opened under it: the notes linked to this voucher and "Thêm ghi chú".
function EntryNotes({ entry, slug }: { entry: { id: string; entryDate: string; description: string; voucher?: { code: string } | null | undefined }; slug: string }) {
  const tn = useTranslations('notes');
  const f = useFormat();
  const [open, setOpen] = useState(false);
  const name = entry.voucher?.code ?? `${entry.description} (${f.date(entry.entryDate)})`;
  return (
    <div className="mt-2">
      <div className="flex justify-end">
        <Button
          variant="ghost"
          size="sm"
          className="border border-transparent hover:border-border focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-label={tn('panel.toggleOf', { name })}
        >
          {tn('panel.title')}
        </Button>
      </div>
      {open && (
        <div className="accounting-panel-reveal">
          <RecordNotesPanel
            slug={slug}
            target={{ targetType: 'finance.journal_entry', targetId: entry.id }}
            headingId={`notes-${entry.id}`}
            label={tn('panel.toggleOf', { name })}
            empty={tn('panel.emptyRecord')}
          />
        </div>
      )}
    </div>
  );
}

export function JournalPage() {
  const t = useTranslations('journal');
  const tc = useTranslations('common');
  const ob = useTranslations('openingBalance');
  const f = useFormat();
  const bookCurrency = useOrgCurrency();
  const { slug } = useParams({ strict: false }) as { slug: string };
  // The range a link opened the journal with (an entry found by the command palette, #673).
  const search: { from?: string; to?: string } = useSearch({ strict: false });
  const [from, setFrom] = useState(search.from ?? '');
  const [to, setTo] = useState(search.to ?? '');
  // A link followed while the journal is open keeps this page: take its range too.
  useEffect(() => {
    if (search.from !== undefined || search.to !== undefined) {
      setFrom(search.from ?? '');
      setTo(search.to ?? '');
    }
  }, [search.from, search.to]);
  const [searchQuery, setSearchQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<JournalSourceFilter>('all');
  const [exportAnnouncement, setExportAnnouncement] = useState<string | null>(null);
  const lastHandledHashRef = useRef<string>('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [reversing, setReversing] = useState<string | null>(null);
  // The general journal voucher form (NVK, #888), for owners, admins and members.
  const [entering, setEntering] = useState(false);
  // A posted journal voucher a new one is being copied from (#6882): the key makes each copy a fresh form.
  const [copying, setCopying] = useState<{ id: string; copy: JournalCopy } | null>(null);
  const [closing, setClosing] = useState(false);
  const [templateDrawerOpen, setTemplateDrawerOpen] = useState(false);
  const tTemplates = useTranslations('exportTemplates');
  const range = { ...(from ? { from } : {}), ...(to ? { to } : {}) };
  // The journal of the entity chosen in the shell (#1280); the exports follow it.
  const entity = useChosenEntity();
  // Reset local filter state on org or legal entity switch so filters never leak across tenants or entities.
  useEffect(() => {
    setSearchQuery('');
    setSourceFilter('all');
    setExportAnnouncement(null);
    lastHandledHashRef.current = '';
  }, [slug, entity.legalEntityId]);
  // The journal comes JOURNAL_PAGE entries at a time, newest first (#8172), with the number the same filters match for "N of M". The exports below are the server's own, over the whole range.
  const pages = useInfiniteQuery({
    ...orpc.journal.list.infiniteOptions({
      input: (before: string | undefined) => ({ ...range, legalEntityId: entity.legalEntityId, limit: JOURNAL_PAGE, ...(before ? { before } : {}) }),
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (last) => (last.length === JOURNAL_PAGE ? last[last.length - 1]?.id : undefined),
    }),
    enabled: entity.ready,
  });
  const total = useQuery({ ...orpc.journal.count.queryOptions({ input: { ...range, legalEntityId: entity.legalEntityId } }), enabled: entity.ready });
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = org.data?.slug === slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const effectiveCurrency =
    orgMatchesSlug && org.data?.baseCurrency
      ? normalizeOrgCurrency(org.data.baseCurrency)
      : bookCurrency;
  const rawRows = useMemo(
    () => pages.data?.pages.flat() ?? [],
    [pages.data?.pages],
  );
  // Hide stale entries from a previous org during an org switch while preserving SSR when org.data is still pending.
  const rows = useMemo(
    () => (org.data !== undefined && !orgMatchesSlug ? [] : rawRows),
    [org.data, orgMatchesSlug, rawRows],
  );
  // A failed read of a later page keeps the entries already loaded on screen: the error replaces the list only when there is nothing to show.
  const journal = { data: rows, isPending: pages.isPending, isSuccess: pages.isSuccess, error: pages.data ? null : pages.error, refetch: pages.refetch, isFetching: pages.isFetching };
  const totalCount = org.data === undefined || orgMatchesSlug ? total.data?.total : undefined;
  const hasMore =
    rows.length > 0 &&
    (org.data === undefined || orgMatchesSlug) &&
    (Boolean(pages.hasNextPage && (totalCount === undefined || rows.length < totalCount)) ||
      (totalCount !== undefined && rows.length < totalCount));
  const sourceCounts = useMemo(
    () => countJournalSources(rows, { query: deferredSearchQuery }),
    [rows, deferredSearchQuery],
  );
  const filteredEntries = useMemo(
    () => filterJournalEntries(rows, { query: deferredSearchQuery, source: sourceFilter }),
    [rows, deferredSearchQuery, sourceFilter],
  );
  const summary = useMemo(
    () => summarizeJournalEntries(filteredEntries),
    [filteredEntries],
  );
  const hasActiveFilters =
    searchQuery.trim() !== '' ||
    sourceFilter !== 'all' ||
    from !== '' ||
    to !== '';
  const exportDisabled =
    org.isPending ||
    !orgMatchesSlug ||
    !entity.ready ||
    (filteredEntries.length === 0 && searchQuery === deferredSearchQuery);
  useEffect(() => {
    setExportAnnouncement(null);
  }, [searchQuery, sourceFilter, from, to, rows.length]);
  const resetFilters = () => {
    setSearchQuery('');
    setSourceFilter('all');
    setFrom('');
    setTo('');
    setExportAnnouncement(null);
  };
  // The table follows the deferred query; the export reads the live one, so a click right after typing never writes stale rows (#12463).
  const handleExportCsv = () => {
    if (exportDisabled) return;
    const exportEntries = filterJournalEntries(rows, { query: searchQuery, source: sourceFilter });
    if (exportEntries.length === 0) return;
    const exportLineCount = summarizeJournalEntries(exportEntries).lineCount;
    const csv = buildJournalCsv({
      entries: exportEntries,
      currency: effectiveCurrency,
      isPartial: hasMore,
      labels: {
        headers: {
          entryDate: t('csv.headers.entryDate'),
          reference: t('csv.headers.reference'),
          sourceType: t('csv.headers.sourceType'),
          status: t('csv.headers.status'),
          description: t('csv.headers.description'),
          accountCode: t('csv.headers.accountCode'),
          accountName: t('csv.headers.accountName'),
          party: t('csv.headers.party'),
          currency: t('csv.headers.currency'),
          debit: t('csv.headers.debit'),
          credit: t('csv.headers.credit'),
        },
        sourceTypes: {
          invoices: t('csv.sourceTypes.invoices'),
          vouchers: t('csv.sourceTypes.vouchers'),
          manual: t('csv.sourceTypes.manual'),
          opening: t('csv.sourceTypes.opening'),
          reversals: t('csv.sourceTypes.reversals'),
          other: t('csv.sourceTypes.other'),
        },
        status: {
          posted: t('csv.status.posted'),
          reversal: t('csv.status.reversal'),
          reversed: t('csv.status.reversed'),
          reversalPending: t('csv.status.reversalPending'),
          voided: t('csv.status.voided'),
        },
        partialRowLabel: t('csv.partialRowLabel'),
        partialNotice: t('csv.partialNotice', {
          exported: exportEntries.length,
          lines: exportLineCount,
          loaded: rows.length,
        }),
      },
    });
    const filename = journalCsvFilename({
      orgSlug: slug,
      source: sourceFilter,
      from,
      to,
      partial: hasMore,
    });
    if (downloadJournalCsv(filename, csv)) {
      setExportAnnouncement(
        hasMore
          ? t('summary.exportedPartial', { count: exportEntries.length, loaded: rows.length, lines: exportLineCount })
          : t('summary.exported', { count: exportEntries.length, lines: exportLineCount }),
      );
    }
  };
  const liveStatusText = !journal.isPending && !journal.error && rows.length > 0
    ? exportAnnouncement
      ?? (hasMore
        ? t('summary.liveStatusPartial', {
            shown: filteredEntries.length,
            loaded: rows.length,
            lines: summary.lineCount,
            debit: f.money(summary.totalDebit, effectiveCurrency),
            credit: f.money(summary.totalCredit, effectiveCurrency),
          })
        : t('summary.liveStatus', {
            shown: filteredEntries.length,
            total: rows.length,
            lines: summary.lineCount,
            debit: f.money(summary.totalDebit, effectiveCurrency),
            credit: f.money(summary.totalCredit, effectiveCurrency),
          }))
    : '';
  const notes = notesInstalled();

  const download = async (path: string, filename: string) => {
    const response = await apiFetch(`${path}?${exportQuery(range, entity.legalEntityId)}`);
    const url = URL.createObjectURL(await response.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };
  const exportXlsx = useMutation({
    mutationFn: () => download('/api/export/journal.xlsx', t('exportFile', { org: getCurrentOrg() ?? 'org' })),
  });
  // Purchase vouchers in the MISA SME import template, for firms that keep MISA as their books (#317).
  const exportMisa = useMutation({
    mutationFn: () => download('/api/export/misa/purchases.xlsx', t('exportMisaFile', { org: getCurrentOrg() ?? 'org' })),
  });
  // Purchases of stock (152, 153, 156) in MISA's goods purchase template (#1398); the button above exports the rest.
  const exportMisaGoods = useMutation({
    mutationFn: () => download('/api/export/misa/goods-purchases.xlsx', t('exportMisaGoodsFile', { org: getCurrentOrg() ?? 'org' })),
  });
  // Sales vouchers in MISA's sales template (#313).
  const exportMisaSales = useMutation({
    mutationFn: () => download('/api/export/misa/sales.xlsx', t('exportMisaSalesFile', { org: getCurrentOrg() ?? 'org' })),
  });
  // One error line for the four exports: starting one clears the others' errors, so the line is always about the
  // export just tried.
  const exports = [exportXlsx, exportMisa, exportMisaGoods, exportMisaSales];
  const { reset: resetExportXlsx } = exportXlsx;
  const { reset: resetExportMisa } = exportMisa;
  const { reset: resetExportMisaGoods } = exportMisaGoods;
  const { reset: resetExportMisaSales } = exportMisaSales;
  // Clear prior export errors whenever org, entity, or date range changes so a stale banner never re-queries the new scope.
  useEffect(() => {
    resetExportXlsx();
    resetExportMisa();
    resetExportMisaGoods();
    resetExportMisaSales();
  }, [slug, entity.legalEntityId, from, to, resetExportXlsx, resetExportMisa, resetExportMisaGoods, resetExportMisaSales]);
  const startExport = (chosen: (typeof exports)[number]) => {
    for (const other of exports) if (other !== chosen) other.reset();
    chosen.mutate();
  };
  const nothingToExport = (org.data === undefined || orgMatchesSlug) && rows.length === 0;
  // A link to one entry (#entry-<id>) can arrive before the entries do or while local filters hide the target:
  // clear search/source filters once for a newly navigated hash if the target is loaded but hidden, then scroll.
  const revealEntryById = (targetId: string) => {
    lastHandledHashRef.current = '';
    const isLoaded = rows.some((entry) => entry.id === targetId);
    if (!isLoaded) return;
    const isVisible = filteredEntries.some((entry) => entry.id === targetId);
    if (!isVisible) {
      setSearchQuery('');
      setSourceFilter('all');
      return;
    }
    lastHandledHashRef.current = `#entry-${targetId}`;
    document.getElementById(`entry-${targetId}`)?.scrollIntoView({ block: 'start' });
  };
  useEffect(() => {
    const syncHashTarget = () => {
      const hash = typeof window !== 'undefined' && window.location ? window.location.hash : '';
      if (!hash.startsWith('#entry-') || lastHandledHashRef.current === hash) return;
      const targetId = hash.slice('#entry-'.length);
      if (!targetId) return;
      const isLoaded = rows.some((entry) => entry.id === targetId);
      if (!isLoaded) return;
      const isVisible = filteredEntries.some((entry) => entry.id === targetId);
      if (!isVisible) {
        setSearchQuery('');
        setSourceFilter('all');
        return;
      }
      lastHandledHashRef.current = hash;
      document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' });
    };
    const onHashChange = () => {
      lastHandledHashRef.current = '';
      syncHashTarget();
    };
    syncHashTarget();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('hashchange', onHashChange);
      return () => {
        if (typeof window.removeEventListener === 'function') {
          window.removeEventListener('hashchange', onHashChange);
        }
      };
    }
    return undefined;
  }, [rows, filteredEntries]);

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={isGlobalOrg ? t('intl.subtitleInfo') : t('subtitleInfo')}
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="lg"
              variant="outline"
              className="min-h-11 md:min-h-10"
              disabled={exportDisabled}
              aria-label={
                hasMore
                  ? t('csv.exportPartialAria', { count: filteredEntries.length, loaded: rows.length })
                  : t('csv.exportAria', { count: filteredEntries.length, lines: summary.lineCount })
              }
              onClick={handleExportCsv}
              data-testid="journal-export-csv"
            >
              {hasMore ? t('csv.exportPartial') : t('csv.export')}
            </Button>
            {/* One primary action; the exports and the year-end and opening-balance actions sit in two menus (#3601). The exports are hidden once the journal is known to be empty: the empty journal says what fills it, and a range being read again keeps the menu in place. */}
            {!(journal.isSuccess && nothingToExport) && (
              <Menu>
                <MenuTrigger render={<Button size="lg" variant="outline" className="max-md:min-h-11" loading={exports.some((e) => e.isPending)} aria-label={t('exportGroup')} />}>
                  {t('exportMenu')}
                  <MenuChevron />
                </MenuTrigger>
                <MenuContent>
                  <MenuItem onClick={() => startExport(exportXlsx)}>{t('export')}</MenuItem>
                  {!isGlobalOrg && (
                    <>
                      <MenuItem onClick={() => startExport(exportMisa)}>{t('exportMisa')}</MenuItem>
                      <MenuItem onClick={() => startExport(exportMisaGoods)}>{t('exportMisaGoods')}</MenuItem>
                      <MenuItem onClick={() => startExport(exportMisaSales)}>{t('exportMisaSales')}</MenuItem>
                    </>
                  )}
                  <MenuItem onClick={() => setTemplateDrawerOpen(true)}>{tTemplates('trigger')}</MenuItem>
                </MenuContent>
              </Menu>
            )}
            {(canEnterVoucher(org.data?.role) || canImportOpeningBalance(org.data?.role)) && (
              <Menu>
                <MenuTrigger render={<Button size="lg" variant="outline" className="max-md:min-h-11" />}>
                  {t('moreMenu')}
                  <MenuChevron />
                </MenuTrigger>
                <MenuContent>
                  {canEnterVoucher(org.data?.role) && (
                    <MenuItem disabled={closing} onClick={() => setClosing(true)}>
                      {t('yearClosing')}
                    </MenuItem>
                  )}
                  {canImportOpeningBalance(org.data?.role) && (
                    <MenuItem render={<Link to="/$slug/journal/opening-balances" params={{ slug }} />}>{ob('open')}</MenuItem>
                  )}
                </MenuContent>
              </Menu>
            )}
            {canEnterVoucher(org.data?.role) && (
              <Button size="lg" className="max-md:min-h-11" onClick={() => setEntering(true)}>
                {t('newJournalVoucher')}
              </Button>
            )}
          </div>
        }
      />
      {entering && <JournalVoucherFormPanel slug={slug} onClose={() => setEntering(false)} />}
      {copying && <JournalVoucherFormPanel key={copying.id} slug={slug} copyFrom={copying.copy} onClose={() => setCopying(null)} />}
      {closing && <YearClosingFormCard slug={slug} onClose={() => setClosing(false)} />}
      <ExportTemplateDrawer
        open={templateDrawerOpen}
        onOpenChange={setTemplateDrawerOpen}
        voucherKind="purchase"
        canManage={org.data?.role === 'owner' || org.data?.role === 'admin'}
        legalEntityId={entity.legalEntityId}
        from={from || undefined}
        to={to || undefined}
      />
      <Card className="mb-4 overflow-hidden gap-0 py-0">
        <CardHeader className="border-b py-3">
          <CardTitle className="text-sm font-medium">{t('filterTitle')}</CardTitle>
        </CardHeader>
        <FilterBar
          variant="embedded"
          className="border-b-0"
          filters={
            <div className="flex w-full flex-wrap items-end gap-3">
              <label className="min-w-56 flex-1 text-xs sm:max-w-xs">
                <span className="text-subtle-foreground">{t('filters.searchLabel')}</span>
                <Input
                  type="search"
                  maxLength={JOURNAL_SEARCH_MAX_LENGTH}
                  aria-label={t('filters.searchLabel')}
                  placeholder={t('filters.searchPlaceholder')}
                  className="mt-1 w-full max-md:min-h-11 pointer-coarse:min-h-11"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value.slice(0, JOURNAL_SEARCH_MAX_LENGTH))}
                  data-testid="journal-search-input"
                />
              </label>
              <label className="text-xs">
                <span className="text-subtle-foreground">{t('from')}</span>
                <DateInput value={from} onChange={setFrom} className="mt-1 w-44" inputClassName="max-md:min-h-11 pointer-coarse:min-h-11" />
              </label>
              <label className="text-xs">
                <span className="text-subtle-foreground">{t('to')}</span>
                <DateInput value={to} onChange={setTo} className="mt-1 w-44" inputClassName="max-md:min-h-11 pointer-coarse:min-h-11" />
              </label>
            </div>
          }
          activeChips={
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <div
                role="group"
                aria-label={t('filters.sourceLabel')}
                className="flex flex-wrap items-center gap-1.5"
                data-testid="journal-source-chips"
              >
                {JOURNAL_SOURCE_FILTERS.filter(
                  (key) => key !== 'other' || sourceCounts.other > 0 || sourceFilter === 'other',
                ).map((key) => {
                  const active = sourceFilter === key;
                  const count = sourceCounts[key];
                  const label =
                    key === 'all'
                      ? t('filters.sourceAll', { count })
                      : key === 'invoices'
                        ? t('filters.sourceInvoices', { count })
                        : key === 'vouchers'
                          ? t('filters.sourceVouchers', { count })
                          : key === 'manual'
                            ? t('filters.sourceManual', { count })
                            : key === 'opening'
                              ? t('filters.sourceOpening', { count })
                              : key === 'reversals'
                                ? t('filters.sourceReversals', { count })
                                : t('filters.sourceOther', { count });
                  return (
                    <Button
                      key={key}
                      type="button"
                      size="sm"
                      variant={active ? 'default' : 'outline'}
                      aria-pressed={active}
                      className="max-md:min-h-11 pointer-coarse:min-h-11 tabular-nums focus-visible:ring-2"
                      onClick={() => setSourceFilter(key)}
                      data-testid={`journal-source-chip-${key}`}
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
                  className="max-md:min-h-11 pointer-coarse:min-h-11"
                  onClick={resetFilters}
                  data-testid="journal-reset-filters"
                >
                  {t('filters.reset')}
                </Button>
              )}
            </div>
          }
        />
      </Card>
      {!isGlobalOrg && (
        <MisaCheckPanel formats={['misa_sme_purchases', 'misa_sme_goods_purchases', 'misa_sme_sales']} from={from} to={to} legalEntityId={entity.legalEntityId} />
      )}
      {(exportXlsx.error || (!isGlobalOrg && (exportMisa.error || exportMisaGoods.error || exportMisaSales.error))) && (() => {
        const activeExportError =
          exportXlsx.error ??
          (isGlobalOrg ? null : (exportMisa.error ?? exportMisaGoods.error ?? exportMisaSales.error));
        if (isEinvoiceLifecycleExportBlockedError(activeExportError)) {
          const blockedDirection = exportMisaSales.error ? 'sale' : 'purchase';
          return (
            <div className="accounting-panel-reveal mb-4">
              <ExportLifecycleGuardBanner
                slug={slug}
                error={activeExportError}
                direction={blockedDirection}
                legalEntityId={entity.legalEntityId}
                from={from || undefined}
                to={to || undefined}
                useRange
                showJournalLink={false}
              />
            </div>
          );
        }
        return (
          <div className="accounting-panel-reveal mb-4">
            <ErrorText>{errorMessage(activeExportError)}</ErrorText>
          </div>
        );
      })()}
      {!journal.isPending && !journal.error && rows.length > 0 && (
        <>
          <p className="sr-only" role="status" aria-live="polite" data-testid="journal-live-status">
            {liveStatusText}
          </p>
          <section
            aria-label={hasMore ? t('summary.partialLabel') : t('summary.label')}
            className="accounting-panel-reveal mb-4 rounded-lg border border-border bg-muted/25 px-4 py-3"
            data-testid="journal-summary-strip"
          >
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
              <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-subtle-foreground">{t('summary.entries')}</dt>
                  <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="journal-summary-entries">
                    {f.number(summary.entryCount)}
                  </dd>
                </div>
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-subtle-foreground">{t('summary.lines')}</dt>
                  <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="journal-summary-lines">
                    {f.number(summary.lineCount)}
                  </dd>
                </div>
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-subtle-foreground">{t('summary.totalDebit')}</dt>
                  <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="journal-summary-debit">
                    {f.money(summary.totalDebit, effectiveCurrency)}
                  </dd>
                </div>
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-subtle-foreground">{t('summary.totalCredit')}</dt>
                  <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="journal-summary-credit">
                    {f.money(summary.totalCredit, effectiveCurrency)}
                  </dd>
                </div>
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-subtle-foreground">{t('summary.balance')}</dt>
                  <dd data-testid="journal-summary-balance">
                    {summary.isBalanced ? (
                      <Badge variant="success" className="accounting-status-badge">
                        {t('summary.balanced')}
                      </Badge>
                    ) : (
                      <Badge variant="warning" className="accounting-status-badge tabular-nums">
                        {t('summary.unbalanced', { diff: f.money(summary.difference, effectiveCurrency) })}
                      </Badge>
                    )}
                  </dd>
                </div>
              </dl>
              <p className="text-xs text-subtle-foreground tabular-nums" data-testid="journal-summary-showing">
                {hasMore
                  ? t('summary.showingPartial', { shown: filteredEntries.length, loaded: rows.length })
                  : t('summary.showing', { shown: filteredEntries.length, total: rows.length })}
              </p>
            </div>
            {hasMore && (
              <p className="mt-1.5 text-xs text-subtle-foreground" data-testid="journal-summary-partial-disclosure">
                {totalCount !== undefined
                  ? t('summary.partialNoteTotal', { loaded: rows.length, total: totalCount })
                  : t('summary.partialNote', { loaded: rows.length })}
              </p>
            )}
          </section>
        </>
      )}
      {journal.isPending ? (
        <div aria-busy="true" className="accounting-shimmer space-y-3" data-testid="journal-skeleton">
          <span className="sr-only">{tc('loading')}</span>
          {[0, 1, 2].map((i) => (
            <div key={i} className="min-h-[152px] space-y-3 rounded-xl border bg-card p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Skeleton className="h-4 w-56 max-w-full" />
                <div className="flex items-center gap-2">
                  <Skeleton className="h-5 w-16 rounded-full" />
                  <Skeleton className="h-3.5 w-20" />
                </div>
              </div>
              <div className="space-y-2 border-t pt-2">
                {[0, 1].map((r) => (
                  <div key={r} className="flex items-center gap-4 py-1">
                    <Skeleton className="h-3.5 flex-[2]" />
                    <Skeleton className="h-3.5 w-28" />
                    <Skeleton className="h-3.5 w-28" />
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      ) : journal.error ? (
        <div className="accounting-panel-reveal">
          <LoadError error={journal.error} refetch={journal.refetch} isFetching={journal.isFetching} />
        </div>
      ) : rows.length === 0 ? (
        // A date range that matches nothing says so; an empty journal says what fills it (#1256).
        from || to ? (
          <div className="accounting-panel-reveal" role="status" aria-live="polite" data-testid="journal-live-status">
            <Empty title={t('emptyFiltered')} hint={t('emptyFilteredHint')} />
          </div>
        ) : (
          <Empty
            title={t('empty')}
            hint={t('emptyHint')}
            action={
              <Link
                to="/$slug/inbox"
                params={{ slug }}
                className={cn(buttonVariants({ variant: 'outline' }), 'max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring')}
              >
                {t('openInbox')}
              </Link>
            }
          />
        )
      ) : (
        <div className="space-y-3">
          {filteredEntries.length === 0 ? (
            <div className="accounting-panel-reveal" data-testid="journal-filtered-empty">
              <Empty
                title={t('filters.empty')}
                hint={t('filters.emptyHint')}
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="max-md:min-h-11 pointer-coarse:min-h-11"
                    onClick={resetFilters}
                    data-testid="journal-filtered-empty-reset"
                  >
                    {t('filters.reset')}
                  </Button>
                }
              />
            </div>
          ) : (
            <div className="accounting-table-region accounting-entry-reveal">
              <ul className="space-y-3">
                {filteredEntries.map((entry) => (
                  <li key={entry.id}>
                    <Card className="ludy-cv-card block p-4">
                      <div id={`entry-${entry.id}`} className="flex scroll-mt-4 flex-wrap items-baseline justify-between gap-2">
                        <p className="text-sm font-medium text-foreground">{entry.description}</p>
                        <div className="flex flex-wrap items-center gap-2">
                          {entry.sourceType === OPENING_BALANCE_SOURCE && <Badge variant="secondary" className="accounting-status-badge">{ob('badge')}</Badge>}
                          {entry.voucher && <Badge variant="secondary" className="accounting-status-badge">{entry.voucher.code}</Badge>}
                          {entry.document?.direction === 'sale' && <Badge variant="secondary" className="accounting-status-badge">{t('saleBadge')}</Badge>}
                          {entry.reverses && <Badge variant="secondary" className="accounting-status-badge">{t('reversalBadge')}</Badge>}
                          {entry.reversedBy && <Badge variant="warning" className="accounting-status-badge">{t('reversedBadge')}</Badge>}
                          {entry.pendingReversalId && !entry.reversedBy && <Badge variant="secondary" className="accounting-status-badge">{t('reversalPendingBadge')}</Badge>}
                          {entry.document?.voided && <Badge variant="destructive" className="accounting-status-badge">{t('documentVoided')}</Badge>}
                          <p className="text-xs text-subtle-foreground">{f.date(entry.entryDate)}</p>
                        </div>
                      </div>
                      {/* A replacement or an adjustment invoice and the one it corrects (#916). */}
                      {entry.document && <InvoiceCorrections corrects={entry.document.corrects} correctedBy={entry.document.correctedBy} />}
                      {/* The reversal link both ways (#138); it scrolls to the other entry when it is in the range shown. */}
                      {(entry.reverses || entry.reversedBy) && (
                        <p className="mt-1 text-xs">
                          {entry.reverses && (
                            <a
                              href={`#entry-${entry.reverses.id}`}
                              onClick={() => revealEntryById(entry.reverses!.id)}
                              className="inline-flex items-center rounded-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                            >
                              {t('reversesLink', { date: f.date(entry.reverses.entryDate) })}
                            </a>
                          )}
                          {entry.reversedBy && (
                            <a
                              href={`#entry-${entry.reversedBy.id}`}
                              onClick={() => revealEntryById(entry.reversedBy!.id)}
                              className="inline-flex items-center rounded-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                            >
                              {t('reversedByLink', { date: f.date(entry.reversedBy.entryDate) })}
                            </a>
                          )}
                        </p>
                      )}
                      {/* The lines (#3601, #7887): semantic @ludy/ui Table with account, Debit, and Credit columns. */}
                      <Table
                        container={{
                          className: 'mt-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          role: 'group',
                          tabIndex: 0,
                          'aria-label': t('linesOf', { name: entry.description }),
                        }}
                        className="[&_td]:whitespace-normal"
                        aria-label={t('linesOf', { name: entry.description })}
                      >
                        <TableHeader>
                          <TableRow className="text-xs text-subtle-foreground hover:bg-transparent">
                            <TableHead scope="col" className="h-auto pb-1 pr-3 pl-0 font-medium text-subtle-foreground">
                              {t('account')}
                            </TableHead>
                            <TableHead scope="col" className="h-auto w-36 pb-1 px-2 text-right font-medium text-subtle-foreground">
                              {t('debit')}
                            </TableHead>
                            <TableHead scope="col" className="h-auto w-36 pb-1 pr-0 pl-2 text-right font-medium text-subtle-foreground">
                              {t('credit')}
                            </TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {entry.lines.map((l) => (
                            <TableRow key={l.lineNo}>
                              <TableCell className="py-1 pr-3 pl-0 text-sm text-muted-foreground">
                                <span className="font-mono text-foreground">{l.accountCode}</span> {l.accountName}
                              </TableCell>
                              <TableCell className="w-36 py-1 px-2 text-right text-sm text-foreground tabular-nums">
                                {isZeroAmount(l.debit) ? '' : f.money(l.debit, effectiveCurrency)}
                              </TableCell>
                              <TableCell className="w-36 py-1 pr-0 pl-2 text-right text-sm text-foreground tabular-nums">
                                {isZeroAmount(l.credit) ? '' : f.money(l.credit, effectiveCurrency)}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                      {/* The open form stays until it is closed, so its confirmation (with the proposal link) is still shown once
                          the entry reports the request as pending. */}
                      {reversing === entry.id ? (
                        <ReversalForm entry={entry} slug={slug} onClose={() => setReversing(null)} />
                      ) : (
                        <>
                          {/* A reversal waiting for approval (#204, #254): the server refuses another request, so none is
                              offered; the proposal is one click away. */}
                          {entry.pendingReversalId && !entry.reversedBy && (
                            <p className="mt-2 text-right text-xs">
                              <Link
                                to="/$slug/inbox/$id"
                                params={{ slug, id: entry.pendingReversalId }}
                                className="inline-flex items-center rounded-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                              >
                                {t('reversalPendingLink')}
                              </Link>
                            </p>
                          )}
                          {canEnterVoucher(org.data?.role) && isCopyableJournalEntry(entry) && (
                            <div className="mt-2 flex justify-end">
                              <Button
                                variant="ghost"
                                size="sm"
                                className="border border-transparent hover:border-border focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                                onClick={() => {
                                  setEntering(false);
                                  setCopying({ id: entry.id, copy: journalCopyOf(entry) });
                                }}
                                data-testid="journal-copy"
                              >
                                {t('copy')}
                              </Button>
                            </div>
                          )}
                          {canAskReversal(entry, org.data?.role) && (
                            <div className="mt-2 flex justify-end">
                              <Button
                                variant="ghost"
                                size="sm"
                                className="border border-transparent hover:border-border focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
                                onClick={() => setReversing(entry.id)}
                              >
                                {t('reverse')}
                              </Button>
                            </div>
                          )}
                        </>
                      )}
                      {notes && <EntryNotes entry={entry} slug={slug} />}
                    </Card>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3" data-testid="journal-paging">
            <p className="text-sm text-subtle-foreground" role="status" aria-live="polite" data-testid="journal-shown">
              {totalCount !== undefined ? t('shown', { shown: String(rows.length), total: String(totalCount) }) : t('shownCount', { shown: String(rows.length) })}
            </p>
            {pages.hasNextPage && (totalCount === undefined || rows.length < totalCount) && (
              <Button type="button" variant="outline" className="min-h-11" loading={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()} data-testid="journal-more">
                {t('showMore')}
              </Button>
            )}
          </div>
        </div>
      )}
    </PageCanvas>
  );
}
