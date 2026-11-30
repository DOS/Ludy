// SPDX-License-Identifier: AGPL-3.0-only
// Mobile contact lookup screen: debounced name/phone search, tenant-scoped read cache, org-switch reset, and drill-down to ContactDetailScreen (issue #5637).

import { type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  Text,
  TextInput,
  View,
} from 'react-native';
import { normalizeServerUrl } from '../../config.ts';
import { externalBrowser } from '../../platform/browser.ts';
import { clientFor, contactsCache, SERVER_POLICY, session, t } from '../../runtime.ts';
import { Badge, Banner, Body, LinkButton, SecondaryButton, Title } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { buildWebUrl, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import { fetchDeploymentAiEnabled, type OrgRole } from '../conversations/model.ts';
import { searchContacts } from './actions.ts';
import type { CachedContactsSnapshot } from './cache.ts';
import { ContactDetailScreen } from './ContactDetailScreen.tsx';
import {
  buildContactsListWebPath,
  CONTACT_SEARCH_DEBOUNCE_MS,
  CONTACT_SEARCH_MAX,
  CONTACT_SEARCH_PAGE_LIMIT,
  createSearchDebouncer,
  mergeContactPages,
  normalizeContactSearchQuery,
  type ContactPage,
  type ContactRecord,
} from './model.ts';

interface ContactsLookupScreenProps {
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
  onOpenConversation?: (conversationId: string) => void;
}

function RowSeparator() {
  return <View style={{ height: 12 }} />;
}

export function ContactsLookupScreen(props: ContactsLookupScreenProps) {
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
    onOpenConversation,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [rawQuery, setRawQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selectedContact, setSelectedContact] = useState<ContactRecord | null>(null);
  const [cachedSnapshot, setCachedSnapshot] = useState<CachedContactsSnapshot | null>(null);
  const [cacheLoaded, setCacheLoaded] = useState(false);
  const [webFeedback, setWebFeedback] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const scopeRef = useRef(`${serverUrl}:${orgSlug}:${userId ?? ''}`);
  scopeRef.current = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const debouncerRef = useRef(createSearchDebouncer(CONTACT_SEARCH_DEBOUNCE_MS));

  useEffect(() => {
    mountedRef.current = true;
    const debouncer = debouncerRef.current;
    return () => {
      mountedRef.current = false;
      debouncer.cancel();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
    setSelectedContact(null);
    setCachedSnapshot(null);
    setCacheLoaded(false);
    setWebFeedback(null);

    if (!userId) {
      setCacheLoaded(true);
      return () => {
        cancelled = true;
      };
    }

    void contactsCache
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

  const normalizedInput = useMemo(() => normalizeContactSearchQuery(rawQuery), [rawQuery]);

  function handleQueryChange(next: string) {
    setRawQuery(next);
    debouncerRef.current.schedule(next, (normalized) => {
      setDebouncedQuery(normalized);
    });
  }

  function handleClearQuery() {
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
  }

  const aiEnabledQuery = useQuery<boolean>({
    queryKey: ['server-config-ai', serverUrl],
    queryFn: () => fetchDeploymentAiEnabled(serverUrl, { forceRefresh: true }),
    enabled: !isReadOnly && isActiveTab,
    staleTime: 60_000,
  });
  const aiEnabled = !isReadOnly && aiEnabledQuery.data === true;

  const listQueryKey = useMemo(
    () => ['contacts', 'list', serverUrl, orgSlug, userId ?? '', debouncedQuery] as const,
    [serverUrl, orgSlug, userId, debouncedQuery],
  );

  const contactsQuery = useInfiniteQuery<
    ContactPage,
    Error & { reason?: string },
    InfiniteData<ContactPage>,
    typeof listQueryKey,
    string | undefined
  >({
    queryKey: listQueryKey,
    initialPageParam: undefined,
    queryFn: async ({ pageParam, signal }) => {
      const startEpoch = contactsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
      const outcome = await searchContacts(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          query: debouncedQuery,
          ...(pageParam ? { cursor: pageParam } : {}),
          limit: CONTACT_SEARCH_PAGE_LIMIT,
        },
      );

      const cur = session.state();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        contactsCache.epoch() === startEpoch;

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        const isScopeRevocation =
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          (!pageParam && outcome.reason === 'not-found');
        if (isScopeRevocation) {
          void contactsCache.clearScope({ serverUrl, orgSlug, userId });
          qc.removeQueries({ queryKey: ['contacts', 'detail', serverUrl, orgSlug] });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedSnapshot(null);
          }
        }
        throw Object.assign(new Error(outcome.message ?? outcome.reason), { reason: outcome.reason });
      }

      if (!pageParam && debouncedQuery === '' && userId) {
        void contactsCache
          .upsertRecentList({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            items: outcome.value.items,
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
    getNextPageParam: (lastPage) => lastPage.next ?? undefined,
    enabled: !isReadOnly && isActiveTab,
    retry: false,
    staleTime: 15_000,
  });

  async function handleOpenWeb() {
    setWebFeedback(null);
    const url = buildWebUrl(serverUrl, orgSlug, buildContactsListWebPath(), SERVER_POLICY);
    const allowedOrigin = normalizeServerUrl(serverUrl);
    if (!url || !allowedOrigin) {
      setWebFeedback(t('approvals.outcome.webError'));
      return;
    }
    const ok = await externalBrowser.openWeb(url, allowedOrigin);
    if (!ok) setWebFeedback(t('approvals.outcome.webError'));
  }

  if (selectedContact) {
    return (
      <ContactDetailScreen
        key={`contact-detail:${serverUrl}:${orgSlug}:${userId ?? ''}:${selectedContact.id}`}
        partyId={selectedContact.id}
        initialContact={selectedContact}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        aiEnabled={aiEnabled}
        isReadOnly={isReadOnly}
        onBack={() => setSelectedContact(null)}
        onOpenConversation={onOpenConversation}
      />
    );
  }

  const errorReason = contactsQuery.isError ? (contactsQuery.error.reason ?? null) : null;
  const isModuleDisabled = errorReason === 'module-disabled';
  const isOffline = isReadOnly || errorReason === 'offline';

  const liveItems = contactsQuery.data ? mergeContactPages(contactsQuery.data.pages) : [];
  const displayedItems = isOffline
    ? debouncedQuery
      ? (cachedSnapshot?.recentContacts ?? []).filter((c) => {
          const needle = debouncedQuery.toLowerCase();
          return (
            c.name.toLowerCase().includes(needle) ||
            (c.phone?.toLowerCase().includes(needle) ?? false) ||
            (c.email?.toLowerCase().includes(needle) ?? false)
          );
        })
      : (cachedSnapshot?.recentContacts ?? [])
    : liveItems;

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <FlatList
        data={isModuleDisabled ? [] : displayedItems}
        keyExtractor={(item) => item.id}
        ItemSeparatorComponent={RowSeparator}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={contactsQuery.isFetching && !contactsQuery.isPending && !contactsQuery.isFetchingNextPage}
            onRefresh={() => {
              if (!isReadOnly) void contactsQuery.refetch();
            }}
          />
        }
        ListHeaderComponent={
          <View style={{ gap: 10, marginBottom: 8 }}>
            <View style={styles.row}>
              <View style={{ flex: 1, gap: 2 }}>
                <Title>{t('contacts.title')}</Title>
                <Body tone="muted">{t('home.org', { org: orgName })}</Body>
              </View>
              <View style={styles.actionsRow}>
                {canSwitchOrg && !isReadOnly ? (
                  <LinkButton label={t('approvals.orgSwitch')} onPress={onSwitchOrg} />
                ) : null}
                <LinkButton label={t('contacts.openWeb')} onPress={() => void handleOpenWeb()} />
              </View>
            </View>

            <Body tone="muted">{t('contacts.subtitle')}</Body>

            <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
              <TextInput
                accessibilityLabel={t('contacts.searchLabel')}
                value={rawQuery}
                onChangeText={handleQueryChange}
                placeholder={t('contacts.searchPlaceholder')}
                placeholderTextColor={palette.muted}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="search"
                onSubmitEditing={() => debouncerRef.current.flush()}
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
              {rawQuery.length > 0 ? (
                <SecondaryButton
                  label={t('contacts.searchClear')}
                  onPress={handleClearQuery}
                />
              ) : null}
            </View>

            {normalizedInput.truncated ? (
              <Body tone="warning">
                {t('contacts.searchTruncated', { max: String(CONTACT_SEARCH_MAX) })}
              </Body>
            ) : null}

            {webFeedback ? (
              <Banner tone="danger">
                <Body tone="danger">{webFeedback}</Body>
              </Banner>
            ) : null}

            {isOffline && cachedSnapshot ? (
              <Banner tone="warn">
                <Body tone="warning">
                  {t('contacts.offlineBanner', {
                    time: formatDateTimeShort(cachedSnapshot.savedAt, locale),
                  })}
                </Body>
              </Banner>
            ) : isOffline && cacheLoaded ? (
              <Banner tone="warn">
                <Body tone="warning">{t('contacts.offlineNoCache')}</Body>
              </Banner>
            ) : null}

            {isModuleDisabled ? (
              <Banner tone="info">
                <Body>{t('contacts.moduleDisabled')}</Body>
              </Banner>
            ) : contactsQuery.isError && !isOffline ? (
              <Banner tone="danger">
                <Body tone="danger">{t('contacts.error.generic')}</Body>
                <SecondaryButton label={t('home.retry')} onPress={() => void contactsQuery.refetch()} />
              </Banner>
            ) : null}
          </View>
        }
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${item.name}${item.phone ? `, ${item.phone}` : ''}`}
            onPress={() => setSelectedContact(item)}
            style={[
              styles.card,
              {
                minHeight: 48,
                borderColor: palette.border,
                backgroundColor: palette.surface,
              },
            ]}
          >
            <View style={styles.row}>
              <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>{item.name}</Text>
              <Badge
                label={t(item.kind === 'organization' ? 'contacts.kind.organization' : 'contacts.kind.person')}
              />
            </View>
            {item.company ? (
              <Text style={[styles.meta, { color: palette.muted }]}>{item.company.name}</Text>
            ) : null}
            {item.phone ? (
              <Text style={[styles.meta, { color: palette.text }]}>{item.phone}</Text>
            ) : null}
            {item.email ? (
              <Text style={[styles.meta, { color: palette.muted }]}>{item.email}</Text>
            ) : null}
            <View style={styles.actionsRow}>
              <Badge
                label={
                  item.openDeals > 0
                    ? t('contacts.openDealsCount', { count: String(item.openDeals) })
                    : t('contacts.noOpenDealsBadge')
                }
                tone={item.openDeals > 0 ? 'success' : 'info'}
              />
              {item.actorOrigin === 'mcp' || item.tainted ? (
                <Badge label={t('contacts.aiWrittenBadge')} tone="warn" />
              ) : null}
            </View>
          </Pressable>
        )}
        ListEmptyComponent={
          isModuleDisabled ? undefined : contactsQuery.isPending && !isOffline ? (
            <View style={{ alignItems: 'center', gap: 10, paddingVertical: 24 }}>
              <ActivityIndicator
                accessibilityLabel={debouncedQuery ? t('contacts.searching') : t('contacts.loading')}
              />
              <Body tone="muted">{debouncedQuery ? t('contacts.searching') : t('contacts.loading')}</Body>
            </View>
          ) : !contactsQuery.isError ? (
            <View style={{ paddingVertical: 20 }}>
              <Body tone="muted">
                {debouncedQuery
                  ? t('contacts.emptySearch', { query: debouncedQuery })
                  : t('contacts.emptyRecent')}
              </Body>
            </View>
          ) : undefined
        }
        ListFooterComponent={
          !isOffline && !isModuleDisabled && contactsQuery.hasNextPage ? (
            <View style={{ paddingTop: 12 }}>
              <SecondaryButton
                label={contactsQuery.isFetchingNextPage ? t('contacts.loadingMore') : t('contacts.loadMore')}
                busy={contactsQuery.isFetchingNextPage}
                disabled={contactsQuery.isFetchingNextPage}
                onPress={() => void contactsQuery.fetchNextPage()}
              />
            </View>
          ) : undefined
        }
      />
    </View>
  );
}
