// SPDX-License-Identifier: AGPL-3.0-only
// The bank lines a voucher settles, after the fact (#2385): for an account and month, each matched line with its voucher,
// who approved it and how its party was found (the matcher's suggestion with its reason, or the person's own choice).
// Undoing a match is the ordinary reversal: it asks for a reversing entry through a proposal that someone approves, and
// the line opens again once it is posted; a posted voucher is never edited.
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { isGlobalPack, vietnamToday, type BankMatchedLine } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useMatchText } from '../components/bank-match-text.ts';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { DateInput } from '../components/date-input.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { DataTable, Empty, ErrorText, LoadError, PageCanvas, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { bankAccountChoices } from '../lib/bank-feeds.ts';
import {
  bankMatchedCsvFilename,
  buildBankMatchedCsv,
  downloadBankMatchedCsv,
  filterBankMatchedLines,
  summarizeBankMatchedTotals,
  type BankMatchedSourceFilter,
  type BankMatchedStatusFilter,
} from '../lib/bank-matched-csv.ts';

const NUM = 'text-right tabular-nums';

// 'YYYY-MM' of today in Vietnam.
const thisMonth = () => vietnamToday().slice(0, 7);

function Undo({ item, slug }: { item: BankMatchedLine; slug: string }) {
  const t = useTranslations('bank.matched');
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [asked, setAsked] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [sending, setSending] = useState(false);
  // The reversal is dated today, never before the voucher it undoes.
  const entryDate = vietnamToday() > item.voucher.date ? vietnamToday() : item.voucher.date;

  async function send() {
    setSending(true);
    setError(null);
    try {
      const result = await client.inbox.request({
        command: 'finance.journal.reverse',
        idempotencyKey: crypto.randomUUID(),
        input: { entryId: item.voucher.journalEntryId, entryDate, reason: reason.trim() },
      });
      setAsked(result.proposalId);
      await queryClient.invalidateQueries();
    } catch (failure) {
      setError(failure);
    } finally {
      setSending(false);
    }
  }

  if (asked !== null) {
    return (
      <p className="accounting-panel-reveal text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="undo-asked">
        {t('undoAsked')}{' '}
        <Link
          to="/$slug/inbox/$id"
          params={{ slug, id: asked }}
          className="inline-flex items-center rounded-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 pointer-coarse:min-h-11"
        >
          {t('openProposal')}
        </Link>
      </p>
    );
  }
  if (!open) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        aria-label={t('undoFor', { code: item.voucher.code })}
        onClick={() => setOpen(true)}
      >
        {t('undo')}
      </Button>
    );
  }
  return (
    <div className="accounting-panel-reveal flex flex-wrap items-center gap-2">
      <Input
        aria-label={t('undoReason')}
        placeholder={t('undoReason')}
        className="w-56 max-md:min-h-11"
        maxLength={500}
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <Button
        type="button"
        size="sm"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        loading={sending}
        disabled={reason.trim() === ''}
        onClick={() => void send()}
      >
        {t('undoSend')}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        onClick={() => setOpen(false)}
      >
        {t('undoCancel')}
      </Button>
      {error !== null && <ErrorText>{errorMessage(error)}</ErrorText>}
    </div>
  );
}

function Unlink({ linkId, code }: { linkId: string; code: string }) {
  const t = useTranslations('bank.matched');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function send() {
    setSending(true);
    setError(null);
    try {
      await client.bank.unlinkVoucher({ linkId });
      await queryClient.invalidateQueries();
    } catch (failure) {
      setError(failure);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <ConfirmDialog
        destructive
        disabled={sending}
        title={t('unlinkConfirmTitle')}
        description={t('unlinkConfirmDesc', { code })}
        confirm={t('unlinkConfirmBtn')}
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11 pointer-coarse:min-h-11"
            loading={sending}
            aria-label={t('unlinkFor', { code })}
          />
        }
        onConfirm={() => {
          if (!sending) void send();
        }}
      >
        {t('unlink')}
      </ConfirmDialog>
      {error !== null && <ErrorText>{errorMessage(error)}</ErrorText>}
    </div>
  );
}

