// SPDX-License-Identifier: AGPL-3.0-only
// The deals screen (#2225, #2226, docs/plan/crm.md steps K1 and K2): the org's deals as the pipeline board (a column per
// stage, cards dragged between them) or as a list with party, stage, amount and expected close. A member adds, edits,
// moves and deletes deals; owners and admins edit the stages; a viewer reads. The board is the default on a wide screen,
// the list on a phone. Amounts are decimal strings and are shown as the reader's language groups them.
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { DEAL_LOST_REASON_MAX, type CrmHygieneBatchItem, type Deal, type DealCursor, type FilterAst, type PipelineStage, type SavedViewSort } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { CompanyAvatar } from '../components/company-avatar.tsx';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { ContactHygieneBadges, indexHygieneBatch } from '../components/crm-hygiene-badge.tsx';
import { DealBoard, DealsEmpty } from '../components/deal-board.tsx';
import { CreateDealDialog } from '../components/deal-create-dialog.tsx';
import { DealImportDialog } from '../components/deal-import-dialog.tsx';
import { DealFilterBar } from '../components/deal-filter-bar.tsx';
import { DealPartyDuplicate, refreshDeals, type Member } from '../components/deal-form.tsx';
import { DealNextSteps, useNextStepCount } from '../components/deal-next-steps.tsx';
import { DealsWorkspaceTabs } from '../components/deals-workspace-tabs.tsx';
import { PipelineStagesDialog } from '../components/pipeline-stages-dialog.tsx';
import { SalesWeekCard } from '../components/sales-week-card.tsx';
import { DataTable, Empty, ErrorText, Field, LoadError, MoneyText, ScreenTitle, TableSkeleton } from '../components/ui.tsx';
import { ViewTabs, type ViewPreset, type ViewState } from '../components/view-tabs.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { normalizeCrmViewId, readCrmViewParam, resolveInitialCrmView, syncCrmViewUrl, writeStoredCrmView } from '../lib/crm-view-prefs.ts';
import { useDealDisplayPrefs } from '../lib/deal-display-prefs.ts';
import { DEAL_SOON_DAYS, EMPTY_DEAL_FILTER, astToDealFilter, dealFilterToAst, type DealFilterState } from '../lib/deal-filter.ts';
import { isDealOverdue, isEmptyBoard, readDealTarget, readDealView, showAllClosed, withDealView, type DealView } from '../lib/deal-board.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { AiWrittenBadge } from '../components/ai-written-badge.tsx';

const refresh = refreshDeals;
const SCOPE = 'crm.deal';
// The search waits for a pause in typing, so one request goes out per word and not per key.
const SEARCH_PAUSE_MS = 300;

