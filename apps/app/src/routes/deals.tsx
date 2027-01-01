// SPDX-License-Identifier: AGPL-3.0-only
// The deals screen (#2225, #2226, docs/plan/crm.md steps K1 and K2): the org's deals as the pipeline board (a column per
// stage, cards dragged between them) or as a list with party, stage, amount and expected close. A member adds, edits,
// moves and deletes deals; owners and admins edit the stages; a viewer reads. The board is the default on a wide screen,
// the list on a phone. Amounts are decimal strings and are shown as the reader's language groups them.
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { DEAL_BULK_MAX, DEAL_LOST_REASON_MAX, DEAL_PAGE_SIZE, type CrmHygieneBatchItem, type Deal, type DealCursor, type FilterAst, type PipelineStage, type SavedViewSort } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { CompanyAvatar } from '../components/company-avatar.tsx';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { ContactHygieneBadges, indexHygieneBatch } from '../components/crm-hygiene-badge.tsx';
import { DealBoard, DealsEmpty } from '../components/deal-board.tsx';
import { DealBulkBar } from '../components/deal-bulk-bar.tsx';
import { CreateDealDialog } from '../components/deal-create-dialog.tsx';
import { DealImportDialog } from '../components/deal-import-dialog.tsx';
import { DealFilterBar } from '../components/deal-filter-bar.tsx';
import { DealPartyDuplicate, refreshDeals, type Member } from '../components/deal-form.tsx';
import { DealNextSteps, useNextStepCount } from '../components/deal-next-steps.tsx';
import { DyStaleDealsBanner } from '../components/deal-dy-stale-followup.tsx';
import { DealRenewalsTab } from '../components/deal-renewals-tab.tsx';
import { HotLeadsQueue } from '../components/hot-leads-queue.tsx';
import { PromoCodesTab } from '../components/promo-codes-tab.tsx';
import { ReferralProgramPanel } from '../components/referral-program-panel.tsx';
import { ServicePacksTab } from '../components/service-packs-tab.tsx';
import { PriceListsBundlesTab } from '../components/price-lists-bundles-tab.tsx';
import { DealsAnalyticsTab } from '../components/deals-analytics-tab.tsx';
import { DealsWorkspaceTabs } from '../components/deals-workspace-tabs.tsx';
import { PipelineStagesDialog } from '../components/pipeline-stages-dialog.tsx';
import { DataTable, Empty, ErrorText, Field, LoadError, MoneyText, ScreenTitle, TableSkeleton } from '../components/ui.tsx';
import { ViewTabs, type ViewPreset, type ViewState } from '../components/view-tabs.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  defaultDealGetInput,
  normalizeCrmId,
  prefetchCrmEntity,
  scheduleIdleCrmWarm,
  selectIdleWarmDealIds,
  selectIdleWarmDealIdsFromBoard,
} from '../lib/crm-prefetch.ts';
import { captureCurrentOrg } from '../lib/project-optimistic.ts';
import { isSaveDataEnabled } from '../lib/route-prefetch.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import { normalizeCrmViewId, readCrmViewParam, resolveInitialCrmView, syncCrmViewUrl, writeStoredCrmView } from '../lib/crm-view-prefs.ts';
import { DEAL_CSV_FILTERED_MAX, buildDealsCsv, dealsCsvFilename, downloadDealsCsv } from '../lib/deal-csv-export.ts';
import { useDealDisplayPrefs } from '../lib/deal-display-prefs.ts';
import { DEAL_SOON_DAYS, EMPTY_DEAL_FILTER, astToDealFilter, dealFilterToAst, type DealFilterState } from '../lib/deal-filter.ts';
import { dealTopTabOf, isDealOverdue, isEmptyBoard, normalizeDealView, readDealTarget, readDealView, showAllClosed, withDealView, type DealOverviewView, type DealTopTab, type DealView } from '../lib/deal-board.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { activePipelinesOf, activeStagesOf, defaultPipelineOf, normalizePipelines, stagesForPipeline } from '../lib/pipelines.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { AiWrittenBadge } from '../components/ai-written-badge.tsx';

const refresh = refreshDeals;
const SCOPE = 'crm.deal';
// The search waits for a pause in typing, so one request goes out per word and not per key.
const SEARCH_PAUSE_MS = 300;

