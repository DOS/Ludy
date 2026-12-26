// SPDX-License-Identifier: AGPL-3.0-only
// Mobile CRM Deals Pipeline screen: stage-grouped deals with exact decimal totals, status/stage/search filters, create-deal sheet, and offline read cache (issue #13112, Wave J5).

import { type InfiniteData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  RefreshControl,
  SafeAreaView,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { normalizeServerUrl } from '../../config.ts';
import { externalBrowser } from '../../platform/browser.ts';
import { clientFor, dealsCache, SERVER_POLICY, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { buildWebUrl, formatDateShort, formatDateTimeShort, formatMoney, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  createDealAction,
  loadDealsPipeline,
  searchDealParties,
  type DealsPipelineData,
} from './actions.ts';
import type { CachedDealsSnapshot } from './cache.ts';
import { DealDetailScreen } from './DealDetailScreen.tsx';
import {
  buildDealsListWebPath,
  DEAL_PAGE_LIMIT,
  DEAL_TITLE_MAX,
  filterActiveOpenStages,
  filterDeals,
  formatCurrencyTotals,
  groupDealsByStage,
  mergeDealPages,
  type DealPage,
  type DealPartyChoice,
  type DealRecord,
  type DealStatusFilter,
  type PipelineStageRecord,
} from './model.ts';

interface DealsPipelineScreenProps {
  serverUrl: string;
  orgSlug: string;
  orgName: string;
  role: OrgRole;
  userId: string | null;
  locale: Locale;
  canSwitchOrg: boolean;
  onSwitchOrg: () => void;
  isActiveTab?: boolean;
  isReadOnly?: boolean;
}

export function DealsPipelineScreen(props: DealsPipelineScreenProps) {
  const {
    serverUrl,
    orgSlug,
    orgName,
    role,
    userId,
    locale,
    canSwitchOrg,
    onSwitchOrg,
    isActiveTab = true,
    isReadOnly = false,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [statusFilter, setStatusFilter] = useState<DealStatusFilter>('open');
  const [stageFilterId, setStageFilterId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedDeal, setSelectedDeal] = useState<DealRecord | null>(null);
  const [cachedSnapshot, setCachedSnapshot] = useState<CachedDealsSnapshot | null>(null);
  const [cacheLoaded, setCacheLoaded] = useState(false);
  const [bannerFeedback, setBannerFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);

  // Create-deal modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [partySearch, setPartySearch] = useState('');
  const [partyResults, setPartyResults] = useState<DealPartyChoice[]>([]);
  const [partySearching, setPartySearching] = useState(false);
  const [partySearchError, setPartySearchError] = useState(false);
  const [selectedParty, setSelectedParty] = useState<DealPartyChoice | null>(null);
  const [createTitle, setCreateTitle] = useState('');
  const [createAmount, setCreateAmount] = useState('');
  const [createExpectedClose, setCreateExpectedClose] = useState('');
  const [createStageId, setCreateStageId] = useState<string | null>(null);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const scopeRef = useRef(`${serverUrl}:${orgSlug}:${userId ?? ''}`);
  scopeRef.current = `${serverUrl}:${orgSlug}:${userId ?? ''}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setStatusFilter('open');
    setStageFilterId(null);
    setSearchQuery('');
    setSelectedDeal(null);
    setCachedSnapshot(null);
    setCacheLoaded(false);
    setBannerFeedback(null);
    setCreateOpen(false);

    if (!userId) {
      setCacheLoaded(true);
      return () => {
        cancelled = true;
      };
    }

    void dealsCache
      .load(serverUrl, orgSlug, userId)
      .then((snap) => {
        if (!cancelled) {
          setCachedSnapshot(snap);
          setCacheLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCachedSnapshot(null);
          setCacheLoaded(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [serverUrl, orgSlug, userId]);

  const queryKey = useMemo(
    () => ['deals', 'pipeline', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  const dealsQuery = useInfiniteQuery<
    DealsPipelineData,
    Error & { reason?: string },
    InfiniteData<DealsPipelineData>,
    typeof queryKey,
    DealPage['next']
  >({
    queryKey,
    initialPageParam: null,
    queryFn: async ({ pageParam, signal }) => {
      const startEpoch = dealsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
      const existingPage0 = pageParam
        ? qc.getQueryData<InfiniteData<DealsPipelineData>>(queryKey)?.pages[0]
        : undefined;
      const outcome = await loadDealsPipeline(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          ...(pageParam
            ? {
                cursor: pageParam,
                existingStages: existingPage0?.stages,
                existingActivePipelineIds: existingPage0?.activePipelineIds,
              }
            : {}),
          limit: DEAL_PAGE_LIMIT,
        },
      );

      const cur = session.state();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        dealsCache.epoch() === startEpoch;

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          void dealsCache.clearScope({ serverUrl, orgSlug, userId });
          qc.removeQueries({ queryKey: ['deals', 'detail', serverUrl, orgSlug] });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedSnapshot(null);
          }
        }
        throw Object.assign(new Error(outcome.message || outcome.reason), { reason: outcome.reason });
      }

      if (!pageParam && userId) {
        void dealsCache
          .upsertPipeline({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            stages: outcome.value.stages,
            deals: outcome.value.page.items,
            expectedEpoch: startEpoch,
            signal,
            isSessionStillActive: () => {
              const s = session.state();
              return s.status === 'active' && !s.readOnly && s.serverUrl === serverUrl && s.orgSlug === orgSlug;
            },
          })
          .then((saved) => {
            if (saved && mountedRef.current && scopeRef.current === activeScope) {
              setCachedSnapshot(saved);
            }
          })
          .catch(() => undefined);
      }

      return outcome.value;
    },
    getNextPageParam: (lastPage) => lastPage.page.next ?? undefined,
    enabled: !isReadOnly && isActiveTab,
    retry: false,
    staleTime: 15_000,
  });

  // Search parties when create modal is open
  useEffect(() => {
    if (!createOpen || isReadOnly) {
      setPartySearching(false);
      setPartySearchError(false);
      return;
    }
    let cancelled = false;
    setPartySearchError(false);
    const timer = setTimeout(() => {
      setPartySearching(true);
      void searchDealParties(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        partySearch,
      )
        .then((res) => {
          if (!cancelled && mountedRef.current) {
            if (res.ok) {
              setPartyResults(res.value);
              setPartySearchError(false);
            } else {
              setPartyResults([]);
              setPartySearchError(true);
            }
          }
        })
        .finally(() => {
          if (!cancelled && mountedRef.current) {
            setPartySearching(false);
          }
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [createOpen, partySearch, client, isReadOnly]);

  const errorReason = dealsQuery.isError ? (dealsQuery.error.reason ?? null) : null;
  const isModuleDisabled = errorReason === 'module-disabled';
  const isOffline = isReadOnly || errorReason === 'offline';

  const liveStages: PipelineStageRecord[] = dealsQuery.data?.pages[0]?.stages ?? [];
  const stages = isOffline ? (cachedSnapshot?.stages ?? []) : liveStages;
  const liveDeals = useMemo(
    () => (dealsQuery.data ? mergeDealPages(dealsQuery.data.pages.map((p) => p.page)) : []),
    [dealsQuery.data],
  );
  const allDeals = isOffline ? (cachedSnapshot?.deals ?? []) : liveDeals;

  const filteredDeals = useMemo(
    () =>
      filterDeals(allDeals, {
        statusFilter,
        stageId: stageFilterId,
        searchQuery,
      }),
    [allDeals, statusFilter, stageFilterId, searchQuery],
  );

  const stageGroups = useMemo(() => {
    const groups = groupDealsByStage(stages, filteredDeals, { statusFilter });
    if (stageFilterId) return groups.filter((g) => g.stage.id === stageFilterId);
    return groups;
  }, [stages, filteredDeals, statusFilter, stageFilterId]);

  const activePipelineIds = dealsQuery.data?.pages[0]?.activePipelineIds ?? null;
  const openStages = useMemo(
    () => filterActiveOpenStages(stages, activePipelineIds),
    [stages, activePipelineIds],
  );

  async function handleOpenWeb() {
    setBannerFeedback(null);
    const url = buildWebUrl(serverUrl, orgSlug, buildDealsListWebPath(), SERVER_POLICY);
    const allowedOrigin = normalizeServerUrl(serverUrl);
    if (!url || !allowedOrigin) {
      setBannerFeedback({ tone: 'danger', text: t('approvals.outcome.webError') });
      return;
    }
    const ok = await externalBrowser.openWeb(url, allowedOrigin);
    if (!ok && mountedRef.current) {
      setBannerFeedback({ tone: 'danger', text: t('approvals.outcome.webError') });
    }
  }

  function openCreateModal() {
    setCreateError(null);
    setPartySearch('');
    setSelectedParty(null);
    setCreateTitle('');
    setCreateAmount('');
    setCreateExpectedClose('');
    setCreateStageId(openStages[0]?.id ?? null);
    setCreateOpen(true);
  }

  async function handleCreateSubmit() {
    if (createBusy) return;
    setCreateBusy(true);
    setCreateError(null);
    try {
      const outcome = await createDealAction(
        {
          client,
          isOffline,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          role,
          partyId: selectedParty?.id,
          title: createTitle,
          amount: createAmount,
          expectedClose: createExpectedClose,
          stageId: createStageId,
        },
      );
      if (!mountedRef.current) return;
      if (outcome.ok) {
        setCreateOpen(false);
        setBannerFeedback({ tone: 'info', text: t('deals.create.success') });
        await qc.invalidateQueries({ queryKey });
        return;
      }
      if (outcome.reason === 'viewer') {
        setCreateError(t('deals.viewerReadOnly'));
      } else if (outcome.reason === 'offline') {
        setCreateError(t('deals.networkRequired'));
      } else if (outcome.reason === 'validation') {
        if (outcome.validationReason === 'missing-party') setCreateError(t('deals.create.error.missingParty'));
        else if (outcome.validationReason === 'missing-title') setCreateError(t('deals.create.error.missingTitle'));
        else if (outcome.validationReason === 'title-too-long') {
          setCreateError(t('deals.create.error.titleTooLong', { max: String(DEAL_TITLE_MAX) }));
        } else if (outcome.validationReason === 'invalid-amount') {
          setCreateError(t('deals.create.error.invalidAmount'));
        } else if (outcome.validationReason === 'invalid-date') {
          setCreateError(t('deals.create.error.invalidDate'));
        } else {
          setCreateError(t('deals.create.error.invalidChar'));
        }
      } else {
        setCreateError(
          t('deals.create.error.failed', { detail: outcome.message || outcome.code || outcome.reason }),
        );
      }
    } finally {
      if (mountedRef.current) setCreateBusy(false);
    }
  }

  if (selectedDeal) {
    return (
      <DealDetailScreen
        key={`deal-detail:${serverUrl}:${orgSlug}:${userId ?? ''}:${selectedDeal.id}`}
        dealId={selectedDeal.id}
        initialDeal={selectedDeal}
        initialStages={stages}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        isReadOnly={isReadOnly}
        onBack={() => setSelectedDeal(null)}
        onDealChanged={() => void qc.invalidateQueries({ queryKey })}
      />
    );
  }

  const canCreateDeal = role !== 'viewer' && !isOffline && !isModuleDisabled;

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={dealsQuery.isFetching && !dealsQuery.isPending && !dealsQuery.isFetchingNextPage}
            onRefresh={() => {
              if (!isReadOnly) void dealsQuery.refetch();
            }}
          />
        }
      >
        <View style={styles.row}>
          <View style={{ flex: 1, gap: 2 }}>
            <Title>{t('deals.title')}</Title>
            <Body tone="muted">{t('home.org', { org: orgName })}</Body>
          </View>
          <View style={styles.actionsRow}>
            {canSwitchOrg && !isReadOnly ? (
              <LinkButton label={t('approvals.orgSwitch')} onPress={onSwitchOrg} />
            ) : null}
            <LinkButton label={t('deals.openWeb')} onPress={() => void handleOpenWeb()} />
          </View>
        </View>

        <Body tone="muted">{t('deals.subtitle')}</Body>

        {canCreateDeal ? (
          <PrimaryButton label={t('deals.newDeal')} onPress={openCreateModal} />
        ) : role === 'viewer' ? (
          <Body tone="muted">{t('deals.viewerReadOnly')}</Body>
        ) : null}

        {bannerFeedback ? (
          <Banner tone={bannerFeedback.tone}>
            <Body tone={bannerFeedback.tone === 'danger' ? 'danger' : 'normal'}>{bannerFeedback.text}</Body>
          </Banner>
        ) : null}

        <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
          <TextInput
            accessibilityLabel={t('deals.searchLabel')}
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder={t('deals.searchPlaceholder')}
            placeholderTextColor={palette.muted}
            autoCapitalize="none"
            autoCorrect={false}
            style={[
              styles.input,
              {
                flex: 1,
                borderColor: palette.border,
                color: palette.text,
                backgroundColor: palette.surface,
              },
            ]}
          />
          {searchQuery.length > 0 ? (
            <SecondaryButton label={t('deals.searchClear')} onPress={() => setSearchQuery('')} />
          ) : null}
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
          {(['open', 'all', 'won', 'lost'] as const).map((status) => (
            <ChoiceChip
              key={status}
              label={t(`deals.filter.${status}`)}
              selected={statusFilter === status}
              onPress={() => {
                setStatusFilter(status);
                setStageFilterId(null);
              }}
            />
          ))}
        </ScrollView>

        {stages.length > 0 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            <ChoiceChip
              label={t('deals.stage.all')}
              selected={stageFilterId === null}
              onPress={() => setStageFilterId(null)}
            />
            {stages
              .filter((s) => statusFilter === 'all' || s.kind === statusFilter)
              .sort((a, b) => a.position - b.position)
              .map((stage) => (
                <ChoiceChip
                  key={stage.id}
                  label={stage.name}
                  selected={stageFilterId === stage.id}
                  onPress={() => setStageFilterId(stageFilterId === stage.id ? null : stage.id)}
                />
              ))}
          </ScrollView>
        ) : null}

        {isOffline && cachedSnapshot ? (
          <Banner tone="warn">
            <Body tone="warning">
              {t('deals.offlineBanner', {
                time: formatDateTimeShort(cachedSnapshot.savedAt, locale),
              })}
            </Body>
          </Banner>
        ) : isOffline && cacheLoaded ? (
          <Banner tone="warn">
            <Body tone="warning">{t('deals.offlineNoCache')}</Body>
          </Banner>
        ) : null}

        {isModuleDisabled ? (
          <Banner tone="info">
            <Body>{t('deals.moduleDisabled')}</Body>
          </Banner>
        ) : dealsQuery.isError && !isOffline ? (
          <Banner tone="danger">
            <Body tone="danger">{t('deals.error.generic')}</Body>
            <SecondaryButton label={t('home.retry')} onPress={() => void dealsQuery.refetch()} />
          </Banner>
        ) : dealsQuery.isPending && !isOffline && allDeals.length === 0 ? (
          <View style={{ alignItems: 'center', gap: 10, paddingVertical: 24 }}>
            <ActivityIndicator accessibilityLabel={t('deals.loading')} />
            <Body tone="muted">{t('deals.loading')}</Body>
          </View>
        ) : filteredDeals.length === 0 ? (
          <View style={{ paddingVertical: 20 }}>
            <Body tone="muted">
              {searchQuery.trim().length > 0
                ? t('deals.emptySearch', { query: searchQuery.trim() })
                : t('deals.empty')}
            </Body>
          </View>
        ) : (
          stageGroups.map((group) => (
            <View key={group.stage.id} style={{ gap: 8, marginTop: 4 }}>
              <View style={styles.row}>
                <SectionHeading>{group.stage.name}</SectionHeading>
                <Badge
                  label={t('deals.stage.count', { count: String(group.count) })}
                  tone={
                    group.stage.kind === 'won'
                      ? 'success'
                      : group.stage.kind === 'lost'
                        ? 'danger'
                        : 'info'
                  }
                />
              </View>
              {group.totals.length > 0 ? (
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {formatCurrencyTotals(group.totals, locale)}
                </Text>
              ) : null}

              {group.deals.length === 0 ? (
                <Body tone="muted">{t('deals.stage.empty')}</Body>
              ) : (
                group.deals.map((deal) => (
                  <Pressable
                    key={deal.id}
                    accessibilityRole="button"
                    accessibilityLabel={`${deal.title}, ${deal.partyName}, ${formatMoney(deal.amount, deal.currency, locale)}`}
                    onPress={() => setSelectedDeal(deal)}
                    style={[
                      styles.card,
                      {
                        minHeight: 68,
                        borderColor: palette.border,
                        backgroundColor: palette.surface,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>{deal.title}</Text>
                      <Text style={[styles.amount, { color: palette.text }]}>
                        {formatMoney(deal.amount, deal.currency, locale)}
                      </Text>
                    </View>
                    <Text style={[styles.meta, { color: palette.muted }]}>{deal.partyName}</Text>
                    <View style={styles.actionsRow}>
                      {deal.expectedClose ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('deals.expectedClose', { date: formatDateShort(deal.expectedClose, locale) })}
                        </Text>
                      ) : null}
                      {deal.followUp ? <Badge label={t('deals.followUpBadge')} tone="warn" /> : null}
                      {deal.actorOrigin === 'mcp' || deal.tainted ? (
                        <Badge label={t('deals.aiWrittenBadge')} tone="warn" />
                      ) : null}
                    </View>
                  </Pressable>
                ))
              )}
            </View>
          ))
        )}

        {!isOffline && !isModuleDisabled && dealsQuery.hasNextPage ? (
          <View style={{ paddingTop: 12 }}>
            <SecondaryButton
              label={dealsQuery.isFetchingNextPage ? t('deals.loadingMore') : t('deals.loadMore')}
              busy={dealsQuery.isFetchingNextPage}
              disabled={dealsQuery.isFetchingNextPage}
              onPress={() => void dealsQuery.fetchNextPage()}
            />
          </View>
        ) : null}
      </ScrollView>

      <Modal
        visible={createOpen}
        animationType="slide"
        onRequestClose={() => {
          if (!createBusy) setCreateOpen(false);
        }}
      >
        <SafeAreaView style={{ flex: 1, backgroundColor: palette.background }}>
          <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
            <View style={styles.row}>
              <Title>{t('deals.create.title')}</Title>
              <LinkButton
                label={t('deals.create.cancel')}
                disabled={createBusy}
                onPress={() => setCreateOpen(false)}
              />
            </View>
            <Body tone="muted">{t('deals.create.subtitle')}</Body>

            {createError ? (
              <Banner tone="danger">
                <Body tone="danger">{createError}</Body>
              </Banner>
            ) : null}

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('deals.create.contactLabel')}
              </Text>
              {selectedParty ? (
                <View
                  style={[
                    styles.card,
                    { borderColor: palette.primary, backgroundColor: palette.surface },
                  ]}
                >
                  <View style={styles.row}>
                    <Text style={[styles.body, { color: palette.text, flex: 1, fontWeight: '600' }]}>
                      {t('deals.create.contactSelected', { name: selectedParty.name })}
                    </Text>
                    <LinkButton
                      label={t('deals.create.contactClear')}
                      disabled={createBusy}
                      onPress={() => setSelectedParty(null)}
                    />
                  </View>
                </View>
              ) : (
                <View style={{ gap: 8 }}>
                  <TextInput
                    accessibilityLabel={t('deals.create.contactLabel')}
                    value={partySearch}
                    onChangeText={setPartySearch}
                    placeholder={t('deals.create.contactPlaceholder')}
                    placeholderTextColor={palette.muted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[
                      styles.input,
                      { borderColor: palette.border, color: palette.text, backgroundColor: palette.surface },
                    ]}
                  />
                  {partySearching ? (
                    <Body tone="muted">{t('deals.create.contactSearching')}</Body>
                  ) : partySearchError ? (
                    <Body tone="danger">{t('deals.error.generic')}</Body>
                  ) : partyResults.length === 0 ? (
                    <Body tone="muted">{t('deals.create.contactEmpty')}</Body>
                  ) : (
                    partyResults.slice(0, 8).map((party) => (
                      <Pressable
                        key={party.id}
                        accessibilityRole="button"
                        accessibilityLabel={party.name}
                        onPress={() => setSelectedParty(party)}
                        style={[
                          styles.card,
                          {
                            minHeight: 48,
                            borderColor: palette.border,
                            backgroundColor: palette.surface,
                          },
                        ]}
                      >
                        <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>{party.name}</Text>
                        {party.taxCode ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>{party.taxCode}</Text>
                        ) : null}
                      </Pressable>
                    ))
                  )}
                </View>
              )}
            </View>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('deals.create.titleLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('deals.create.titleLabel')}
                value={createTitle}
                onChangeText={setCreateTitle}
                placeholder={t('deals.create.titlePlaceholder')}
                placeholderTextColor={palette.muted}
                editable={!createBusy}
                maxLength={DEAL_TITLE_MAX}
                style={[
                  styles.input,
                  { borderColor: palette.border, color: palette.text, backgroundColor: palette.surface },
                ]}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('deals.create.amountLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('deals.create.amountLabel')}
                value={createAmount}
                onChangeText={setCreateAmount}
                placeholder={t('deals.create.amountPlaceholder')}
                placeholderTextColor={palette.muted}
                keyboardType="decimal-pad"
                editable={!createBusy}
                style={[
                  styles.input,
                  { borderColor: palette.border, color: palette.text, backgroundColor: palette.surface },
                ]}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('deals.create.expectedCloseLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('deals.create.expectedCloseLabel')}
                value={createExpectedClose}
                onChangeText={setCreateExpectedClose}
                placeholder={t('deals.create.expectedClosePlaceholder')}
                placeholderTextColor={palette.muted}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!createBusy}
                style={[
                  styles.input,
                  { borderColor: palette.border, color: palette.text, backgroundColor: palette.surface },
                ]}
              />
            </View>

            {openStages.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('deals.create.stageLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {openStages.map((stage) => (
                    <ChoiceChip
                      key={stage.id}
                      label={stage.name}
                      selected={createStageId === stage.id}
                      disabled={createBusy}
                      onPress={() => setCreateStageId(stage.id)}
                    />
                  ))}
                </View>
              </View>
            ) : null}

            <PrimaryButton
              label={createBusy ? t('deals.create.saving') : t('deals.create.submit')}
              busy={createBusy}
              disabled={createBusy}
              onPress={() => void handleCreateSubmit()}
            />
          </ScrollView>
        </SafeAreaView>
      </Modal>
    </View>
  );
}