function DealRow({ deal, hygiene, stages, members, canEdit, canDelete, columns, onOpen }: { deal: Deal; hygiene?: CrmHygieneBatchItem | null; stages: readonly PipelineStage[]; members: readonly Member[]; canEdit: boolean; canDelete: boolean; columns: number; onOpen: () => void }) {
  const t = useTranslations('deals');
  const { locale } = useLocaleSetting();
  // A move into a lost stage asks for an optional reason first.
  const [losing, setLosing] = useState<PipelineStage | null>(null);
  const [reason, setReason] = useState('');
  const move = useMutation(
    orpc.crm.deals.move.mutationOptions({
      onSuccess: () => {
        setLosing(null);
        setReason('');
        void refresh();
      },
    }),
  );
  const remove = useMutation(orpc.crm.deals.delete.mutationOptions({ onSuccess: () => void refresh(), onError: () => void refresh() }));
  const owner = members.find((m) => m.userId === deal.ownerUserId);
  const overdue = isDealOverdue(deal);
  const pick = (stageId: string) => {
    const stage = stages.find((s) => s.id === stageId);
    if (!stage || stage.id === deal.stageId) return;
    if (stage.kind === 'lost') setLosing(stage);
    else move.mutate({ dealId: deal.id, version: deal.version, stageId: stage.id });
  };
  return (
    <>
      <TableRow data-testid="deal-row">
        <TableCell className="text-sm">
          {/* The deal opens in its side sheet: details, quotes, bookings and meetings (#3648). */}
          <button type="button" onClick={onOpen} data-testid="deal-row-open" className="rounded-sm text-left font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50">
            {deal.title}
          </button>{' '}
          <AiWrittenBadge actorOrigin={deal.actorOrigin} tainted={deal.tainted} />
          {deal.followUp && (
            <>
              {' '}
              <Badge variant="warning" data-testid="follow-up-badge">
                {t('followUp')}
              </Badge>
            </>
          )}
          {deal.lostReason && <p className="text-xs text-muted-foreground">{t('lostReason', { reason: deal.lostReason })}</p>}
        </TableCell>
        <TableCell className="text-sm">
          <span className="inline-flex items-center gap-2">
            <CompanyAvatar name={deal.partyName} size="xs" />
            <span>{deal.partyName}</span>
          </span>
          {hygiene && <ContactHygieneBadges emailRisk={hygiene.emailRisk} mstRisk={hygiene.mstRisk} className="mt-1" />}
          <DealPartyDuplicate deal={deal} canEdit={canEdit} />
        </TableCell>
        <TableCell className="text-sm">
          {canEdit ? (
            <NativeSelect size="sm" aria-label={t('stageOf', { title: deal.title })} value={deal.stageId} disabled={move.isPending} onChange={(e) => pick(e.target.value)}>
              {stages.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </NativeSelect>
          ) : (
            <Badge variant="outline">{stages.find((s) => s.id === deal.stageId)?.name ?? ''}</Badge>
          )}
        </TableCell>
        <TableCell className="text-right text-sm">
          <MoneyText>{formatMoney(deal.amount, locale, deal.currency)}</MoneyText>
        </TableCell>
        <TableCell data-label={t('columns.expectedClose')} className={`text-sm tabular-nums ${overdue ? 'text-destructive' : ''}`}>
          {deal.expectedClose ? formatDate(deal.expectedClose, locale) : ''}
          {/* The word, not only the colour (#3649). */}
          {overdue && <span className="ml-1 font-medium">{t('overdue')}</span>}
        </TableCell>
        <TableCell data-label={t('columns.owner')} className="text-sm">
          {owner ? (owner.displayName ?? owner.email) : ''}
        </TableCell>
        {canEdit && (
          <TableCell>
            <div className="flex flex-wrap gap-1">
              <Button size="sm" variant="outline" onClick={onOpen} aria-label={t('editOf', { title: deal.title })}>
                {t('edit')}
              </Button>
              {canDelete && (
                <ConfirmDialog
                  render={
                    <Button size="sm" variant="outline">
                      {t('delete')}
                    </Button>
                  }
                  title={t('deleteTitle')}
                  description={t('deleteDescription', { title: deal.title })}
                  confirm={t('deleteYes')}
                  destructive
                  onConfirm={() => remove.mutate({ dealId: deal.id, version: deal.version })}
                >
                  {t('delete')}
                </ConfirmDialog>
              )}
            </div>
          </TableCell>
        )}
      </TableRow>
      {(losing || move.error || remove.error) && (
        <TableRow>
          <TableCell colSpan={columns} className="py-3">
            {losing && (
              <form
                className="flex flex-wrap items-end gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  move.mutate({ dealId: deal.id, version: deal.version, stageId: losing.id, lostReason: reason.trim() || null });
                }}
              >
                <Field label={t('lostReasonLabel')} className="min-w-64">
                  {(c) => <Input {...c} maxLength={DEAL_LOST_REASON_MAX} value={reason} onChange={(e) => setReason(e.target.value)} />}
                </Field>
                <Button type="submit" size="sm" loading={move.isPending}>
                  {t('markLost')}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setLosing(null)}>
                  {t('form.cancel')}
                </Button>
              </form>
            )}
            {(move.error || remove.error) && <ErrorText>{errorMessage(move.error ?? remove.error)}</ErrorText>}
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

type View = DealView;
// The board is the default where there is room for columns; on a phone the list is. The view in use is in the address (`?tab=`), so a reload keeps it, and the Home list links to `?tab=next`.
const wideScreen = (): boolean => {
  try {
    return window.matchMedia('(min-width: 640px)').matches;
  } catch {
    return true;
  }
};

export function DealsPage() {
  const t = useTranslations('deals');
  const { locale } = useLocaleSetting();
  const org = useQuery(orpc.org.get.queryOptions());
  const role = org.data?.role;
  const canEdit = role === 'owner' || role === 'admin' || role === 'member';
  const members = org.data?.members ?? [];
  const canManage = role === 'owner' || role === 'admin';
  const [createDialog, setCreateDialog] = useState<{ open: boolean; initialStageId?: string | null }>({ open: false });
  const [importOpen, setImportOpen] = useState(false);
  const [stagesOpen, setStagesOpen] = useState(false);
  const { slug } = useParams({ strict: false }) as { slug: string };
  const navigate = useNavigate();
  const routeSearch = useSearch({ strict: false }) as { deal?: string; quote?: string; tab?: View; view?: string } | undefined;
  const fallbackTarget = (() => {
    try {
      return readDealTarget(window.location.search);
    } catch {
      return null;
    }
  })();
  const deepDealId = routeSearch?.deal ?? fallbackTarget?.dealId ?? null;
  const deepQuoteId = routeSearch?.quote ?? fallbackTarget?.quoteId ?? null;
  // Backwards-compatible deep-link redirect (#10329): ?deal=<uuid>[&quote=<uuid>] lands on /$slug/deals/$dealId.
  useEffect(() => {
    if (!deepDealId) return;
    void navigate({
      to: '/$slug/deals/$dealId',
      params: { slug, dealId: deepDealId },
      search: deepQuoteId ? { quote: deepQuoteId, tab: 'quotes' } : {},
      replace: true,
    });
  }, [deepDealId, deepQuoteId, navigate, slug]);
  const openDealDetail = (dealId: string) => {
    void navigate({ to: '/$slug/deals/$dealId', params: { slug, dealId }, search: {} });
  };
  const [view, setViewState] = useState<View>(() => {
    if (routeSearch?.tab) return routeSearch.tab;
    try {
      return readDealView(window.location.search) ?? (wideScreen() ? 'board' : 'list');
    } catch {
      return 'board';
    }
  });
  useEffect(() => {
    if (routeSearch?.tab) setViewState(routeSearch.tab);
  }, [routeSearch?.tab]);
  const setView = (next: View) => {
    setViewState(next);
    try {
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${withDealView(window.location.search, next)}${window.location.hash}`);
    } catch {
      // No address to write: the view is kept in this page only.
    }
  };
  const nextCount = useNextStepCount();
  const stages = useQuery(orpc.crm.pipeline.stages.queryOptions({ input: {} }));
  // The first member to open the screen in an org with no pipeline gets the default stages.
  const setup = useMutation(
    orpc.crm.pipeline.setup.mutationOptions({
      onSuccess: async (data) => {
        queryClient.setQueryData(orpc.crm.pipeline.stages.queryKey({ input: {} }), data);
        // Cancel any in-flight board/list fetch that raced with pipeline setup so it refetches the newly created columns.
        await queryClient.cancelQueries({ queryKey: orpc.crm.deals.board.key() });
        await queryClient.cancelQueries({ queryKey: orpc.crm.deals.list.key() });
        refreshDeals();
      },
    }),
  );
  const { mutate: setupStages } = setup;
  const needsSetup = canEdit && stages.data?.length === 0;
  const pipelineReady = (!needsSetup || setup.isError) && !setup.isPending;
  useEffect(() => {
    if (needsSetup) setupStages({});
  }, [needsSetup, setupStages]);
  // The screen's filter and sort: what the bar shows, and what a picked view sets (the tabs above the bar). The board and
  // the list read the same filter, so one view shows the same deals as cards and as rows; the sort is the list's.
  const [bar, setBar] = useState<DealFilterState>(EMPTY_DEAL_FILTER);
  const [sort, setSort] = useState<SavedViewSort | null>(null);
  const [displayPrefs, displayPrefsActions] = useDealDisplayPrefs(slug);
  // Bumped when the screen sets the filter itself ("Xem tất cả" of a closed column): the saved-view tabs drop the picked view (#3489).
  const [viewClear, setViewClear] = useState(0);
  const scopeKey = `deals:${slug}`;
  const routeViewId = normalizeCrmViewId(routeSearch?.view);
  const appliedViewRef = useRef<string | null>(null);
  const readInitialView = () => {
    if (routeViewId) return routeViewId;
    try {
      return resolveInitialCrmView(typeof window !== 'undefined' ? window.location.search : '', slug, 'deals');
    } catch {
      return null;
    }
  };
  const [viewSelection, setViewSelection] = useState<{ key: string; id: string | null }>(() => ({
    key: scopeKey,
    id: readInitialView(),
  }));
  const activeViewId = viewSelection.key === scopeKey ? viewSelection.id : readInitialView();
  const prevSlugRef = useRef(slug);
  useEffect(() => {
    if (prevSlugRef.current === slug) return;
    prevSlugRef.current = slug;
    appliedViewRef.current = null;
    setBar(EMPTY_DEAL_FILTER);
    setSort(null);
    setViewSelection({ key: scopeKey, id: readInitialView() });
    // Re-initialize view selection when switching org.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, slug, routeViewId]);
  const prevRouteViewRef = useRef(routeViewId);
  useEffect(() => {
    if (prevRouteViewRef.current === routeViewId) return;
    prevRouteViewRef.current = routeViewId;
    if (routeViewId) {
      setViewSelection({ key: scopeKey, id: routeViewId });
    }
  }, [scopeKey, routeViewId]);
  useEffect(() => {
    if (!activeViewId) return;
    writeStoredCrmView(slug, 'deals', activeViewId);
    try {
      if (readCrmViewParam(window.location.search) !== activeViewId) {
        syncCrmViewUrl(activeViewId);
      }
    } catch {
      // No writable address bar in SSR or test environments.
    }
  }, [slug, activeViewId]);
  const handleActiveViewChange = (nextId: string | null) => {
    setViewSelection({ key: scopeKey, id: nextId });
    writeStoredCrmView(slug, 'deals', nextId);
    syncCrmViewUrl(nextId);
  };
  const dealPresets = useMemo<readonly ViewPreset[]>(
    () => [
      { id: 'preset:mine', label: t('presets.mine'), filters: { v: 1, all: [{ field: 'owner', op: 'is_me' }] } },
      { id: 'preset:overdue', label: t('presets.overdue'), filters: { v: 1, all: [{ field: 'expected_close', op: 'overdue' }] } },
      {
        id: 'preset:closing-soon',
        label: t('presets.closingSoon'),
        filters: { v: 1, all: [{ field: 'expected_close', op: 'within_next_days', value: DEAL_SOON_DAYS }] },
      },
      {
        id: 'preset:closing-this-month',
        label: t('presets.closingThisMonth'),
        filters: { v: 1, all: [{ field: 'expected_close', op: 'this_month' }] },
      },
      {
        id: 'preset:stale',
        label: t('presets.stale'),
        filters: { v: 1, all: [{ field: 'needs_followup', op: 'is', value: true }] },
      },
    ],
    [t],
  );
  const filters: FilterAst = dealFilterToAst(bar);
  const filtered = filters.all.length > 0;
  // The search waits for a pause in typing; the rest of the bar applies at once.
  const searchTerm = useDebounced(bar.search.trim(), SEARCH_PAUSE_MS);
  const applied: FilterAst = dealFilterToAst({ ...bar, search: searchTerm });
  const viewed = applied.all.length > 0 || sort !== null;
  const applyView = ({ filters: next, sort: nextSort }: ViewState) => {
    setBar(astToDealFilter(next));
    setSort(nextSort);
  };
  const deals = useInfiniteQuery({
    ...orpc.crm.deals.list.infiniteOptions({
      // With a filter or a sort the list pages by the last deal and its sort value; without, the newest-first cursor of before.
      input: (cursor: DealCursor | undefined) =>
        viewed ? { filters: applied, ...(sort ? { sort } : {}), ...(cursor ? { after: { id: cursor.id, value: cursor.value ?? null } } : {}) } : cursor ? { cursor } : {},
      initialPageParam: undefined as DealCursor | undefined,
      getNextPageParam: (page) => page.next ?? undefined,
      placeholderData: keepPreviousData,
    }),
  });
  const rows = deals.data?.pages.flatMap((p) => p.items) ?? [];
  const dealPartyIds = useMemo(() => [...new Set(rows.map((d) => d.partyId))].slice(0, 100), [rows]);
  const hygieneBatch = useQuery({
    ...orpc.crm.contacts.hygieneBatch.queryOptions({ input: { partyIds: dealPartyIds } }),
    enabled: view === 'list' && dealPartyIds.length > 0,
    retry: false,
    staleTime: 60_000,
  });
  const hygieneByParty = useMemo(() => indexHygieneBatch(hygieneBatch.data), [hygieneBatch.data]);
  // An org with no deal sees one action, the empty state's: the header's "Thêm deal" waits until there is a deal (#3647). The board's answer is the one DealBoard reads.
  const plainBoard = useQuery({ ...orpc.crm.deals.board.queryOptions({ input: {} }), enabled: pipelineReady && (view === 'board' || view === 'reports' || stagesOpen) });
  const dealCountsByStage = useMemo(() => {
    if (!plainBoard.data) return undefined;
    const counts = new Map<string, number>();
    for (const col of plainBoard.data.columns) {
      // Closed columns on the board only cover the last 30 days, while open columns hold exact active counts.
      if (col.stage.kind === 'open') counts.set(col.stage.id, col.count);
    }
    return counts;
  }, [plainBoard.data]);
  const noDeals =
    view === 'board'
      ? !filtered && !plainBoard.error && (!pipelineReady || isEmptyBoard(plainBoard.data))
      : view === 'list' && !filtered && !deals.isPending && !stages.isPending && !deals.error && !stages.error && rows.length === 0;
  // Snapshot unfiltered list rows for list-view KPIs so mobile/list view does not fire an extra crm.deals.board query.
  const [unfilteredRows, setUnfilteredRows] = useState<Deal[] | null>(null);
  useEffect(() => {
    if (!filtered && applied.all.length === 0 && !deals.isPlaceholderData && deals.data) {
      setUnfilteredRows(deals.data.pages.flatMap((p) => p.items));
    }
  }, [filtered, applied.all.length, deals.data, deals.isPlaceholderData]);
  const kpi = useMemo(() => {
    let openCount = 0;
    let openTotal = new Decimal(0);
    let overdueCount = 0;
    let wonCount = 0;
    let wonTotal = new Decimal(0);
    let lostCount = 0;
    let lostTotal = new Decimal(0);
    if (plainBoard.data) {
      for (const col of plainBoard.data.columns) {
        if (col.stage.kind === 'open') {
          openCount += col.count;
          openTotal = openTotal.plus(col.total);
          for (const card of col.cards) {
            if (isDealOverdue(card)) overdueCount += 1;
          }
        } else if (col.stage.kind === 'won') {
          wonCount += col.count;
          wonTotal = wonTotal.plus(col.total);
        } else if (col.stage.kind === 'lost') {
          lostCount += col.count;
          lostTotal = lostTotal.plus(col.total);
        }
      }
    } else {
      const source = unfilteredRows ?? rows;
      for (const deal of source) {
        if (deal.stageKind === 'open') {
          openCount += 1;
          openTotal = openTotal.plus(deal.amount);
          if (isDealOverdue(deal)) overdueCount += 1;
        } else if (deal.stageKind === 'won') {
          wonCount += 1;
          wonTotal = wonTotal.plus(deal.amount);
        } else if (deal.stageKind === 'lost') {
          lostCount += 1;
          lostTotal = lostTotal.plus(deal.amount);
        }
      }
    }
    return {
      ready: Boolean(plainBoard.data || unfilteredRows || rows.length > 0),
      openCount,
      openTotal: openTotal.toFixed(),
      overdueCount,
      wonCount,
      wonTotal: wonTotal.toFixed(),
      lostCount,
      lostTotal: lostTotal.toFixed(),
    };
  }, [plainBoard.data, unfilteredRows, rows]);
  const openStatusKpi = (status: 'open' | 'won' | 'lost') => {
    setBar({ ...EMPTY_DEAL_FILTER, status });
    setSort(null);
    appliedViewRef.current = null;
    handleActiveViewChange(null);
    setViewClear((n) => n + 1);
    setView(wideScreen() ? 'board' : 'list');
  };
  const openOverdueKpi = () => {
    setBar({ ...EMPTY_DEAL_FILTER, close: 'overdue' });
    setSort(null);
    appliedViewRef.current = null;
    handleActiveViewChange(null);
    setViewClear((n) => n + 1);
    setView(wideScreen() ? 'board' : 'list');
  };
  const head = [t('columns.title'), t('columns.party'), t('columns.stage'), t('columns.amount'), t('columns.expectedClose'), t('columns.owner'), ...(canEdit ? [''] : [])];
  const stageList = stages.data ?? [];

  return (
    <div
      className={
        view === 'board'
          ? 'flex flex-col px-4 py-3 md:h-[calc(100dvh-3.5rem)] md:overflow-hidden md:px-6'
          : 'px-4 py-3 md:px-6'
      }
    >
      <ScreenTitle name={t('title')} />
      <header className="mb-2.5 flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">{t('title')}</h1>
          <DealsWorkspaceTabs active="deals" slug={slug} />
          <Tabs className="max-w-full" value={view} onValueChange={(v) => setView(v as View)}>
            <TabsList className="scroll-fade-x max-w-full justify-start overflow-x-auto" aria-label={t('view.label')}>
              <TabsTrigger value="board">{t('view.board')}</TabsTrigger>
              <TabsTrigger value="list">{t('view.list')}</TabsTrigger>
              <TabsTrigger value="next" data-testid="next-steps-tab">
                {nextCount > 0 ? t('view.nextCount', { count: String(nextCount) }) : t('view.next')}
              </TabsTrigger>
              <TabsTrigger value="reports" data-testid="deals-reports-tab">
                {t('view.reports')}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canManage && !noDeals && (view === 'board' || view === 'list') && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="deals-edit-stages-btn"
              className={`shrink-0 ${PHONE_TARGET}`}
              onClick={() => setStagesOpen(true)}
            >
              {t('editStages')}
            </Button>
          )}
          {canEdit && !noDeals && (view === 'board' || view === 'list') && (
            <Button
              variant="outline"
              size="sm"
              data-testid="deals-import-csv-btn"
              className={`shrink-0 ${PHONE_TARGET}`}
              onClick={() => setImportOpen(true)}
            >
              {t('importCsv.button')}
            </Button>
          )}
          {canEdit && !noDeals && (
            <Button size="sm" className={`shrink-0 ${PHONE_TARGET}`} onClick={() => setCreateDialog({ open: true })}>
              {t('add')}
            </Button>
          )}
        </div>
      </header>
      {view === 'next' ? (
        <DealNextSteps canEdit={canEdit} canManage={canManage} slug={slug} />
      ) : view === 'reports' ? (
        <div className="space-y-4" data-testid="deals-reports-panel">
          <SalesWeekCard onOpenDeal={(dealId) => openDealDetail(dealId)} />
          {kpi.ready && (
            <StatStrip columns={4} data-testid="deals-stat-strip">
              <StatCard
                density="compact"
                data-testid="deals-stat-open"
                label={t('stats.openPipeline')}
                value={<MoneyText>{formatMoney(kpi.openTotal, locale, 'VND')}</MoneyText>}
                hint={t('stats.dealCount', { count: kpi.openCount })}
                active={bar.status === 'open' && bar.close === ''}
                onClick={() => openStatusKpi('open')}
              />
              <StatCard
                density="compact"
                data-testid="deals-stat-overdue"
                label={t('stats.overdue')}
                value={kpi.overdueCount}
                active={bar.close === 'overdue'}
                onClick={openOverdueKpi}
              />
              <StatCard
                density="compact"
                data-testid="deals-stat-won"
                label={t('stats.wonRecent')}
                value={<MoneyText>{formatMoney(kpi.wonTotal, locale, 'VND')}</MoneyText>}
                hint={t('stats.dealCount', { count: kpi.wonCount })}
                active={bar.status === 'won' && bar.close === ''}
                onClick={() => openStatusKpi('won')}
              />
              <StatCard
                density="compact"
                data-testid="deals-stat-lost"
                label={t('stats.lostRecent')}
                value={kpi.lostCount}
                hint={formatMoney(kpi.lostTotal, locale, 'VND')}
                active={bar.status === 'lost' && bar.close === ''}
                onClick={() => openStatusKpi('lost')}
              />
            </StatStrip>
          )}
        </div>
      ) : (
        <>
          {!noDeals && (
            <DealFilterBar
              bar={bar}
              setBar={setBar}
              sort={sort}
              setSort={setSort}
              stages={stageList}
              members={members}
              view={view === 'board' ? 'board' : 'list'}
              cardFields={displayPrefs.cardFields}
              onToggleCardField={displayPrefsActions.toggleCardField}
              onResetCardFields={displayPrefsActions.resetCardFields}
              onClearAll={() => {
                setBar(EMPTY_DEAL_FILTER);
                setSort(null);
                appliedViewRef.current = null;
                handleActiveViewChange(null);
                setViewClear((n) => n + 1);
              }}
              leading={
                <div className="min-w-0 max-w-full [&>div]:mb-0">
                  <ViewTabs
                    key={`deals:${slug}`}
                    scope={SCOPE}
                    filters={filters}
                    sort={sort}
                    onApply={applyView}
                    clearKey={viewClear}
                    presets={dealPresets}
                    activeViewId={activeViewId}
                    onActiveViewChange={handleActiveViewChange}
                    appliedViewRef={appliedViewRef}
                  />
                </div>
              }
            />
          )}
          {view === 'board' ? (
            <DealBoard
              enabled={pipelineReady}
              members={members}
              canEdit={canEdit}
              sort={sort}
              cardFields={displayPrefs.cardFields}
              columnCalc={displayPrefs.columnCalc}
              onColumnCalcChange={displayPrefsActions.setColumnCalc}
              onAdd={(stageId) => setCreateDialog({ open: true, ...(stageId ? { initialStageId: stageId } : {}) })}
              onImportCsv={() => setImportOpen(true)}
              onOpen={(deal) => openDealDetail(deal.id)}
              filters={applied.all.length > 0 ? applied : undefined}
              onShowAll={(kind) => {
                setBar(showAllClosed(kind));
                setSort(null);
                appliedViewRef.current = null;
                handleActiveViewChange(null);
                setViewClear((n) => n + 1);
                setView('list');
              }}
            />
          ) : deals.isPending || stages.isPending ? (
            <TableSkeleton columns={6} />
          ) : (deals.error || stages.error) && rows.length === 0 ? (
            <LoadError error={deals.error ?? stages.error} refetch={() => Promise.all([deals.refetch(), stages.refetch()])} isFetching={deals.isFetching || stages.isFetching} />
          ) : rows.length === 0 ? (
            filtered ? <Empty title={t('filters.noMatch')} /> : <DealsEmpty title={t('empty')} hint={canEdit ? t('emptyHint') : undefined} canEdit={canEdit} onAdd={() => setCreateDialog({ open: true })} onImportCsv={() => setImportOpen(true)} />
          ) : (
            <>
              <DataTable head={head} numeric={[3]} stacked>
                {rows.map((d) => (
                  <DealRow key={d.id} deal={d} hygiene={hygieneByParty.get(d.partyId) ?? null} stages={stageList} members={members} canEdit={canEdit} canDelete={d.canDelete} columns={head.length} onOpen={() => openDealDetail(d.id)} />
                ))}
              </DataTable>
              {deals.hasNextPage && (
                <div className="mt-3">
                  <Button variant="outline" size="sm" disabled={deals.isFetchingNextPage} onClick={() => void deals.fetchNextPage()}>
                    {t('loadMore')}
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}
      <CreateDealDialog
        open={createDialog.open}
        onOpenChange={(open) => setCreateDialog(open ? createDialog : { open: false })}
        members={members}
        stages={stages.data}
        initialStageId={createDialog.initialStageId ?? null}
      />
      <DealImportDialog open={importOpen} onOpenChange={setImportOpen} stages={stageList} />
      {canManage && (
        <PipelineStagesDialog
          open={stagesOpen}
          onOpenChange={setStagesOpen}
          slug={slug}
          dealCountsByStage={dealCountsByStage}
        />
      )}
    </div>
  );
}
