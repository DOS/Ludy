// SPDX-License-Identifier: AGPL-3.0-only
// Contacts and Companies (CRM plan 6, step K4, #2228, #2438, #10565, #10566): the people and companies of the org,
// which are its parties, as two full-bleed lists (Người liên hệ and Công ty, the same screen with the kind fixed) to
// search, filter and save views of. A person shows their company (linked to Company Detail) and a company shows its
// tax code, people count, and open deals. Search ignores Vietnamese marks and finds a phone number written any way
// ("nguyen" finds "Nguyễn"); the tabs in the FilterBar open the member's own views and the org's shared ones. Owners,
// admins and members add a contact or company in the Clarify 2-column modal (components/add-contact-panel.tsx); rows
// navigate directly to dedicated 2-column detail pages (/$slug/contacts/$contactId and /$slug/companies/$companyId).
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  CONTACT_PAGE_MAX,
  FILTER_MAX_CONDITIONS,
  PARTY_BULK_MAX,
  PARTY_LIFECYCLE_STAGES,
  PARTY_TAG_MAX_LENGTH,
  TARGET_ACCOUNT_TIERS,
  type Contact,
  type CrmHygieneBatchItem,
  type FilterAst,
  type FilterCondition,
  type PartyLifecycleStage,
  type SavedViewSort,
  type TargetAccountTier,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { AddContactPanel } from '../components/add-contact-panel.tsx';
import { AiWrittenBadge } from '../components/ai-written-badge.tsx';
import { CompanyAvatar } from '../components/company-avatar.tsx';
import { ConditionChips } from '../components/condition-chips.tsx';
import { ContactBulkBar, buildContactCsvLabels } from '../components/contact-bulk-bar.tsx';
import { ContactLifecycleBadges } from '../components/contact-lifecycle.tsx';
import { LoyaltyTierBadge } from '../components/loyalty-badge.tsx';
import { buildCustomFieldNameMap, CrmCustomFieldFilterControls } from '../components/crm-custom-field-filter-controls.tsx';
import { CrmEnrichmentPanel } from '../components/crm-enrichment-panel.tsx';
import { HotLeadsQueue } from '../components/hot-leads-queue.tsx';
import { ContactHygieneBadges, indexHygieneBatch } from '../components/crm-hygiene-badge.tsx';
import { useFinanceInstalled } from '../components/crm-party-duplicates.tsx';
import { DuplicateHints } from '../components/party-edit.tsx';
import { DataTable, Empty, ErrorText, LoadError, ScreenTitle, TableSkeleton } from '../components/ui.tsx';
import { ViewTabs, type SavedView, type ViewPreset, type ViewState } from '../components/view-tabs.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  defaultContactGetInput,
  normalizeCrmId,
  prefetchCrmEntity,
  scheduleIdleCrmWarm,
  selectIdleWarmContactIds,
} from '../lib/crm-prefetch.ts';
import { captureCurrentOrg } from '../lib/project-optimistic.ts';
import {
  CRM_PARTY_VIEW_SCOPE,
  contactsListOrgQueryKey,
  defaultCrmCustomFieldsListInput,
  defaultCrmLoyaltyTiersInput,
} from '../lib/rail-route-prefetch.ts';
import { isSaveDataEnabled } from '../lib/route-prefetch.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import {
  CONTACT_CSV_FILTERED_MAX,
  buildContactsCsv,
  contactsCsvFilename,
  downloadContactsCsv,
} from '../lib/contact-csv-export.ts';
import {
  isPartyViewVisibleForKind,
  normalizeCrmViewId,
  readCrmViewParam,
  resolveInitialCrmView,
  syncCrmViewUrl,
  writeStoredCrmView,
  type CrmViewScreen,
} from '../lib/crm-view-prefs.ts';
import {
  CONTACT_SORT_OPTIONS,
  EMPTY_CONTACT_FILTER,
  astToContactFilter,
  contactFilterToAst,
  sortOfValue,
  sortValue,
  type ContactFilterState,
  type Tri,
} from '../lib/contact-filter.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { toast } from '../lib/toast.ts';
import { useDebounced } from '../lib/use-debounced.ts';

const SCOPE = CRM_PARTY_VIEW_SCOPE;
// The search waits for a pause in typing, so one request goes out per word and not per key.
const SEARCH_PAUSE_MS = 300;
// The words of each sort option, by its `field:dir` value.
const SORT_LABELS: Record<string, 'sort.name_asc' | 'sort.name_desc' | 'sort.created_asc' | 'sort.created_desc' | 'sort.updated_asc' | 'sort.updated_desc'> = {
  'name:asc': 'sort.name_asc',
  'name:desc': 'sort.name_desc',
  'created:asc': 'sort.created_asc',
  'created:desc': 'sort.created_desc',
  'updated:asc': 'sort.updated_asc',
  'updated:desc': 'sort.updated_desc',
};

const TRI: Tri[] = ['', 'yes', 'no'];

const PARTY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readPartyTarget(search: string, mode: 'people' | 'companies'): string | null {
  const params = new URLSearchParams(search);
  const raw = mode === 'companies' ? (params.get('c') ?? params.get('company')) : (params.get('c') ?? params.get('contact'));
  return raw && PARTY_UUID_RE.test(raw) ? raw.toLowerCase() : null;
}