function DealRow({ deal, hygiene, stages, showPipelineName, pipelineArchived, members, canEdit, canDelete, columns, selected, selectDisabled, onSelect, onOpen }: { deal: Deal; hygiene?: CrmHygieneBatchItem | null; stages: readonly PipelineStage[]; showPipelineName?: boolean | undefined; pipelineArchived?: boolean | undefined; members: readonly Member[]; canEdit: boolean; canDelete: boolean; columns: number; selected: boolean; selectDisabled: boolean; onSelect: (checked: boolean) => void; onOpen: () => void }) {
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
        <TableCell className="w-10">
          <Checkbox
            checked={selected}
            disabled={selectDisabled}
            aria-label={t('bulk.selectRow', { title: deal.title })}
            data-testid="deal-row-checkbox"
            onCheckedChange={(on) => onSelect(on === true)}
          />
        </TableCell>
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
          {showPipelineName && deal.pipelineName && (
            <p className="text-xs text-muted-foreground" data-testid="deal-row-pipeline">
              {deal.pipelineName}
            </p>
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
          {canEdit && !pipelineArchived ? (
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
  const tCf = useTranslations('crmCustomFields');
  const common = useTranslations('common');
  const org = useQuery(orpc.org.get.queryOptions());
  const role = org.data?.role;
  const baseCurrency = org.data?.baseCurrency ?? 'VND';
  const canEdit = role === 'owner' || role === 'admin' || role === 'member';
  const members = org.data?.members ?? [];
  const canManage = role === 'owner' || role === 'admin';
  const [createDialog, setCreateDialog] = useState<{ open: boolean; initialStageId?: string | null }>({ open: false });
  const [importOpen, setImportOpen] = useState(false);
  const [stagesOpen, setStagesOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [exportingCsv, setExportingCsv] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [exportError, setExportError] = useState<unknown>(null);
  const exportRunIdRef = useRef(0);
  const exportNoticeRef = useRef<HTMLDivElement>(null);
  const shouldFocusExportNoticeRef = useRef(false);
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
  const routeTab = normalizeDealView(routeSearch?.tab);
  const [view, setViewState] = useState<View>(() => {
    if (routeTab) return routeTab;
    try {
      return readDealView(window.location.search) ?? (wideScreen() ? 'board' : 'list');
    } catch {
      return 'board';
    }
  });
  const [lastOverviewView, setLastOverviewView] = useState<DealOverviewView>(() => {
    if (view !== 'analytics') return view;
    return wideScreen() ? 'board' : 'list';
  });
  useEffect(() => {
    if (routeTab) {
      setViewState(routeTab);
      if (routeTab !== 'analytics') setLastOverviewView(routeTab);
    }
  }, [routeTab]);
  const setView = (next: View) => {
    setViewState(next);
    if (next !== 'analytics') setLastOverviewView(next);
    try {
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${withDealView(window.location.search, next)}${window.location.hash}`);
    } catch {
      // No address to write: the view is kept in this page only.
    }
  };
  const topTab: DealTopTab = dealTopTabOf(view);
  const setTopTab = (next: DealTopTab) => {
    setView(next === 'analytics' ? 'analytics' : lastOverviewView);
  };
  const nextCount = useNextStepCount();
  const pipelinesQuery = useQuery(orpc.crm.pipeline.list.queryOptions({ input: {} }));
  const pipelines = normalizePipelines(pipelinesQuery.data);
  const activePipelines = activePipelinesOf(pipelines);
  const activePipelineIds = useMemo(() => new Set(activePipelines.map((p) => p.id)), [activePipelines]);
  const hasMultiplePipelines = activePipelines.length >= 2;
  const defaultPipeline = defaultPipelineOf(activePipelines);
  const [pickedPipelineId, setPickedPipelineId] = useState<string | 'all' | null>(null);
  const validPickedPipelineId =
    pickedPipelineId && pickedPipelineId !== 'all' && activePipelines.some((p) => p.id === pickedPipelineId)
      ? pickedPipelineId
      : null;
  const boardPipelineId = hasMultiplePipelines ? (validPickedPipelineId ?? defaultPipeline?.id) : undefined;
  const listOrAnalyticsPipelineId = hasMultiplePipelines ? (validPickedPipelineId ?? undefined) : undefined;
  const activePipelineForDialogs = view === 'board' ? boardPipelineId : (listOrAnalyticsPipelineId ?? defaultPipeline?.id);
  const stagesQueryInput =
    view === 'board' && boardPipelineId
      ? { pipelineId: boardPipelineId }
      : listOrAnalyticsPipelineId
        ? { pipelineId: listOrAnalyticsPipelineId }
        : {};
  const stages = useQuery(orpc.crm.pipeline.stages.queryOptions({ input: stagesQueryInput }));
  // When the Deals list is filtered to a single pipeline in a multi-pipeline org, load all pipelines' stages
  // for DealBulkBar so users can bulk-move deals across active pipelines without clearing the filter (#12026).
  const needsAllStagesForBulk =
    canEdit &&
    ((view === 'list' && hasMultiplePipelines && Boolean(listOrAnalyticsPipelineId)) || view === 'renewals');
  const allStages = useQuery({
    ...orpc.crm.pipeline.stages.queryOptions({ input: {} }),
    enabled: needsAllStagesForBulk,
  });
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
  const needsSetup = canEdit && !boardPipelineId && !listOrAnalyticsPipelineId && stages.data?.length === 0;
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
    setPickedPipelineId(null);
    setSelectedIds(new Set());
    exportRunIdRef.current += 1;
    shouldFocusExportNoticeRef.current = false;
    setExportingCsv(false);
    setExportNotice(null);
    setExportError(null);
    setViewSelection({ key: scopeKey, id: readInitialView() });
    // Re-initialize view selection when switching org.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, slug, routeViewId]);
  useEffect(
    () => () => {
      exportRunIdRef.current += 1;
    },
    [],
  );
  useEffect(() => {
    if (shouldFocusExportNoticeRef.current && exportNotice !== null) {
      shouldFocusExportNoticeRef.current = false;
      exportNoticeRef.current?.focus();
    }
  }, [exportNotice]);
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
  const selectionResetKey = `${slug}|${view}|${pickedPipelineId ?? ''}|${JSON.stringify(applied)}|${JSON.stringify(sort)}`;
  const prevSelectionResetRef = useRef(selectionResetKey);
  useEffect(() => {
    if (prevSelectionResetRef.current === selectionResetKey) return;
    prevSelectionResetRef.current = selectionResetKey;
    setSelectedIds(new Set());
  }, [selectionResetKey]);
  const applyView = ({ filters: next, sort: nextSort }: ViewState) => {
    setBar(astToDealFilter(next));
    setSort(nextSort);
  };
  const dealCustomFieldsQuery = useQuery({
    ...orpc.crm.crmCustomFields.list.queryOptions({ input: { entityType: 'deal' } }),
    retry: false,
    staleTime: 60_000,
  });
  const dealCustomFields = Array.isArray(dealCustomFieldsQuery.data) ? dealCustomFieldsQuery.data : [];
  const deals = useInfiniteQuery({
    ...orpc.crm.deals.list.infiniteOptions({
      // With a filter or a sort the list pages by the last deal and its sort value; without, the newest-first cursor of before.
      input: (cursor: DealCursor | undefined) => {
        const scope = listOrAnalyticsPipelineId ? { pipelineId: listOrAnalyticsPipelineId } : {};
        return viewed
          ? { ...scope, filters: applied, ...(sort ? { sort } : {}), ...(cursor ? { after: { id: cursor.id, value: cursor.value ?? null } } : {}) }
          : cursor
            ? { ...scope, cursor }
            : scope;
      },
      initialPageParam: undefined as DealCursor | undefined,
      getNextPageParam: (page) => page.next ?? undefined,
      placeholderData: keepPreviousData,
    }),
    enabled: view === 'list',
  });
  const rows = useMemo(() => deals.data?.pages.flatMap((p) => p.items) ?? [], [deals.data]);
  const dealPartyIds = useMemo(() => [...new Set(rows.map((d) => d.partyId))].slice(0, 100), [rows]);
  const hygieneBatch = useQuery({
    ...orpc.crm.contacts.hygieneBatch.queryOptions({ input: { partyIds: dealPartyIds } }),
    enabled: view === 'list' && dealPartyIds.length > 0,
    retry: false,
    staleTime: 60_000,
  });
  const hygieneByParty = useMemo(() => indexHygieneBatch(hygieneBatch.data), [hygieneBatch.data]);
  // An org with no deal sees one action, the empty state's: the header's "Thêm deal" waits until there is a deal (#3647). The board's answer is the one DealBoard reads.
  const plainBoardInput = boardPipelineId ? { pipelineId: boardPipelineId } : {};
  const plainBoard = useQuery({ ...orpc.crm.deals.board.queryOptions({ input: plainBoardInput }), enabled: pipelineReady && (view === 'board' || stagesOpen) });
  const activeQueryClient = useQueryClient();
  const pageVisible = useDocumentVisible();
  const cacheEpoch = getCacheEpoch(activeQueryClient);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const orgMatchesSlug = Boolean(slug && org.data?.slug === slug);
  const boardReadyForWarm =
    view === 'board' &&
    pipelineReady &&
    !filtered &&
    orgMatchesSlug &&
    !plainBoard.isPending &&
    !plainBoard.isFetching &&
    !plainBoard.isPlaceholderData &&
    !plainBoard.error &&
    Array.isArray(plainBoard.data?.columns);
  const listReadyForWarm =
    view === 'list' &&
    orgMatchesSlug &&
    !deals.isPending &&
    !deals.isFetching &&
    !deals.isPlaceholderData &&
    !deals.error &&
    Array.isArray(deals.data?.pages);
  const dealsReadyForWarm = boardReadyForWarm || listReadyForWarm;
  const idleWarmDealIds = useMemo(() => {
    if (boardReadyForWarm && plainBoard.data?.columns) {
      return selectIdleWarmDealIdsFromBoard(plainBoard.data.columns);
    }
    if (listReadyForWarm) {
      return selectIdleWarmDealIds(rows);
    }
    return [];
  }, [boardReadyForWarm, listReadyForWarm, plainBoard.data?.columns, rows]);
  const idleWarmDealKey = idleWarmDealIds.join(',');
  const idleWarmDealIdsRef = useRef(idleWarmDealIds);
  idleWarmDealIdsRef.current = idleWarmDealIds;

  // Hover/focus intent prefetching is already handled by router.tsx (`defaultPreload: 'intent'`, 120 ms),
  // whose `dealDetailRoute` loader prefetches `crm.deals.get` and `crm.pipeline.stages`.
  // Here we idle-warm `crm.deals.get` for up to 2 top open deals on the active board or list.
  useEffect(() => {
    if (!dealsReadyForWarm || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmDealIdsRef.current;
    if (targets.length === 0) return;
    if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
    const originSlug = slug;
    const originEpoch = getCacheEpoch(activeQueryClient);
    if (!originSlug || captureCurrentOrg() !== originSlug) return;

    const handle = scheduleIdleCrmWarm({
      ids: targets,
      isCancelled: () => {
        if (activeSlugRef.current !== originSlug) return true;
        if (getCacheEpoch(activeQueryClient) !== originEpoch) return true;
        return captureCurrentOrg() !== originSlug;
      },
      onWarm: (targetId) => {
        const normalizedId = normalizeCrmId(targetId);
        if (!normalizedId) return Promise.resolve();
        if (activeSlugRef.current !== originSlug) return Promise.resolve();
        if (getCacheEpoch(activeQueryClient) !== originEpoch) return Promise.resolve();
        return prefetchCrmEntity(
          {
            queryClient: activeQueryClient,
            orgSlug: originSlug,
            getCurrentOrg: () => {
              if (getCacheEpoch(activeQueryClient) !== originEpoch) return null;
              return captureCurrentOrg();
            },
            getQueryOptions: (id) =>
              orpc.crm.deals.get.queryOptions({ input: defaultDealGetInput(id) }),
            getEpoch: () => getCacheEpoch(activeQueryClient),
            ignoreInvalidatedWithinStaleTime: true,
          },
          normalizedId,
        );
      },
    });
    return () => handle.cancel();
  }, [
    activeQueryClient,
    dealsReadyForWarm,
    pageVisible,
    slug,
    cacheEpoch,
    selectionResetKey,
    idleWarmDealKey,
  ]);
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
  const isAllPipelinesScope = hasMultiplePipelines && !listOrAnalyticsPipelineId;
  const openStatusKpi = (status: 'open' | 'won' | 'lost', ownerUserId?: string | null) => {
    setBar({ ...EMPTY_DEAL_FILTER, status, owner: ownerUserId ?? '' });
    setSort(null);
    appliedViewRef.current = null;
    handleActiveViewChange(null);
    setViewClear((n) => n + 1);
    // Board closed columns only cover the last 30 days and board always scopes to one pipeline, so won/lost or All-pipelines drill-downs open list view.
    setView(status === 'open' && wideScreen() && !isAllPipelinesScope ? 'board' : 'list');
  };
  const openOverdueKpi = (ownerUserId?: string | null) => {
    setBar({ ...EMPTY_DEAL_FILTER, close: 'overdue', owner: ownerUserId ?? '' });
    setSort(null);
    appliedViewRef.current = null;
    handleActiveViewChange(null);
    setViewClear((n) => n + 1);
    setView(wideScreen() && !isAllPipelinesScope ? 'board' : 'list');
  };
  const selectedDeals = useMemo(() => rows.filter((d) => selectedIds.has(d.id)).slice(0, DEAL_BULK_MAX), [rows, selectedIds]);
  const selectedIdSet = useMemo(() => new Set(selectedDeals.map((d) => d.id)), [selectedDeals]);
  const selectableIds = useMemo(() => rows.slice(0, DEAL_BULK_MAX).map((d) => d.id), [rows]);
  const allSelectableChecked = selectableIds.length > 0 && selectableIds.every((id) => selectedIdSet.has(id));
  const someSelected = selectedIdSet.size > 0 && !allSelectableChecked;
  const cappedAtMax = selectedIdSet.size >= DEAL_BULK_MAX && (rows.length > DEAL_BULK_MAX || Boolean(deals.hasNextPage));
  const toggleSelectAll = (checked: boolean) => {
    setSelectedIds(checked ? new Set(selectableIds) : new Set());
  };
  const toggleSelectDeal = (dealId: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(rows.filter((r) => prev.has(r.id)).map((r) => r.id));
      if (!checked) next.delete(dealId);
      else if (next.size < DEAL_BULK_MAX) next.add(dealId);
      return next;
    });
  };
  const selectAllHeader = (
    <Checkbox
      checked={allSelectableChecked}
      indeterminate={someSelected}
      aria-label={rows.length > DEAL_BULK_MAX || deals.hasNextPage ? t('bulk.selectAllCapped', { max: DEAL_BULK_MAX }) : t('bulk.selectAll')}
      data-testid="deals-select-all-checkbox"
      onCheckedChange={(on) => toggleSelectAll(on === true)}
    />
  );
  const head = [selectAllHeader, t('columns.title'), t('columns.party'), t('columns.stage'), t('columns.amount'), t('columns.expectedClose'), t('columns.owner'), ...(canEdit ? [''] : [])];
  const stageList = stages.data ?? [];
  const bulkStageList = needsAllStagesForBulk ? (allStages.data ?? stageList) : stageList;
  const exportDisabled =
    exportingCsv ||
    !stages.data ||
    stages.isPending ||
    (view === 'list' && (deals.isPending || rows.length === 0)) ||
    (view === 'board' && (!pipelineReady || noDeals));
  const handleExportFilteredCsv = async () => {
    if (exportingCsv || exportDisabled) return;
    const runId = exportRunIdRef.current + 1;
    exportRunIdRef.current = runId;
    const orgClient = clientForOrg(slug);
    const exportPipelineId =
      view === 'board' ? (boardPipelineId ?? plainBoard.data?.pipelineId) : listOrAnalyticsPipelineId;
    const exportScope = exportPipelineId ? { pipelineId: exportPipelineId } : {};
    const exportFilters = applied;
    const exportSort = sort;
    const exportViewed = exportFilters.all.length > 0 || exportSort !== null;
    const exportStages = stageList;
    const exportMembers = members;
    const shouldFetchCustomFields = !dealCustomFieldsQuery.isSuccess || dealCustomFields.length > 0;
    setExportingCsv(true);
    setExportNotice(null);
    setExportError(null);
    try {
      const collected: Deal[] = [];
      let cursor: DealCursor | undefined;
      let truncated = false;
      for (;;) {
        const page = await orgClient.crm.deals.list({
          ...exportScope,
          limit: DEAL_PAGE_SIZE,
          ...(exportViewed
            ? {
                filters: exportFilters,
                ...(exportSort ? { sort: exportSort } : {}),
                ...(cursor ? { after: { id: cursor.id, value: cursor.value ?? null } } : {}),
              }
            : cursor
              ? { cursor }
              : {}),
        });
        if (exportRunIdRef.current !== runId) return;
        for (const item of page.items) {
          if (collected.length >= DEAL_CSV_FILTERED_MAX) {
            truncated = true;
            break;
          }
          collected.push(item);
        }
        if (truncated || !page.next || page.items.length === 0) break;
        cursor = page.next;
      }
      if (exportRunIdRef.current !== runId) return;
      if (collected.length === 0) {
        shouldFocusExportNoticeRef.current = true;
        setExportNotice(t('exportCsvEmpty'));
        return;
      }
      let customFieldsExport:
        | {
            definitions: Awaited<ReturnType<typeof orgClient.crm.crmCustomFields.valuesBatch>>['definitions'];
            byEntityId: Record<string, Record<string, string | boolean | null>>;
            yesLabel: string;
            noLabel: string;
          }
        | undefined;
      if (shouldFetchCustomFields) {
        const mergedValues: Record<string, Record<string, string | boolean | null>> = {};
        let definitions: Awaited<ReturnType<typeof orgClient.crm.crmCustomFields.valuesBatch>>['definitions'] = [];
        for (let i = 0; i < collected.length; i += 200) {
          const batchIds = collected.slice(i, i + 200).map((d) => d.id);
          const batch = await orgClient.crm.crmCustomFields.valuesBatch({
            entityType: 'deal',
            entityIds: batchIds,
          });
          if (exportRunIdRef.current !== runId) return;
          if (i === 0 && Array.isArray(batch?.definitions)) definitions = batch.definitions;
          if (definitions.length === 0) break;
          if (batch?.byEntityId && typeof batch.byEntityId === 'object') {
            Object.assign(mergedValues, batch.byEntityId);
          }
        }
        if (definitions.length > 0) {
          customFieldsExport = {
            definitions,
            byEntityId: mergedValues,
            yesLabel: tCf('detail.yes'),
            noLabel: tCf('detail.no'),
          };
        }
      }
      const csv = buildDealsCsv(
        collected,
        exportStages,
        exportMembers,
        {
          headers: {
            title: t('bulk.csvHeaders.title'),
            party: t('bulk.csvHeaders.party'),
            stage: t('bulk.csvHeaders.stage'),
            status: t('bulk.csvHeaders.status'),
            amount: t('bulk.csvHeaders.amount'),
            currency: t('bulk.csvHeaders.currency'),
            expectedClose: t('bulk.csvHeaders.expectedClose'),
            owner: t('bulk.csvHeaders.owner'),
            lostReason: t('bulk.csvHeaders.lostReason'),
            closedAt: t('bulk.csvHeaders.closedAt'),
            createdAt: t('bulk.csvHeaders.createdAt'),
          },
          statusLabels: {
            open: t('bulk.csvStatus.open'),
            won: t('bulk.csvStatus.won'),
            lost: t('bulk.csvStatus.lost'),
          },
        },
        customFieldsExport,
      );
      downloadDealsCsv(dealsCsvFilename(slug), csv);
      shouldFocusExportNoticeRef.current = true;
      setExportNotice(
        truncated
          ? t('exportedFilteredCsvTruncated', { count: collected.length, limit: DEAL_CSV_FILTERED_MAX })
          : t('exportedFilteredCsv', { count: collected.length }),
      );
    } catch (error) {
      if (exportRunIdRef.current === runId) {
        setExportError(error);
      }
    } finally {
      if (exportRunIdRef.current === runId) {
        setExportingCsv(false);
      }
    }
  };

  return (
    <div
      className={
        view === 'board'
          ? 'relative flex flex-col px-4 py-3 md:h-[calc(100dvh-var(--shell-topbar-h))] md:overflow-hidden md:px-6'
          : 'px-4 py-3 md:px-6'
      }
    >
      <ScreenTitle name={t('title')} />
      <header className="mb-2.5 flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">{t('title')}</h1>
          <DealsWorkspaceTabs active="deals" slug={slug} />
          <Tabs className="max-w-full" value={topTab} onValueChange={(v) => setTopTab(v as DealTopTab)} data-testid="deals-top-tabs">
            <TabsList className="scroll-fade-x max-w-full justify-start overflow-x-auto" aria-label={t('view.topLabel')}>
              <TabsTrigger value="overview" data-testid="deals-overview-tab">
                {t('view.overview')}
              </TabsTrigger>
              <TabsTrigger value="analytics" data-testid="deals-analytics-tab">
                {t('view.analytics')}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {topTab === 'overview' && (
            <Tabs className="max-w-full" value={view} onValueChange={(v) => setView(v as DealOverviewView)} data-testid="deals-overview-switcher">
              <TabsList className="scroll-fade-x max-w-full justify-start overflow-x-auto" aria-label={t('view.label')}>
                <TabsTrigger value="board">{t('view.board')}</TabsTrigger>
                <TabsTrigger value="list">{t('view.list')}</TabsTrigger>
                <TabsTrigger value="hot_leads" data-testid="hot-leads-tab">
                  {t('view.hotLeads')}
                </TabsTrigger>
                <TabsTrigger value="next" data-testid="next-steps-tab">
                  {nextCount > 0 ? t('view.nextCount', { count: String(nextCount) }) : t('view.next')}
                </TabsTrigger>
                <TabsTrigger value="renewals" data-testid="renewals-tab">
                  {t('view.renewals')}
                </TabsTrigger>
                <TabsTrigger value="promos" data-testid="promos-tab">
                  {t('view.promos')}
                </TabsTrigger>
                <TabsTrigger value="referrals" data-testid="referrals-tab">
                  {t('view.referrals')}
                </TabsTrigger>
                <TabsTrigger value="packs" data-testid="packs-tab">
                  {t('view.packs')}
                </TabsTrigger>
                <TabsTrigger value="pricing" data-testid="pricing-tab">
                  {t('view.pricing')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          )}
          {hasMultiplePipelines && view !== 'hot_leads' && view !== 'next' && view !== 'renewals' && view !== 'promos' && view !== 'referrals' && view !== 'packs' && view !== 'pricing' && (
            <NativeSelect
              size="sm"
              aria-label={t('pipeline.switcherLabel')}
              data-testid="deals-pipeline-switcher"
              className={`w-auto min-w-40 ${PHONE_TARGET}`}
              value={view === 'board' ? (boardPipelineId ?? '') : (listOrAnalyticsPipelineId ?? 'all')}
              onChange={(e) => {
                const next = e.target.value;
                setPickedPipelineId(next === 'all' ? 'all' : next);
                if (bar.stage) setBar((prev) => ({ ...prev, stage: '' }));
              }}
            >
              {view !== 'board' && <option value="all">{t('pipeline.allPipelines')}</option>}
              {activePipelines.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </NativeSelect>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canManage && (!noDeals || hasMultiplePipelines) && (view === 'board' || view === 'list') && (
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
          {!noDeals && (view === 'board' || view === 'list') && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="deals-export-filtered-csv-btn"
              className={`shrink-0 ${PHONE_TARGET}`}
              loading={exportingCsv}
              disabled={exportDisabled}
              onClick={() => void handleExportFilteredCsv()}
            >
              {exportingCsv ? t('exportingCsv') : t('exportFilteredCsv')}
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
      {view === 'hot_leads' ? (
        <HotLeadsQueue slug={slug} canEdit={canEdit} canManage={canManage} />
      ) : view === 'next' ? (
        <DealNextSteps canEdit={canEdit} canManage={canManage} slug={slug} />
      ) : view === 'renewals' ? (
        <DealRenewalsTab
          slug={slug}
          canEdit={canEdit}
          pipelines={activePipelines}
          allStages={allStages.data ?? stageList}
        />
      ) : view === 'promos' ? (
        <PromoCodesTab canEdit={canEdit} baseCurrency={baseCurrency} />
      ) : view === 'referrals' ? (
        <ReferralProgramPanel canManage={canManage} canEdit={canEdit} />
      ) : view === 'packs' ? (
        <ServicePacksTab slug={slug} canEdit={canEdit} canManage={canManage} baseCurrency={baseCurrency} />
      ) : view === 'pricing' ? (
        <PriceListsBundlesTab canManage={canManage} baseCurrency={baseCurrency} />
      ) : view === 'analytics' ? (
        <DealsAnalyticsTab
          key={slug}
          members={members}
          pipelineId={listOrAnalyticsPipelineId ?? null}
          pipelines={activePipelines}
          canUseInsights={canEdit}
          onOpenDeal={(dealId) => openDealDetail(dealId)}
          onOpenStatus={openStatusKpi}
          onOpenOverdue={openOverdueKpi}
        />
      ) : (
        <>
          {exportNotice !== null && (
            <div
              ref={exportNoticeRef}
              tabIndex={-1}
              role="status"
              aria-live="polite"
              data-testid="deals-export-notice"
              className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground outline-none"
            >
              <span>{exportNotice}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                aria-label={t('dismissExportNotice')}
                onClick={() => setExportNotice(null)}
              >
                {common('close')}
              </Button>
            </div>
          )}
          {exportError !== null && (
            <div className="mb-2.5" data-testid="deals-export-error">
              <ErrorText>{errorMessage(exportError)}</ErrorText>
            </div>
          )}
          <DyStaleDealsBanner
            canEdit={canEdit}
            canManage={canManage}
            onOpenDeal={openDealDetail}
          />
          {!noDeals && (
            <DealFilterBar
              bar={bar}
              setBar={setBar}
              sort={sort}
              setSort={setSort}
              stages={listOrAnalyticsPipelineId ? stageList : activeStagesOf(stageList, activePipelines)}
              members={members}
              view={view === 'board' ? 'board' : 'list'}
              cardFields={displayPrefs.cardFields}
              onToggleCardField={displayPrefsActions.toggleCardField}
              onResetCardFields={displayPrefsActions.resetCardFields}
              customFields={dealCustomFields}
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
              orgSlug={slug}
              pipelineId={boardPipelineId}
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
                if (hasMultiplePipelines && boardPipelineId && !validPickedPipelineId) {
                  setPickedPipelineId(boardPipelineId);
                }
                setBar(showAllClosed(kind));
                setSort(null);
                appliedViewRef.current = null;
                handleActiveViewChange(null);
                setViewClear((n) => n + 1);
                setView('list');
              }}
            />
          ) : deals.isPending || stages.isPending ? (
            <TableSkeleton columns={head.length} />
          ) : (deals.error || stages.error) && rows.length === 0 ? (
            <LoadError error={deals.error ?? stages.error} refetch={() => Promise.all([deals.refetch(), stages.refetch()])} isFetching={deals.isFetching || stages.isFetching} />
          ) : rows.length === 0 ? (
            filtered ? <Empty title={t('filters.noMatch')} /> : <DealsEmpty title={t('empty')} hint={canEdit ? t('emptyHint') : undefined} canEdit={canEdit} onAdd={() => setCreateDialog({ open: true })} onImportCsv={() => setImportOpen(true)} />
          ) : (
            <>
              <div className="mb-2 flex items-center justify-between gap-2 sm:hidden">
                <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                  <Checkbox
                    checked={allSelectableChecked}
                    indeterminate={someSelected}
                    aria-label={rows.length > DEAL_BULK_MAX || deals.hasNextPage ? t('bulk.selectAllCapped', { max: DEAL_BULK_MAX }) : t('bulk.selectAll')}
                    onCheckedChange={(on) => toggleSelectAll(on === true)}
                  />
                  <span>{t('bulk.selectAllShort')}</span>
                </label>
              </div>
              <DealBulkBar
                selectedDeals={selectedDeals}
                cappedAtMax={cappedAtMax}
                canEdit={canEdit}
                stages={bulkStageList}
                pipelines={activePipelines}
                members={members}
                orgSlug={slug}
                hasCustomFields={!dealCustomFieldsQuery.isSuccess || dealCustomFields.length > 0}
                onClearSelection={() => setSelectedIds(new Set())}
              />
              <DataTable head={head} numeric={[4]} stacked>
                {rows.map((d) => {
                  const isSelected = selectedIdSet.has(d.id);
                  return (
                    <DealRow
                      key={d.id}
                      deal={d}
                      hygiene={hygieneByParty.get(d.partyId) ?? null}
                      stages={stagesForPipeline(stageList, d.pipelineId)}
                      showPipelineName={(hasMultiplePipelines && !listOrAnalyticsPipelineId) || Boolean(d.pipelineId && activePipelineIds.size > 0 && !activePipelineIds.has(d.pipelineId))}
                      pipelineArchived={Boolean(d.pipelineId && activePipelineIds.size > 0 && !activePipelineIds.has(d.pipelineId))}
                      members={members}
                      canEdit={canEdit}
                      canDelete={d.canDelete}
                      columns={head.length}
                      selected={isSelected}
                      selectDisabled={!isSelected && selectedIdSet.size >= DEAL_BULK_MAX}
                      onSelect={(checked) => toggleSelectDeal(d.id, checked)}
                      onOpen={() => openDealDetail(d.id)}
                    />
                  );
                })}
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
        pipelines={activePipelines}
        initialPipelineId={activePipelineForDialogs ?? null}
        initialStageId={createDialog.initialStageId ?? null}
        baseCurrency={baseCurrency}
      />
      <DealImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        stages={stageList}
        pipelines={activePipelines}
        pipelineId={activePipelineForDialogs ?? null}
        baseCurrency={baseCurrency}
      />
      {canManage && (
        <PipelineStagesDialog
          open={stagesOpen}
          onOpenChange={setStagesOpen}
          slug={slug}
          dealCountsByStage={dealCountsByStage}
          initialPipelineId={activePipelineForDialogs ?? null}
        />
      )}
    </div>
  );
}