export function BankMatchedPage() {
  const t = useTranslations('bank.matched');
  const say = useMatchText();
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const todayYmd = vietnamToday();
  const entity = useChosenEntity();
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = org.data?.slug === undefined || org.data.slug === slug;
  const isGlobalOrg = org.data?.slug === slug && isGlobalPack(org.data);
  const explicitInternational = org.data && orgMatchesSlug ? isGlobalOrg : undefined;
  const accounts = useQuery({
    ...(isGlobalOrg
      ? orpc.accounts.list.queryOptions({
          input: entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : { date: todayYmd },
        })
      : orpc.accounts.list.queryOptions()),
    enabled: !org.isPending && orgMatchesSlug && entity.ready,
  });
  const [account, setAccount] = useState('');
  const [month, setMonth] = useState(thisMonth);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<BankMatchedStatusFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<BankMatchedSourceFilter>('all');
  const [exportedCount, setExportedCount] = useState<number | null>(null);

  // Reset local filters on org switch so an account code or search text from one org never leaks into another.
  useEffect(() => {
    setAccount('');
    setSearchQuery('');
    setStatusFilter('all');
    setSourceFilter('all');
    setExportedCount(null);
  }, [slug]);

  // Reset local filters and export notice when switching legal entities within the org.
  useEffect(() => {
    setAccount('');
    setSearchQuery('');
    setStatusFilter('all');
    setSourceFilter('all');
    setExportedCount(null);
  }, [entity.legalEntityId]);

  const scopedAccounts = orgMatchesSlug ? (accounts.data ?? []) : [];
  const bankAccounts = useMemo(
    () =>
      bankAccountChoices(scopedAccounts, account || null, {
        international: explicitInternational,
        includeInactive: true,
      }),
    [scopedAccounts, account, explicitInternational],
  );
  const effectiveAccount =
    orgMatchesSlug && account && (!accounts.data || bankAccounts.some((a) => a.code === account))
      ? account
      : '';
  const valid = /^\d{4}-\d{2}$/.test(month);
  const matched = useQuery({
    ...orpc.bank.matched.queryOptions({
      input: {
        ...(effectiveAccount ? { bankAccount: effectiveAccount } : {}),
        period: month,
        legalEntityId: entity.legalEntityId,
      },
    }),
    enabled: entity.ready && valid && orgMatchesSlug,
  });
  const canUndo =
    orgMatchesSlug &&
    (org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member');
  const items = orgMatchesSlug ? (matched.data?.items ?? []) : [];
  const hasMore = orgMatchesSlug && Boolean(matched.data?.more);
  const isLoading = !orgMatchesSlug || matched.isLoading;
  const filteredItems = useMemo(
    () =>
      filterBankMatchedLines(items, {
        query: searchQuery,
        status: statusFilter,
        source: sourceFilter,
      }),
    [items, searchQuery, statusFilter, sourceFilter],
  );
  const totals = useMemo(() => summarizeBankMatchedTotals(filteredItems), [filteredItems]);
  const hasActiveFilters = searchQuery.trim() !== '' || statusFilter !== 'all' || sourceFilter !== 'all';

  function clearFilters() {
    setSearchQuery('');
    setStatusFilter('all');
    setSourceFilter('all');
    setExportedCount(null);
  }

  function handleExportCsv() {
    if (!orgMatchesSlug || isLoading || filteredItems.length === 0) return;
    const csv = buildBankMatchedCsv(filteredItems, {
      headers: {
        date: t('csv.headers.date'),
        description: t('csv.headers.description'),
        reference: t('csv.headers.reference'),
        direction: t('csv.headers.direction'),
        amount: t('csv.headers.amount'),
        signedAmount: t('csv.headers.signedAmount'),
        voucherCode: t('csv.headers.voucherCode'),
        voucherDate: t('csv.headers.voucherDate'),
        party: t('csv.headers.party'),
        approvedBy: t('csv.headers.approvedBy'),
        approvedAt: t('csv.headers.approvedAt'),
        source: t('csv.headers.source'),
        how: t('csv.headers.how'),
        status: t('csv.headers.status'),
        reversalDate: t('csv.headers.reversalDate'),
        proposalId: t('csv.headers.proposalId'),
      },
      direction: {
        inflow: t('csv.direction.inflow'),
        outflow: t('csv.direction.outflow'),
        zero: t('csv.direction.zero'),
      },
      source: {
        linked: t('sourceLinked'),
        auto: t('sourceAuto'),
        manual: t('sourceManual'),
      },
      status: {
        posted: t('posted'),
        reversed: t('reversed'),
      },
      noApprover: t('noApprover'),
      howLabel: (item) => (item.linkId ? t('linkedHow') : say.matchedBy(item.matchedBy)),
    });
    const filename = bankMatchedCsvFilename({
      orgSlug: slug,
      period: month,
      bankAccount: effectiveAccount || undefined,
      status: statusFilter,
      source: sourceFilter,
      partial: hasMore,
    });
    if (downloadBankMatchedCsv(filename, csv)) {
      setExportedCount(filteredItems.length);
    }
  }

  const liveStatusText = orgMatchesSlug && matched.data && !isLoading
    ? exportedCount !== null
      ? hasMore
        ? t('exportedStatusPartial', { count: exportedCount, loaded: items.length })
        : t('exportedStatus', { count: exportedCount })
      : hasMore
        ? t('liveSummaryPartial', {
            title: t('title'),
            shown: filteredItems.length,
            loaded: items.length,
            inflow: f.money(totals.inflow),
            outflow: f.money(totals.outflow),
            net: f.money(totals.net),
          })
        : t('liveSummary', {
            title: t('title'),
            shown: filteredItems.length,
            total: items.length,
            inflow: f.money(totals.inflow),
            outflow: f.money(totals.outflow),
            net: f.money(totals.net),
          })
    : '';

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-11 pointer-coarse:min-h-11"
              disabled={isLoading || filteredItems.length === 0}
              aria-label={
                hasMore
                  ? t('exportCsvPartialAria', { count: filteredItems.length, loaded: items.length })
                  : t('exportCsvAria', { count: filteredItems.length })
              }
              onClick={handleExportCsv}
              data-testid="bank-matched-export-csv"
            >
              {hasMore ? t('exportCsvPartial') : t('exportCsv')}
            </Button>
            <Link
              to="/$slug/bank"
              params={{ slug }}
              className="inline-flex items-center rounded-sm text-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 pointer-coarse:min-h-11"
            >
              {t('back')}
            </Link>
          </div>
        }
      />
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('account')}</span>
          <NativeSelect
            aria-label={t('account')}
            className="mt-1 w-64 max-md:min-h-11 pointer-coarse:min-h-11 [&_select]:pointer-coarse:min-h-11"
            value={effectiveAccount}
            onChange={(e) => {
              setAccount(e.target.value);
              setExportedCount(null);
            }}
            data-testid="bank-matched-account-select"
          >
            <NativeSelectOption value="">{t('allAccounts')}</NativeSelectOption>
            {bankAccounts.map((a) => (
              <NativeSelectOption key={a.code} value={a.code}>{`${a.code} ${a.name}`}</NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('month')}</span>
          <DateInput
            kind="month"
            aria-label={t('month')}
            className="mt-1 w-44"
            inputClassName="max-md:min-h-11 pointer-coarse:min-h-11"
            value={month}
            onChange={(next) => {
              setMonth(next);
              setExportedCount(null);
            }}
          />
        </label>
        <label className="min-w-56 flex-1 text-xs sm:max-w-xs">
          <span className="text-subtle-foreground">{t('searchLabel')}</span>
          <Input
            type="search"
            aria-label={t('searchLabel')}
            placeholder={t('searchPlaceholder')}
            className="mt-1 w-full max-md:min-h-11 pointer-coarse:min-h-11"
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setExportedCount(null);
            }}
            data-testid="bank-matched-search-input"
          />
        </label>
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('statusFilter')}</span>
          <NativeSelect
            aria-label={t('statusFilter')}
            className="mt-1 w-44 max-md:min-h-11 pointer-coarse:min-h-11 [&_select]:pointer-coarse:min-h-11"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as BankMatchedStatusFilter);
              setExportedCount(null);
            }}
            data-testid="bank-matched-status-filter"
          >
            <NativeSelectOption value="all">{t('statusAll')}</NativeSelectOption>
            <NativeSelectOption value="posted">{t('posted')}</NativeSelectOption>
            <NativeSelectOption value="reversed">{t('reversed')}</NativeSelectOption>
          </NativeSelect>
        </label>
        <label className="text-xs">
          <span className="text-subtle-foreground">{t('sourceFilter')}</span>
          <NativeSelect
            aria-label={t('sourceFilter')}
            className="mt-1 w-48 max-md:min-h-11 pointer-coarse:min-h-11 [&_select]:pointer-coarse:min-h-11"
            value={sourceFilter}
            onChange={(e) => {
              setSourceFilter(e.target.value as BankMatchedSourceFilter);
              setExportedCount(null);
            }}
            data-testid="bank-matched-source-filter"
          >
            <NativeSelectOption value="all">{t('sourceAll')}</NativeSelectOption>
            <NativeSelectOption value="linked">{t('sourceLinked')}</NativeSelectOption>
            <NativeSelectOption value="auto">{t('sourceAuto')}</NativeSelectOption>
            <NativeSelectOption value="manual">{t('sourceManual')}</NativeSelectOption>
          </NativeSelect>
        </label>
        {hasActiveFilters && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-md:min-h-11 pointer-coarse:min-h-11"
            onClick={clearFilters}
            data-testid="bank-matched-clear-filters"
          >
            {t('clearFilters')}
          </Button>
        )}
      </div>
      {orgMatchesSlug && matched.data && !isLoading && (
        <p className="sr-only" role="status" aria-live="polite" data-testid="bank-matched-live-status">
          {liveStatusText}
        </p>
      )}
      {orgMatchesSlug && matched.data && !isLoading && hasMore && (
        <Alert role="status" aria-live="polite" className="accounting-panel-reveal mb-4" data-testid="bank-matched-more-alert">
          <AlertDescription>{t('more')}</AlertDescription>
        </Alert>
      )}
      {orgMatchesSlug && matched.data && !isLoading && items.length > 0 && (
        <section
          aria-label={hasMore ? t('summaryPartialLabel') : t('summaryLabel')}
          className="accounting-panel-reveal mb-4 rounded-lg border border-border bg-muted/25 px-4 py-3"
          data-testid="bank-matched-summary-strip"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
            <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
              <div className="flex items-baseline gap-2">
                <dt className="text-xs text-subtle-foreground">{t('summaryInflow')}</dt>
                <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="bank-matched-total-inflow">
                  {f.money(totals.inflow)}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="text-xs text-subtle-foreground">{t('summaryOutflow')}</dt>
                <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="bank-matched-total-outflow">
                  {f.money(totals.outflow)}
                </dd>
              </div>
              <div className="flex items-baseline gap-2">
                <dt className="text-xs text-subtle-foreground">{t('summaryNet')}</dt>
                <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="bank-matched-total-net">
                  {f.money(totals.net)}
                </dd>
              </div>
            </dl>
            <p className="text-xs text-subtle-foreground tabular-nums" data-testid="bank-matched-count-summary">
              {hasMore
                ? t('summaryShowingPartial', { shown: filteredItems.length, loaded: items.length })
                : t('summaryShowing', { shown: filteredItems.length, total: items.length })}
            </p>
          </div>
          {hasMore && (
            <p className="mt-1.5 text-xs text-subtle-foreground" data-testid="bank-matched-partial-note">
              {t('summaryPartialNote', { loaded: items.length })}
            </p>
          )}
          {totals.reversedCount > 0 && (
            <p className="mt-1.5 text-xs text-subtle-foreground" data-testid="bank-matched-reversed-disclosure">
              {t('summaryExcludesReversed', { count: totals.reversedCount })}
            </p>
          )}
        </section>
      )}
      {isLoading ? (
        <div data-testid="bank-matched-skeleton">
          <TableSkeleton columns={8} rows={6} rowClassName="min-h-15 py-2" />
        </div>
      ) : matched.error && !matched.data ? (
        <div className="accounting-panel-reveal">
          <LoadError error={matched.error} refetch={matched.refetch} isFetching={matched.isFetching} />
        </div>
      ) : items.length === 0 ? (
        <div className="accounting-panel-reveal">
          <Empty title={t('empty')} hint={t('emptyHint')} />
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="accounting-panel-reveal" data-testid="bank-matched-filtered-empty">
          <Empty
            title={t('filteredEmpty')}
            hint={t('filteredEmptyHint')}
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-md:min-h-11 pointer-coarse:min-h-11"
                onClick={clearFilters}
              >
                {t('clearFilters')}
              </Button>
            }
          />
        </div>
      ) : (
        <>
          <div className="accounting-table-region accounting-stacked-cv accounting-entry-reveal">
            <DataTable
              stacked
              numeric={[2]}
              head={[t('columns.date'), t('columns.description'), t('columns.amount'), t('columns.voucher'), t('columns.party'), t('columns.approvedBy'), t('columns.how'), t('columns.status')]}
            >
              {filteredItems.map((item) => {
                const reversed = item.reversal !== null;
                return (
                  <TableRow key={item.linkId ?? `${item.voucher.id}:${item.line.id}`} data-testid="matched-line">
                    <TableCell data-label={t('columns.date')} className="text-muted-foreground tabular-nums">{f.date(item.line.date)}</TableCell>
                    <TableCell className="text-foreground">{item.line.description}</TableCell>
                    <TableCell data-label={t('columns.amount')} className={NUM}>{f.money(item.line.amount.replace(/^-/, ''))}</TableCell>
                    <TableCell data-label={t('columns.voucher')} className="font-mono text-xs">{item.voucher.code}</TableCell>
                    <TableCell data-label={t('columns.party')}>{item.party?.name ?? ''}</TableCell>
                    <TableCell data-label={t('columns.approvedBy')} className="text-xs">
                      {item.approvedBy?.name ?? t('noApprover')}
                      {item.approvedAt ? <span className="block text-subtle-foreground">{f.date(item.approvedAt.slice(0, 10))}</span> : null}
                      {item.proposalId ? (
                        <Link
                          to="/$slug/inbox/$id"
                          params={{ slug, id: item.proposalId }}
                          className="flex w-fit items-center rounded-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11 pointer-coarse:min-h-11"
                        >
                          {t('openProposal')}
                        </Link>
                      ) : null}
                    </TableCell>
                    <TableCell data-label={t('columns.how')} className="text-xs text-muted-foreground" data-testid="matched-how">
                      {item.linkId ? t('linkedHow') : say.matchedBy(item.matchedBy)}
                    </TableCell>
                    <TableCell className="text-xs">
                      {reversed ? (
                        <Badge variant="warning" className="accounting-status-badge">
                          {t('reversed')}
                        </Badge>
                      ) : (
                        <Badge variant="success" className="accounting-status-badge">
                          {t('posted')}
                        </Badge>
                      )}
                      {!reversed && canUndo ? (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          {item.linkId ? <Unlink linkId={item.linkId} code={item.voucher.code} /> : null}
                          <Undo item={item} slug={slug} />
                        </div>
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })}
            </DataTable>
          </div>
        </>
      )}
    </PageCanvas>
  );
}