// mode: the people (the default) or the companies (#2438): the kind of party the list holds, set by the screen and not by the filter bar.
export function ContactsPage({ mode = 'people' }: { mode?: 'people' | 'companies' }) {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const navigate = useNavigate();
  const routeSearch = useSearch({ strict: false }) as { c?: string; contact?: string; company?: string; view?: string } | undefined;
  const fallbackPartyId = (() => {
    try {
      return readPartyTarget(window.location.search, mode);
    } catch {
      return null;
    }
  })();
  const deepPartyId =
    mode === 'companies'
      ? (routeSearch?.c ?? routeSearch?.company ?? fallbackPartyId ?? null)
      : (routeSearch?.c ?? routeSearch?.contact ?? fallbackPartyId ?? null);

  // Legacy ?c=<uuid>, ?contact=<uuid>, and ?company=<uuid> links redirect to dedicated detail pages (#10565, #10566).
  useEffect(() => {
    if (deepPartyId === null) return;
    if (mode === 'companies') {
      void navigate({
        to: '/$slug/companies/$companyId',
        params: { slug, companyId: deepPartyId },
        search: {},
        replace: true,
      }).catch(() => {});
    } else {
      void navigate({
        to: '/$slug/contacts/$contactId',
        params: { slug, contactId: deepPartyId },
        search: {},
        replace: true,
      }).catch(() => {});
    }
  }, [mode, deepPartyId, navigate, slug]);

  const kind = mode === 'companies' ? ('organization' as const) : ('person' as const);
  const screen: CrmViewScreen = mode === 'companies' ? 'companies' : 'contacts';
  const t = useTranslations('contacts');
  const common = useTranslations('common');
  const org = useQuery(orpc.org.get.queryOptions());
  const financeInstalled = useFinanceInstalled();
  const orgMatchesSlug = Boolean(slug && org.data?.slug === slug);
  const canEdit = org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member';
  const canManage = orgMatchesSlug && (org.data?.role === 'owner' || org.data?.role === 'admin');
  const canMergeInCrm = canManage && financeInstalled;
  const canManageConnectors = org.data?.role === 'owner' || org.data?.role === 'admin';
  // The screen's filter and sort: what the bar shows, and what a picked view sets. The server answers for the filter below.
  const [bar, setBar] = useState<ContactFilterState>(EMPTY_CONTACT_FILTER);
  const [sort, setSort] = useState<SavedViewSort | null>(null);
  const [viewClear, setViewClear] = useState(0);
  const scopeKey = `${slug}:${screen}`;
  const routeViewId = normalizeCrmViewId(routeSearch?.view);
  const readInitialView = () => {
    if (routeViewId) return routeViewId;
    try {
      return resolveInitialCrmView(typeof window !== 'undefined' ? window.location.search : '', slug, screen);
    } catch {
      return null;
    }
  };
  const [viewSelection, setViewSelection] = useState<{ key: string; id: string | null }>(() => ({
    key: scopeKey,
    id: readInitialView(),
  }));
  const activeViewId = viewSelection.key === scopeKey ? viewSelection.id : readInitialView();
  const prevScopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return;
    prevScopeKeyRef.current = scopeKey;
    setBar(EMPTY_CONTACT_FILTER);
    setSort(null);
    setViewSelection({ key: scopeKey, id: readInitialView() });
    // Re-initialize view selection when switching org or Contacts <-> Companies.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, slug, screen, routeViewId]);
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
    writeStoredCrmView(slug, screen, activeViewId);
    try {
      if (readCrmViewParam(window.location.search) !== activeViewId) {
        syncCrmViewUrl(activeViewId);
      }
    } catch {
      // No writable address bar in SSR or test environments.
    }
  }, [slug, screen, activeViewId]);
  const handleActiveViewChange = (nextId: string | null) => {
    setViewSelection({ key: scopeKey, id: nextId });
    writeStoredCrmView(slug, screen, nextId);
    syncCrmViewUrl(nextId);
  };
  const implicitKindCondition = useMemo<FilterCondition>(
    () => ({ field: 'kind', op: 'is', value: kind }),
    [kind],
  );
  const filterPartyViews = useMemo(
    () => (view: SavedView) => isPartyViewVisibleForKind({ filters: view.filters as FilterAst }, kind),
    [kind],
  );
  const partyPresets = useMemo<readonly ViewPreset[]>(() => {
    const base: ViewPreset[] = [
      {
        id: 'preset:has-open-deal',
        label: t('presets.hasOpenDeal'),
        filters: { v: 1, all: [{ field: 'has_open_deal', op: 'is', value: true }] },
      },
    ];
    if (mode === 'companies') {
      base.push({
        id: 'preset:no-tax-code',
        label: t('presets.noTaxCode'),
        filters: { v: 1, all: [{ field: 'has_tax_code', op: 'is', value: false }] },
      });
    }
    return base;
  }, [mode, t]);
  const [adding, setAdding] = useState(false);
  const [section, setSection] = useState<'list' | 'hot_leads' | 'enrichment'>('list');
  const [hotLeadsMounted, setHotLeadsMounted] = useState(false);
  const [enrichmentMounted, setEnrichmentMounted] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [exportingCsv, setExportingCsv] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const exportRunIdRef = useRef(0);
  const exportNoticeRef = useRef<HTMLDivElement>(null);
  const shouldFocusExportNoticeRef = useRef(false);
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
  const filters: FilterAst = contactFilterToAst(bar);
  // The search and tag inputs wait for a pause in typing; the rest of the bar applies at once.
  const searchTerm = useDebounced(bar.search.trim(), SEARCH_PAUSE_MS);
  const tagTerm = useDebounced((bar.tag ?? '').trim(), SEARCH_PAUSE_MS);
  const applied: FilterAst = contactFilterToAst({ ...bar, search: searchTerm, tag: tagTerm });
  // Screen-implicit `kind` counts toward FILTER_MAX_CONDITIONS: never silently drop user filters when the limit is hit.
  const maxUserFilters = FILTER_MAX_CONDITIONS - 1;
  const tooManyFilters = filters.all.length > maxUserFilters;
  const appliedTooManyFilters = applied.all.length > maxUserFilters;
  // What is asked of the server: the bar's conditions and the screen's kind, which a picked view cannot change.
  const asked: FilterAst = appliedTooManyFilters
    ? { v: 1, all: [{ field: 'kind', op: 'is', value: kind }] }
    : { ...applied, all: [...applied.all, { field: 'kind', op: 'is', value: kind }] };
  const filterResetKey = JSON.stringify({ scopeKey, asked, sort, appliedTooManyFilters });
  const prevFilterResetKeyRef = useRef(filterResetKey);
  useEffect(() => {
    if (prevFilterResetKeyRef.current === filterResetKey) return;
    prevFilterResetKeyRef.current = filterResetKey;
    exportRunIdRef.current += 1;
    shouldFocusExportNoticeRef.current = false;
    setSelectedIds(new Set());
    setExportingCsv(false);
    setExportNotice(null);
    setExportError(null);
  }, [filterResetKey]);
  const listOptions = orpc.crm.contacts.list.infiniteOptions({
    input: (cursor: string | undefined) => ({ filters: asked, ...(sort ? { sort } : {}), ...(cursor ? { cursor } : {}) }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next ?? undefined,
  });
  const contacts = useInfiniteQuery({
    ...listOptions,
    queryKey: contactsListOrgQueryKey(listOptions.queryKey, slug),
    enabled: !appliedTooManyFilters,
    // Keep the current org's list mounted while a debounced search or filter refetches without leaking rows across org switches (#9125).
    placeholderData: (previousData, previousQuery) =>
      typeof slug === 'string' && slug.length > 0 && previousQuery?.queryKey.at(-1) === slug ? previousData : undefined,
  });
  const rows = contacts.data?.pages.flatMap((p) => p.items) ?? [];
  const activeQueryClient = useQueryClient();
  const pageVisible = useDocumentVisible();
  const cacheEpoch = getCacheEpoch(activeQueryClient);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const showingArchived = bar.archived === true;
  const listReadyForWarm =
    section === 'list' &&
    orgMatchesSlug &&
    !appliedTooManyFilters &&
    !showingArchived &&
    !contacts.isPending &&
    !contacts.isFetching &&
    !contacts.isPlaceholderData &&
    !contacts.error &&
    Array.isArray(contacts.data?.pages);
  const idleWarmIds = useMemo(
    () => selectIdleWarmContactIds(contacts.data?.pages.flatMap((p) => p.items) ?? []),
    [contacts.data],
  );
  const idleWarmKey = idleWarmIds.join(',');
  const idleWarmIdsRef = useRef(idleWarmIds);
  idleWarmIdsRef.current = idleWarmIds;

  // Hover/focus intent prefetching is already handled by router.tsx (`defaultPreload: 'intent'`, 120 ms),
  // whose `contactDetailRoute` / `companyDetailRoute` loaders prefetch `crm.contacts.get`.
  // Here we idle-warm `crm.contacts.get` for up to 2 top non-erased rows on the active list.
  useEffect(() => {
    if (!listReadyForWarm || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmIdsRef.current;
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
              orpc.crm.contacts.get.queryOptions({ input: defaultContactGetInput(id) }),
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
    listReadyForWarm,
    pageVisible,
    slug,
    cacheEpoch,
    filterResetKey,
    idleWarmKey,
  ]);
  const members = org.data?.members ?? [];
  const baseCurrency = org.data?.baseCurrency ?? 'VND';
  const filterPending = contacts.isPlaceholderData || bar.search.trim() !== searchTerm || (bar.tag ?? '').trim() !== tagTerm;
  const actionsDisabled = filterPending || tooManyFilters;
  const isBulkSelectable = (c: Contact) => !c.erasedAt;
  const selectedContacts = useMemo(
    () => rows.filter((c) => isBulkSelectable(c) && selectedIds.has(c.id)).slice(0, PARTY_BULK_MAX),
    [rows, selectedIds],
  );
  const selectedIdSet = useMemo(() => new Set(selectedContacts.map((c) => c.id)), [selectedContacts]);
  const selectableIds = useMemo(
    () => rows.filter(isBulkSelectable).slice(0, PARTY_BULK_MAX).map((c) => c.id),
    [rows],
  );
  const allSelectableChecked = selectableIds.length > 0 && selectableIds.every((id) => selectedIdSet.has(id));
  const someSelected = selectedIdSet.size > 0 && !allSelectableChecked;
  const cappedAtMax = selectedIdSet.size >= PARTY_BULK_MAX && (rows.length > PARTY_BULK_MAX || Boolean(contacts.hasNextPage));
  const toggleSelectAll = (checked: boolean) => {
    if (actionsDisabled) return;
    setSelectedIds(checked ? new Set(selectableIds) : new Set());
  };
  const toggleSelectContact = (contactId: string, checked: boolean) => {
    if (actionsDisabled) return;
    const target = rows.find((r) => r.id === contactId);
    if (checked && (!target || !isBulkSelectable(target))) return;
    setSelectedIds((prev) => {
      const next = new Set(rows.filter((r) => isBulkSelectable(r) && prev.has(r.id)).map((r) => r.id));
      if (!checked) next.delete(contactId);
      else if (next.size < PARTY_BULK_MAX) next.add(contactId);
      return next;
    });
  };
  const customFieldsQuery = useQuery({
    ...orpc.crm.crmCustomFields.list.queryOptions({
      input: defaultCrmCustomFieldsListInput(mode),
    }),
    retry: false,
    staleTime: 60_000,
  });
  const customFields = useMemo(
    () => (Array.isArray(customFieldsQuery.data) ? customFieldsQuery.data : []),
    [customFieldsQuery.data],
  );
  const loyaltyTiersQuery = useQuery({
    ...orpc.crm.loyalty.tiers.queryOptions({ input: defaultCrmLoyaltyTiersInput() }),
    retry: false,
    staleTime: 60_000,
  });
  const loyaltyTiers = useMemo(() => loyaltyTiersQuery.data?.tiers ?? [], [loyaltyTiersQuery.data]);
  const customFieldChipNames = useMemo(() => {
    const map = buildCustomFieldNameMap(customFields);
    for (const tier of loyaltyTiers) {
      map.set(`loyalty_tier:${tier.code}`, tier.name);
    }
    return map;
  }, [customFields, loyaltyTiers]);
  const customFieldFilterCount = bar.rest.filter((c) => c.field.startsWith('cf:')).length;
  const handleExportFilteredCsv = async () => {
    if (exportingCsv || actionsDisabled) return;
    const runId = exportRunIdRef.current + 1;
    exportRunIdRef.current = runId;
    const orgClient = clientForOrg(slug);
    const exportFilters = asked;
    setExportingCsv(true);
    setExportNotice(null);
    setExportError(null);
    try {
      const collected: Contact[] = [];
      let cursor: string | undefined;
      let truncated = false;
      for (;;) {
        const page = await orgClient.crm.contacts.list({
          filters: exportFilters,
          limit: CONTACT_PAGE_MAX,
          ...(sort ? { sort } : {}),
          ...(cursor ? { cursor } : {}),
        });
        if (exportRunIdRef.current !== runId) return;
        for (const item of page.items) {
          if (collected.length >= CONTACT_CSV_FILTERED_MAX) {
            truncated = true;
            break;
          }
          collected.push(item);
        }
        if (truncated || !page.next) break;
        cursor = page.next;
      }
      if (exportRunIdRef.current !== runId) return;
      const exportEntityType = mode === 'companies' ? 'company' : 'contact';
      let customFieldsExport:
        | {
            definitions: Awaited<ReturnType<typeof orgClient.crm.crmCustomFields.valuesBatch>>['definitions'];
            byEntityId: Record<
              string,
              Awaited<ReturnType<typeof orgClient.crm.crmCustomFields.valuesBatch>>['byEntityId'][string]
            >;
          }
        | undefined;
      const shouldFetchCustomFields = !customFieldsQuery.isSuccess || customFields.length > 0;
      if (shouldFetchCustomFields && collected.length > 0) {
        const mergedValues: Record<
          string,
          Awaited<ReturnType<typeof orgClient.crm.crmCustomFields.valuesBatch>>['byEntityId'][string]
        > = {};
        let defsSnapshot = customFields;
        for (let i = 0; i < collected.length; i += 200) {
          const batchIds = collected.slice(i, i + 200).map((c) => c.id);
          const batch = await orgClient.crm.crmCustomFields.valuesBatch({
            entityType: exportEntityType,
            entityIds: batchIds,
          });
          if (exportRunIdRef.current !== runId) return;
          if (Array.isArray(batch?.definitions)) defsSnapshot = batch.definitions;
          if (defsSnapshot.length === 0) break;
          if (batch?.byEntityId && typeof batch.byEntityId === 'object') {
            Object.assign(mergedValues, batch.byEntityId);
          }
        }
        if (defsSnapshot.length > 0) {
          customFieldsExport = { definitions: defsSnapshot, byEntityId: mergedValues };
        }
      }
      const csv = buildContactsCsv(
        collected,
        mode,
        members,
        buildContactCsvLabels((key, values) => t(key as never, values as never)),
        baseCurrency,
        customFieldsExport,
      );
      downloadContactsCsv(contactsCsvFilename(mode, slug), csv);
      shouldFocusExportNoticeRef.current = true;
      setExportNotice(
        truncated
          ? t('exportedFilteredCsvTruncated', { count: collected.length, limit: CONTACT_CSV_FILTERED_MAX })
          : t('exportedFilteredCsv', { count: collected.length }),
      );
    } catch (error) {
      if (exportRunIdRef.current === runId) {
        setExportError(errorMessage(error));
      }
    } finally {
      if (exportRunIdRef.current === runId) {
        setExportingCsv(false);
      }
    }
  };
  const rowPartyIds = useMemo(() => [...new Set(rows.map((c) => c.id))].slice(0, 100), [rows]);
  const hygieneBatch = useQuery({
    ...orpc.crm.contacts.hygieneBatch.queryOptions({ input: { partyIds: rowPartyIds } }),
    enabled: section === 'list' && rowPartyIds.length > 0,
    retry: false,
    staleTime: 60_000,
  });
  const hygieneByParty = useMemo(() => indexHygieneBatch(hygieneBatch.data), [hygieneBatch.data]);
  const popoverFilterCount =
    (mode === 'people' && bar.email !== '' ? 1 : 0) +
    (mode === 'people' && bar.phone !== '' ? 1 : 0) +
    (mode === 'companies' && bar.taxCode !== '' ? 1 : 0) +
    (bar.lifecycleStage !== '' ? 1 : 0) +
    (bar.targetTier !== '' ? 1 : 0) +
    ((bar.loyaltyTier ?? '') !== '' ? 1 : 0) +
    ((bar.tag ?? '').trim() !== '' ? 1 : 0) +
    (bar.archived === true ? 1 : 0) +
    customFieldFilterCount +
    (sort !== null ? 1 : 0);

  const openPartyDetail = (id: string) => {
    if (mode === 'companies') {
      void navigate({
        to: '/$slug/companies/$companyId',
        params: { slug, companyId: id },
        search: {},
      }).catch(() => {});
    } else {
      void navigate({
        to: '/$slug/contacts/$contactId',
        params: { slug, contactId: id },
        search: {},
      }).catch(() => {});
    }
  };

  const filtered = filters.all.length > 0;
  const selectAllHeader = (
    <Checkbox
      checked={allSelectableChecked}
      indeterminate={someSelected}
      disabled={actionsDisabled || selectableIds.length === 0}
      aria-label={rows.length > PARTY_BULK_MAX || contacts.hasNextPage ? t('bulk.selectAllCapped', { max: PARTY_BULK_MAX }) : t('bulk.selectAll')}
      data-testid="contacts-select-all-checkbox"
      onCheckedChange={(on) => toggleSelectAll(on === true)}
    />
  );
  // The name is the open control (#3649), so there is no column of "Mở" buttons; a person's row also says how many deals are open.
  const head =
    mode === 'companies'
      ? [selectAllHeader, t('columns.name'), t('columns.taxCode'), t('columns.people'), t('columns.openDeals')]
      : [selectAllHeader, t('columns.name'), t('columns.company'), t('columns.phone'), t('columns.email'), t('columns.openDeals')];
  const saved = (added: { partyId: string; name: string }, another: boolean) => {
    if (another) return;
    setAdding(false);
    openPartyDetail(added.partyId);
  };
  const showContact = (hit: { id: string; name: string }) => {
    setAdding(false);
    openPartyDetail(hit.id);
  };
  const apply = ({ filters: next, sort: nextSort }: ViewState) => {
    // A view saved on the other screen may carry a kind: the screen's own kind stays.
    // Nor does it keep a condition whose control this screen does not show (a company has no email filter, a person no tax code one), which would filter with nothing to say so (#3649).
    const nextFilter = astToContactFilter(next);
    setBar({ ...nextFilter, kind: '', ...(mode === 'companies' ? { email: '', phone: '' } : { taxCode: '' }) });
    setSort(nextSort);
  };
  const triSelect = (key: 'email' | 'phone' | 'taxCode', label: string) => (
    <div className="flex flex-col gap-1">
      <Label htmlFor={`contact-has-${key}`} className="text-xs text-subtle-foreground">
        {label}
      </Label>
      <NativeSelect id={`contact-has-${key}`} size="sm" value={bar[key]} onChange={(e) => setBar({ ...bar, [key]: TRI.find((v) => v === e.target.value) ?? '' })}>
        <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
        <NativeSelectOption value="yes">{t('filters.yes')}</NativeSelectOption>
        <NativeSelectOption value="no">{t('filters.no')}</NativeSelectOption>
      </NativeSelect>
    </div>
  );

  const pageTitle = mode === 'companies' ? t('companiesTitle') : t('title');

  return (
    <div className="px-4 py-3 md:px-6" data-testid={mode === 'companies' ? 'companies-workspace' : 'contacts-workspace'}>
      <ScreenTitle name={pageTitle} />
      {canEdit && <AddContactPanel kind={kind} open={adding} onOpenChange={setAdding} onSaved={saved} onOpenExisting={showContact} />}
      <Tabs
        value={section}
        onValueChange={(v) => {
          const next = v as 'list' | 'hot_leads' | 'enrichment';
          setSection(next);
          if (next === 'hot_leads') setHotLeadsMounted(true);
          if (next === 'enrichment') setEnrichmentMounted(true);
        }}
      >
        <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">{pageTitle}</h1>
            <TabsList aria-label={t('views.tabsLabel')} className="scroll-fade-x max-w-full justify-start overflow-x-auto">
              <TabsTrigger value="list" className={PHONE_TARGET} data-testid="contacts-view-list">
                {t('views.list')}
              </TabsTrigger>
              <TabsTrigger value="hot_leads" className={PHONE_TARGET} data-testid="contacts-view-hot-leads">
                {t('views.hotLeads')}
              </TabsTrigger>
              <TabsTrigger value="enrichment" className={PHONE_TARGET} data-testid="contacts-view-enrichment">
                {t('views.enrichment')}
              </TabsTrigger>
            </TabsList>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {section === 'list' && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={`shrink-0 ${PHONE_TARGET}`}
                data-testid="contacts-export-filtered-csv-btn"
                loading={exportingCsv}
                disabled={exportingCsv || actionsDisabled || (contacts.isPending && rows.length === 0)}
                onClick={() => void handleExportFilteredCsv()}
              >
                {exportingCsv ? t('exportingCsv') : t('exportFilteredCsv')}
              </Button>
            )}
            {canEdit && (
              <Link
                to={mode === 'companies' ? '/$slug/companies/import' : '/$slug/contacts/import'}
                params={{ slug }}
                data-testid={mode === 'companies' ? 'companies-import-btn' : 'contacts-import-btn'}
                className={buttonVariants({ variant: 'outline', size: 'sm', className: `shrink-0 ${PHONE_TARGET}` })}
              >
                {t('importFile')}
              </Link>
            )}
          </div>
        </header>
        <TabsContent value="hot_leads" keepMounted>
          {(hotLeadsMounted || section === 'hot_leads') && (
            <HotLeadsQueue
              key={`${slug}:hot-leads`}
              slug={slug}
              canEdit={canEdit}
              canManage={canManageConnectors}
            />
          )}
        </TabsContent>
        <TabsContent value="enrichment" keepMounted>
          {(enrichmentMounted || section === 'enrichment') && (
            <CrmEnrichmentPanel
              key={`${slug}:${mode}`}
              canEdit={canEdit}
              canManageConnectors={canManageConnectors}
              defaultScope={mode === 'companies' ? 'companies' : 'contacts'}
            />
          )}
        </TabsContent>
        <TabsContent value="list" keepMounted>
          {canEdit && (
            <DuplicateHints
              canManage={canMergeInCrm}
              enabled={orgMatchesSlug}
              ns="contacts"
              kind={kind}
              sameKindOnly
              testId="contact-duplicate-merge"
              onMerged={({ partyId }) => {
                toast(t('mergeSuccess'), 'success');
                setSelectedIds((prev) => {
                  if (!prev.has(partyId)) return prev;
                  const next = new Set(prev);
                  next.delete(partyId);
                  return next;
                });
              }}
            />
          )}
          <FilterBar
            variant="embedded"
            className="mb-4 rounded-xl border border-border"
            role="search"
            aria-label={t('filters.label')}
            hasActiveFilters={filtered}
            onClearAll={() => {
              setBar(EMPTY_CONTACT_FILTER);
              setSort(null);
              handleActiveViewChange(null);
              setViewClear((n) => n + 1);
            }}
            clearLabel={t('filters.clear')}
            search={
              <>
                <div className="min-w-0 max-w-full [&>div]:mb-0">
                  <ViewTabs
                    key={scopeKey}
                    scope={SCOPE}
                    filters={filters}
                    sort={sort}
                    onApply={apply}
                    clearKey={viewClear}
                    presets={partyPresets}
                    implicitCondition={implicitKindCondition}
                    filterViews={filterPartyViews}
                    activeViewId={activeViewId}
                    onActiveViewChange={handleActiveViewChange}
                  />
                </div>
                <div className="min-w-44 flex-1 sm:max-w-xs">
                  <Input id="contact-search" type="search" aria-label={t('filters.search')} placeholder={t('search')} maxLength={100} value={bar.search} onChange={(e) => setBar({ ...bar, search: e.target.value })} />
                </div>
              </>
            }
            filters={
              <Popover>
                <PopoverTrigger
                  data-testid="contact-filter-button"
                  aria-label={popoverFilterCount > 0 ? t('filters.buttonCount', { count: String(popoverFilterCount) }) : t('filters.button')}
                  render={<Button type="button" variant="outline" size="sm" className={`shrink-0 ${PHONE_TARGET}`} />}
                >
                  <ProjectIcon name="filters" className="size-3.5 shrink-0" />
                  {t('filters.button')}
                  {popoverFilterCount > 0 && (
                    <Badge variant="secondary" className="ml-1 tabular-nums" data-testid="contact-filter-count">
                      {popoverFilterCount}
                    </Badge>
                  )}
                </PopoverTrigger>
                <PopoverContent data-testid="contact-filter-popover">
                  <PopoverTitle>{t('filters.button')}</PopoverTitle>
                  <div className="mt-3 flex flex-col gap-3">
                    {/* Only the filters that fit the kind: a company has a tax code, a person has an email and a phone (#3649). */}
                    {mode === 'people' && triSelect('email', t('filters.hasEmail'))}
                    {mode === 'people' && triSelect('phone', t('filters.hasPhone'))}
                    {mode === 'companies' && triSelect('taxCode', t('filters.hasTaxCode'))}
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="contact-lifecycle-filter" className="text-xs text-subtle-foreground">
                        {t('lifecycle.stageLabel')}
                      </Label>
                      <NativeSelect
                        id="contact-lifecycle-filter"
                        size="sm"
                        value={bar.lifecycleStage}
                        onChange={(e) => setBar({ ...bar, lifecycleStage: e.target.value as '' | PartyLifecycleStage })}
                      >
                        <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                        {PARTY_LIFECYCLE_STAGES.map((stage) => (
                          <NativeSelectOption key={stage} value={stage}>
                            {t(`lifecycle.stage.${stage}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="contact-target-tier-filter" className="text-xs text-subtle-foreground">
                        {t('lifecycle.tierLabel')}
                      </Label>
                      <NativeSelect
                        id="contact-target-tier-filter"
                        size="sm"
                        value={bar.targetTier}
                        onChange={(e) => setBar({ ...bar, targetTier: e.target.value as '' | TargetAccountTier })}
                      >
                        <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                        {TARGET_ACCOUNT_TIERS.map((tier) => (
                          <NativeSelectOption key={tier} value={tier}>
                            {t(`lifecycle.tier.${tier}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                    {loyaltyTiers.length > 0 && (
                      <div className="flex flex-col gap-1">
                        <Label htmlFor="contact-loyalty-tier-filter" className="text-xs text-subtle-foreground">
                          {t('loyalty.filterLabel')}
                        </Label>
                        <NativeSelect
                          id="contact-loyalty-tier-filter"
                          size="sm"
                          value={bar.loyaltyTier ?? ''}
                          onChange={(e) => setBar({ ...bar, loyaltyTier: e.target.value })}
                          data-testid="contact-loyalty-tier-filter"
                        >
                          <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                          {loyaltyTiers.map((tier) => (
                            <NativeSelectOption key={tier.code} value={tier.code}>
                              {tier.name}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    )}
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="contact-tag-filter" className="text-xs text-subtle-foreground">
                        {t('filters.tag')}
                      </Label>
                      <Input
                        id="contact-tag-filter"
                        size={1}
                        maxLength={PARTY_TAG_MAX_LENGTH}
                        placeholder={t('filters.tagPlaceholder')}
                        value={bar.tag ?? ''}
                        data-testid="contact-tag-filter-input"
                        onChange={(e) => setBar({ ...bar, tag: e.target.value })}
                      />
                    </div>
                    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                      <Checkbox
                        id="contact-archived-filter"
                        checked={bar.archived === true}
                        data-testid="contact-archived-filter-checkbox"
                        onCheckedChange={(checked) => setBar({ ...bar, archived: checked === true })}
                      />
                      <span>{t('filters.archived')}</span>
                    </label>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="contact-sort" className="text-xs text-subtle-foreground">
                        {t('filters.sort')}
                      </Label>
                      <NativeSelect id="contact-sort" size="sm" value={sortValue(sort)} onChange={(e) => setSort(sortOfValue(e.target.value))}>
                        <NativeSelectOption value="">{t('sort.default')}</NativeSelectOption>
                        {CONTACT_SORT_OPTIONS.map((value) => (
                          <NativeSelectOption key={value} value={value}>
                            {t(SORT_LABELS[value] ?? 'sort.default')}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                    <CrmCustomFieldFilterControls
                      definitions={customFields}
                      rest={bar.rest}
                      onChange={(rest) => setBar({ ...bar, rest })}
                      idPrefix="contact"
                    />
                    {popoverFilterCount > 0 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={PHONE_TARGET}
                        onClick={() => {
                          setBar({ ...EMPTY_CONTACT_FILTER, search: bar.search });
                          setSort(null);
                        }}
                      >
                        {t('filters.clear')}
                      </Button>
                    )}
                  </div>
                </PopoverContent>
              </Popover>
            }
            actions={
              canEdit ? (
                <Button size="sm" className={`shrink-0 ${PHONE_TARGET}`} onClick={() => setAdding(true)}>
                  {mode === 'companies' ? t('addCompany') : t('add')}
                </Button>
              ) : undefined
            }
            activeChips={
              bar.rest.length > 0 ? (
                <ConditionChips scope="party" rest={bar.rest} onChange={(rest) => setBar({ ...bar, rest })} names={customFieldChipNames} listLabel={t('filters.other')} removeLabel={(condition) => t('filters.remove', { condition })} />
              ) : undefined
            }
          />
          <div className="mb-3 flex flex-wrap items-center gap-1.5" role="group" aria-label={t('lifecycle.quickFiltersLabel')} data-testid="contact-lifecycle-chips">
            {PARTY_LIFECYCLE_STAGES.map((stage) => {
              const active = bar.lifecycleStage === stage;
              return (
                <Button
                  key={stage}
                  type="button"
                  size="sm"
                  variant={active ? 'default' : 'outline'}
                  aria-pressed={active}
                  className={PHONE_TARGET}
                  onClick={() => setBar({ ...bar, lifecycleStage: active ? '' : stage })}
                  data-testid={`contact-chip-stage-${stage}`}
                >
                  {t(`lifecycle.stage.${stage}`)}
                </Button>
              );
            })}
            {TARGET_ACCOUNT_TIERS.map((tier) => {
              const active = bar.targetTier === tier;
              return (
                <Button
                  key={tier}
                  type="button"
                  size="sm"
                  variant={active ? 'default' : 'outline'}
                  aria-pressed={active}
                  className={PHONE_TARGET}
                  onClick={() => setBar({ ...bar, targetTier: active ? '' : tier })}
                  data-testid={`contact-chip-tier-${tier}`}
                >
                  {t(`lifecycle.tier.${tier}`)}
                </Button>
              );
            })}
          </div>
          {tooManyFilters && (
            <div className="mb-2.5" data-testid="contacts-filter-limit-error">
              <ErrorText>{t('filters.tooMany', { max: String(maxUserFilters) })}</ErrorText>
            </div>
          )}
          {exportNotice !== null && (
            <div
              ref={exportNoticeRef}
              tabIndex={-1}
              role="status"
              aria-live="polite"
              data-testid="contacts-export-filtered-notice"
              className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground outline-none"
            >
              <span>{exportNotice}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                aria-label={t('bulk.dismissNotice')}
                onClick={() => setExportNotice(null)}
              >
                {common('close')}
              </Button>
            </div>
          )}
          {exportError !== null && (
            <div className="mb-2.5">
              <ErrorText>{exportError}</ErrorText>
            </div>
          )}
          <ContactBulkBar
            mode={mode}
            selectedContacts={selectedContacts}
            cappedAtMax={cappedAtMax}
            canEdit={canEdit}
            showingArchived={showingArchived}
            disabled={actionsDisabled}
            members={members}
            orgSlug={slug}
            baseCurrency={baseCurrency}
            hasCustomFields={!customFieldsQuery.isSuccess || customFields.length > 0}
            onClearSelection={() => setSelectedIds(new Set())}
          />
          {contacts.isPending && rows.length === 0 ? (
            <TableSkeleton columns={head.length} />
          ) : contacts.error && rows.length === 0 ? (
            <LoadError error={contacts.error} refetch={contacts.refetch} isFetching={contacts.isFetching} />
          ) : rows.length === 0 ? (
            <Empty
              title={filtered ? (mode === 'companies' ? t('companiesNoMatch') : t('noMatch')) : mode === 'companies' ? t('companiesEmpty') : t('empty')}
              hint={filtered ? undefined : mode === 'companies' ? t('companiesEmptyHint') : t('emptyHint')}
              action={
                !filtered && canEdit ? (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      className={PHONE_TARGET}
                      data-testid={mode === 'companies' ? 'companies-empty-add' : 'contacts-empty-add'}
                      onClick={() => setAdding(true)}
                    >
                      {mode === 'companies' ? t('addFirstCompany') : t('addFirstContact')}
                    </Button>
                    <Link
                      to={mode === 'companies' ? '/$slug/companies/import' : '/$slug/contacts/import'}
                      params={{ slug }}
                      data-testid={mode === 'companies' ? 'companies-empty-import' : 'contacts-empty-import'}
                      className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                    >
                      {mode === 'companies' ? t('importCompaniesFile') : t('importContactsFile')}
                    </Link>
                  </div>
                ) : undefined
              }
            />
          ) : (
            <>
              <div className="mb-2 flex items-center justify-between gap-2 sm:hidden">
                <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                  <Checkbox
                    checked={allSelectableChecked}
                    indeterminate={someSelected}
                    disabled={actionsDisabled || selectableIds.length === 0}
                    aria-label={rows.length > PARTY_BULK_MAX || contacts.hasNextPage ? t('bulk.selectAllCapped', { max: PARTY_BULK_MAX }) : t('bulk.selectAll')}
                    onCheckedChange={(on) => toggleSelectAll(on === true)}
                  />
                  <span>{t('bulk.selectAllShort')}</span>
                </label>
              </div>
              <DataTable head={head} stacked>
                {rows.map((c) => {
                  const isSelected = selectedIdSet.has(c.id);
                  const selectable = isBulkSelectable(c);
                  return (
                    <ContactRows
                      key={c.id}
                      mode={mode}
                      contact={c}
                      hygiene={hygieneByParty.get(c.id) ?? null}
                      selected={isSelected}
                      selectDisabled={actionsDisabled || !selectable || (!isSelected && selectedIdSet.size >= PARTY_BULK_MAX)}
                      onSelect={(checked) => toggleSelectContact(c.id, checked)}
                      onToggle={() => openPartyDetail(c.id)}
                    />
                  );
                })}
              </DataTable>
              {contacts.error && (
                <div className="mt-3">
                  <LoadError error={contacts.error} refetch={contacts.refetch} isFetching={contacts.isFetching} />
                </div>
              )}
              {contacts.hasNextPage && (
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <p className="text-xs text-muted-foreground">{t(mode === 'companies' ? 'companiesMore' : 'more', { count: rows.length })}</p>
                  <Button variant="outline" size="sm" disabled={contacts.isFetchingNextPage || contacts.isPlaceholderData} onClick={() => void contacts.fetchNextPage()}>
                    {t('loadMore')}
                  </Button>
                </div>
              )}
            </>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

// The Companies screen (#2438, #10566): the same full-bleed list with the kind fixed to the companies.
export function CompaniesPage() {
  return <ContactsPage mode="companies" />;
}

export function ContactRows({
  mode,
  contact,
  hygiene,
  selected,
  selectDisabled,
  onSelect,
  onToggle,
}: {
  mode: 'people' | 'companies';
  contact: Contact;
  hygiene?: CrmHygieneBatchItem | null;
  selected?: boolean | undefined;
  selectDisabled?: boolean | undefined;
  onSelect?: ((checked: boolean) => void) | undefined;
  onToggle: () => void;
}) {
  const t = useTranslations('contacts');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  return (
    <TableRow
      className="cursor-pointer [content-visibility:auto] [contain-intrinsic-size:auto_none_auto_48px] max-sm:[contain-intrinsic-size:auto_none_auto_160px] not-supports-[content-visibility:auto]:[contain:layout_style_paint]"
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('a,button,input,select,textarea,label,[role="checkbox"]')) return;
        onToggle();
      }}
    >
      {onSelect !== undefined && (
        <TableCell className="w-10">
          <div className={`inline-flex items-center justify-center ${PHONE_TARGET}`}>
            <Checkbox
              checked={selected === true}
              disabled={selectDisabled === true}
              aria-label={t('bulk.selectRow', { name: contact.name })}
              data-testid={`contact-select-${contact.id}`}
              onCheckedChange={(checked) => onSelect(checked === true)}
            />
          </div>
        </TableCell>
      )}
      <TableCell className="min-w-48">
        {mode === 'companies' ? (
          <div className="flex flex-wrap items-center gap-2">
            <CompanyAvatar name={contact.name} size="sm" />
            <Link
              to="/$slug/companies/$companyId"
              params={{ slug, companyId: contact.id }}
              search={{}}
              aria-label={t('openOf', { name: contact.name })}
              data-testid="company-row-open"
              className={`inline-flex items-center rounded-sm text-left font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
            >
              {contact.name}
            </Link>
            <AiWrittenBadge actorOrigin={contact.actorOrigin} tainted={contact.tainted} />
            <ContactLifecycleBadges profile={contact.profile} />
            {contact.loyalty && (contact.loyalty.orderCount > 0 || contact.loyalty.isManualOverride) && (
              <LoyaltyTierBadge loyalty={contact.loyalty} testId={`company-loyalty-${contact.id}`} />
            )}
            {hygiene && <ContactHygieneBadges emailRisk={hygiene.emailRisk} mstRisk={hygiene.mstRisk} />}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5">
            <Link
              to="/$slug/contacts/$contactId"
              params={{ slug, contactId: contact.id }}
              search={{}}
              aria-label={t('openOf', { name: contact.name })}
              data-testid="contact-row-open"
              className={`inline-flex items-center rounded-sm text-left font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
            >
              {contact.name}
            </Link>
            <AiWrittenBadge actorOrigin={contact.actorOrigin} tainted={contact.tainted} />
            <ContactLifecycleBadges profile={contact.profile} />
            {contact.loyalty && (contact.loyalty.orderCount > 0 || contact.loyalty.isManualOverride) && (
              <LoyaltyTierBadge loyalty={contact.loyalty} testId={`contact-loyalty-${contact.id}`} />
            )}
            {hygiene && <ContactHygieneBadges emailRisk={hygiene.emailRisk} mstRisk={hygiene.mstRisk} />}
          </div>
        )}
      </TableCell>
      {mode === 'companies' ? (
        <>
          <TableCell data-label={t('columns.taxCode')} className="font-mono text-xs text-muted-foreground">
            {contact.taxCode ?? ''}
          </TableCell>
          <TableCell data-label={t('columns.people')} className="text-muted-foreground tabular-nums">
            {f.number(contact.peopleCount)}
          </TableCell>
          <TableCell data-label={t('columns.openDeals')} className="text-muted-foreground tabular-nums">
            {f.number(contact.openDeals)}
          </TableCell>
        </>
      ) : (
        <>
          <TableCell data-label={t('columns.company')} className="text-muted-foreground">
            {contact.company ? (
              <Link
                to="/$slug/companies/$companyId"
                params={{ slug, companyId: contact.company.id }}
                search={{}}
                data-testid="contact-row-company-link"
                className={`inline-flex items-center gap-1.5 rounded-sm text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}
              >
                <CompanyAvatar name={contact.company.name} size="xs" />
                <span>{contact.company.name}</span>
              </Link>
            ) : (
              ''
            )}
          </TableCell>
          <TableCell className="text-muted-foreground">
            {contact.phone && (
              <a href={`tel:${contact.phone.replace(/[^\d+]/g, '')}`} className="text-link underline-offset-4 hover:underline">
                {contact.phone}
              </a>
            )}
          </TableCell>
          <TableCell className="text-muted-foreground">
            {contact.email && (
              <a href={`mailto:${contact.email}`} className="break-all text-link underline-offset-4 hover:underline">
                {contact.email}
              </a>
            )}
          </TableCell>
          <TableCell data-label={t('columns.openDeals')} className="text-muted-foreground tabular-nums">
            {f.number(contact.openDeals)}
          </TableCell>
        </>
      )}
    </TableRow>
  );
}
