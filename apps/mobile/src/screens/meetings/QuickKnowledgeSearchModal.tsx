// SPDX-License-Identifier: AGPL-3.0-only
// Quick Cross-Meeting Knowledge Search modal for Mobile Meetings (#12576):
// Instant offline search on keystroke (zero network calls), explicit Submit-Only bounded
// online search across Decisions (25), Open Actions (25), and Transcript Quotes (20),
// strict multi-tenant scope/epoch/sequence fencing, and direct jump to MeetingDetailScreen.

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { clientFor, meetingsCache, session } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadDecisionRegister,
  loadOpenActionItems,
  searchMeetingTranscripts,
} from './actions.ts';
import type { CachedMeetingsSnapshot } from './cache.ts';
import {
  buildOnlineMobileKnowledgeHits,
  cleanMobileKnowledgeQuery,
  filterMobileKnowledgeHits,
  getMobileHubSmartViewsCopy,
  mergeMobileKnowledgeHits,
  MOBILE_KNOWLEDGE_FILTER_TABS,
  searchOfflineMeetingKnowledge,
  summarizeMobileKnowledgeHits,
  type MobileKnowledgeFilterTab,
  type MobileKnowledgeHit,
} from './hub-smart-views-model.ts';
import {
  formatTranscriptClock,
  MEETING_SEARCH_MAX,
  MEETING_SEARCH_MIN,
  type MeetingListItem,
} from './model.ts';

const ONLINE_DECISIONS_LIMIT = 25;
const ONLINE_ACTIONS_LIMIT = 25;
const ONLINE_QUOTES_LIMIT = 20;

export interface QuickKnowledgeSearchModalProps {
  visible: boolean;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  isBlocked: boolean;
  meetings: readonly MeetingListItem[];
  cachedSnapshot: CachedMeetingsSnapshot | null;
  onClose: () => void;
  onOpenMeeting: (meetingId: string, segmentId?: string | null, searchQuery?: string | null) => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

function readCacheEpoch(): number {
  return typeof meetingsCache?.epoch === 'function' ? meetingsCache.epoch() : 0;
}

function isSessionMatchingTenant(input: {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  requireWritable: boolean;
}): boolean {
  if (!input.serverUrl || !input.orgSlug || !input.userId || !input.userId.trim()) {
    return false;
  }
  if (typeof session?.state !== 'function' || typeof session?.boundUserId !== 'function') {
    return false;
  }
  const st = session.state();
  const bound = session.boundUserId();
  if (st.status !== 'active') return false;
  if (input.requireWritable && st.readOnly) return false;
  if (st.serverUrl !== input.serverUrl || st.orgSlug !== input.orgSlug) return false;
  return typeof bound === 'string' && bound === input.userId;
}

export function QuickKnowledgeSearchModal(props: QuickKnowledgeSearchModalProps) {
  const {
    visible,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly,
    isBlocked,
    meetings,
    cachedSnapshot,
    onClose,
    onOpenMeeting,
    onScopeRevoked,
  } = props;

  const palette = usePalette();
  const copy = getMobileHubSmartViewsCopy(locale);
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [query, setQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<MobileKnowledgeFilterTab>('all');
  const [onlineSubmittedQuery, setOnlineSubmittedQuery] = useState('');
  const [onlineHits, setOnlineHits] = useState<MobileKnowledgeHit[]>([]);
  const [onlineLoading, setOnlineLoading] = useState(false);
  const [partialErrorSources, setPartialErrorSources] = useState<string[]>([]);
  const [tooShortHint, setTooShortHint] = useState(false);

  const mountedRef = useRef(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const scopeKey = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const scopeRef = useRef(scopeKey);
  scopeRef.current = scopeKey;
  const prevScopeRef = useRef(scopeKey);
  const requestSeqRef = useRef(0);
  const onlineLoadingRef = useRef(false);
  const closeEmittedRef = useRef(false);

  const sessionMatchesTenant = isSessionMatchingTenant({
    serverUrl,
    orgSlug,
    userId,
    requireWritable: false,
  });

  const emitCloseOnce = () => {
    if (!visibleRef.current || closeEmittedRef.current) return;
    closeEmittedRef.current = true;
    onCloseRef.current();
  };

  const resetModalState = () => {
    requestSeqRef.current += 1;
    onlineLoadingRef.current = false;
    setQuery('');
    setActiveFilter('all');
    setOnlineSubmittedQuery('');
    setOnlineHits([]);
    setOnlineLoading(false);
    setPartialErrorSources([]);
    setTooShortHint(false);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      onlineLoadingRef.current = false;
    };
  }, []);

  // Fence on tenant/user/role/blocked/session-binding changes: clear results and close immediately.
  useEffect(() => {
    const scopeChanged = prevScopeRef.current !== scopeKey;
    prevScopeRef.current = scopeKey;
    if (scopeChanged) {
      closeEmittedRef.current = false;
    }
    if (scopeChanged || role === 'viewer' || isBlocked || !sessionMatchesTenant) {
      resetModalState();
      emitCloseOnce();
    } else {
      closeEmittedRef.current = false;
    }
  }, [scopeKey, role, isBlocked, sessionMatchesTenant]);

  // Cancel any in-flight online request when modal closes.
  useEffect(() => {
    if (!visible) {
      closeEmittedRef.current = false;
      requestSeqRef.current += 1;
      onlineLoadingRef.current = false;
      setOnlineLoading(false);
    }
  }, [visible]);

  // Subscribe to session changes: sign-out, lock, org switch, or user change clears and closes modal immediately.
  useEffect(() => {
    if (typeof session?.subscribe !== 'function') return;
    return session.subscribe(() => {
      if (!mountedRef.current) return;
      const matchingTenant = isSessionMatchingTenant({
        serverUrl,
        orgSlug,
        userId,
        requireWritable: false,
      });
      if (!matchingTenant) {
        resetModalState();
        emitCloseOnce();
        return;
      }
      const st = session.state();
      if (st.status === 'active' && st.readOnly) {
        requestSeqRef.current += 1;
        onlineLoadingRef.current = false;
        setOnlineLoading(false);
      }
    });
  }, [serverUrl, orgSlug, userId]);

  const cleanedQuery = useMemo(() => cleanMobileKnowledgeQuery(query), [query]);

  // Instant 100% offline search on every keystroke (zero network calls).
  const offlineHits = useMemo(() => {
    if (!visible || role === 'viewer' || isBlocked || !sessionMatchesTenant || cleanedQuery === '') {
      return [];
    }
    return searchOfflineMeetingKnowledge({
      query: cleanedQuery,
      meetings,
      cachedSnapshot,
      expectedScope: { serverUrl, orgSlug, userId },
      locale,
    });
  }, [
    visible,
    role,
    isBlocked,
    sessionMatchesTenant,
    cleanedQuery,
    meetings,
    cachedSnapshot,
    serverUrl,
    orgSlug,
    userId,
    locale,
  ]);

  const activeOnlineHits = useMemo(() => {
    if (onlineSubmittedQuery === '' || onlineSubmittedQuery !== cleanedQuery) return [];
    return onlineHits;
  }, [onlineHits, onlineSubmittedQuery, cleanedQuery]);

  const unifiedHits = useMemo(
    () => mergeMobileKnowledgeHits(offlineHits, activeOnlineHits),
    [offlineHits, activeOnlineHits],
  );

  const counts = useMemo(() => summarizeMobileKnowledgeHits(unifiedHits), [unifiedHits]);
  const filteredHits = useMemo(
    () => filterMobileKnowledgeHits(unifiedHits, activeFilter),
    [unifiedHits, activeFilter],
  );

  if (!visible || role === 'viewer' || isBlocked || !sessionMatchesTenant) {
    return null;
  }

  function isResponseStillValid(
    activeScope: string,
    startEpoch: number,
    seq: number,
  ): boolean {
    return (
      mountedRef.current &&
      visibleRef.current &&
      scopeRef.current === activeScope &&
      requestSeqRef.current === seq &&
      readCacheEpoch() === startEpoch &&
      isSessionMatchingTenant({
        serverUrl,
        orgSlug,
        userId,
        requireWritable: true,
      })
    );
  }

  function handleQueryChange(next: string) {
    const nextCleaned = cleanMobileKnowledgeQuery(next);
    setQuery(next);
    setTooShortHint(false);
    if (nextCleaned !== cleanedQuery) {
      requestSeqRef.current += 1;
      onlineLoadingRef.current = false;
      setOnlineLoading(false);
      setPartialErrorSources([]);
    }
    if (nextCleaned === '') {
      setOnlineSubmittedQuery('');
      setOnlineHits([]);
      setActiveFilter('all');
    }
  }

  function handleClear() {
    resetModalState();
  }

  // Explicit Submit-Only bounded online search (NEVER fires on keystroke).
  async function handleSubmitOnlineSearch() {
    if (onlineLoadingRef.current || role === 'viewer' || isBlocked || isReadOnly) return;
    if (
      !isSessionMatchingTenant({
        serverUrl,
        orgSlug,
        userId,
        requireWritable: true,
      })
    ) {
      return;
    }

    const q = cleanMobileKnowledgeQuery(query);
    if (Array.from(q).length < MEETING_SEARCH_MIN) {
      setTooShortHint(true);
      return;
    }

    setTooShortHint(false);
    onlineLoadingRef.current = true;
    const seq = ++requestSeqRef.current;
    const activeScope = scopeRef.current;
    const startEpoch = readCacheEpoch();
    setOnlineLoading(true);
    setPartialErrorSources([]);

    const deps = {
      client,
      isOffline: isReadOnly,
      onKernelError: (err: unknown) => {
        if (!isResponseStillValid(activeScope, startEpoch, seq)) return;
        void session.reportKernelError(err);
      },
    };

    try {
      const [decisionsOutcome, actionsOutcome, quotesOutcome] = await Promise.all([
        loadDecisionRegister(deps, { role, q, limit: ONLINE_DECISIONS_LIMIT }),
        loadOpenActionItems(deps, {
          role,
          q,
          limit: ONLINE_ACTIONS_LIMIT,
          includeChart: false,
        }),
        searchMeetingTranscripts(deps, { role, q, limit: ONLINE_QUOTES_LIMIT }),
      ]);

      if (!isResponseStillValid(activeScope, startEpoch, seq)) {
        return;
      }

      const outcomes = [decisionsOutcome, actionsOutcome, quotesOutcome] as const;
      for (const outcome of outcomes) {
        if (!outcome.ok && (outcome.reason === 'module-disabled' || outcome.reason === 'auth')) {
          resetModalState();
          onScopeRevoked?.(outcome.reason);
          emitCloseOnce();
          return;
        }
      }

      const failedSources: string[] = [];
      if (!decisionsOutcome.ok) failedSources.push(copy.sourceNames.decisions);
      if (!actionsOutcome.ok) failedSources.push(copy.sourceNames.actions);
      if (!quotesOutcome.ok) failedSources.push(copy.sourceNames.quotes);

      const nextOnlineHits = buildOnlineMobileKnowledgeHits(
        {
          decisions: decisionsOutcome.ok ? decisionsOutcome.value.rows : [],
          actions: actionsOutcome.ok ? actionsOutcome.value.result.rows : [],
          quotes: quotesOutcome.ok ? quotesOutcome.value.hits : [],
        },
        q,
        locale,
      );

      setOnlineHits(nextOnlineHits);
      setOnlineSubmittedQuery(q);
      setPartialErrorSources(failedSources);
    } catch (err) {
      if (isResponseStillValid(activeScope, startEpoch, seq)) {
        setPartialErrorSources([
          copy.sourceNames.decisions,
          copy.sourceNames.actions,
          copy.sourceNames.quotes,
        ]);
        void session.reportKernelError(err);
      }
    } finally {
      if (requestSeqRef.current === seq) {
        onlineLoadingRef.current = false;
        if (mountedRef.current) {
          setOnlineLoading(false);
        }
      }
    }
  }

  function handleSelectHit(hit: MobileKnowledgeHit) {
    onClose();
    onOpenMeeting(hit.meetingId, hit.segmentId, cleanedQuery || null);
  }

  const canSubmitOnline =
    !isReadOnly &&
    isSessionMatchingTenant({ serverUrl, orgSlug, userId, requireWritable: true });

  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <ScrollView
        style={{ flex: 1, backgroundColor: palette.background }}
        contentContainerStyle={{ padding: 16, paddingBottom: 32, gap: 12 }}
      >
        <View style={styles.row}>
          <View style={{ flex: 1, gap: 4 }}>
            <Title>{copy.modalTitle}</Title>
            <Body tone="muted">{copy.modalSubtitle}</Body>
          </View>
          <SecondaryButton label={copy.closeLabel} onPress={onClose} />
        </View>

        <TextInput
          accessibilityLabel={copy.searchInputLabel}
          value={query}
          onChangeText={handleQueryChange}
          onSubmitEditing={() => void handleSubmitOnlineSearch()}
          maxLength={MEETING_SEARCH_MAX}
          placeholder={copy.searchPlaceholder}
          placeholderTextColor={palette.muted}
          autoCorrect={false}
          returnKeyType="search"
          style={[
            styles.input,
            {
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.surface,
            },
          ]}
        />

        <View style={styles.actionsRow}>
          {canSubmitOnline ? (
            <PrimaryButton
              label={onlineLoading ? copy.submitOnlineBusy : copy.submitOnlineLabel}
              busy={onlineLoading}
              disabled={onlineLoading || cleanedQuery === ''}
              onPress={() => void handleSubmitOnlineSearch()}
            />
          ) : null}
          {query.length > 0 ? (
            <SecondaryButton label={copy.clearLabel} onPress={handleClear} />
          ) : null}
        </View>

        {isReadOnly ? (
          <Banner tone="warn">
            <Body tone="warning">{copy.offlineOnlyNotice}</Body>
          </Banner>
        ) : (
          <Text style={[styles.meta, { color: palette.muted }]}>{copy.offlineInstantHint}</Text>
        )}

        {tooShortHint ? (
          <Banner tone="info">
            <Body tone="muted">{copy.minCharsOnlineHint}</Body>
          </Banner>
        ) : null}

        {partialErrorSources.length > 0 ? (
          <Banner tone="warn">
            <Body tone="warning">{copy.partialErrorBanner(partialErrorSources.join(', '))}</Body>
          </Banner>
        ) : null}

        {onlineLoading ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <ActivityIndicator accessibilityLabel={copy.submitOnlineBusy} />
            <Body tone="muted">{copy.submitOnlineBusy}</Body>
          </View>
        ) : null}

        {cleanedQuery !== '' ? (
          <View style={{ gap: 10 }}>
            <View style={styles.actionsRow}>
              {MOBILE_KNOWLEDGE_FILTER_TABS.map((tab) => (
                <ChoiceChip
                  key={tab}
                  label={`${copy.filterTabs[tab]} (${counts[tab]})`}
                  selected={activeFilter === tab}
                  onPress={() => setActiveFilter(tab)}
                />
              ))}
            </View>

            {unifiedHits.length > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {copy.summaryHits(unifiedHits.length, counts.meetingCount)}
              </Text>
            ) : null}

            {unifiedHits.length === 0 && !onlineLoading ? (
              <Banner tone="info">
                <Body tone="muted">{copy.emptyResults}</Body>
              </Banner>
            ) : filteredHits.length === 0 && !onlineLoading ? (
              <View style={{ gap: 8 }}>
                <Body tone="muted">{copy.emptyFilterResults}</Body>
                <SecondaryButton
                  label={copy.showAllResults}
                  onPress={() => setActiveFilter('all')}
                />
              </View>
            ) : (
              <View style={{ gap: 10 }}>
                {filteredHits.map((hit) => {
                  const kindLabel = copy.kindBadges[hit.kind];
                  const clockLabel =
                    hit.startSeconds !== null ? formatTranscriptClock(hit.startSeconds) : null;
                  const heldLabel = hit.heldAt ? formatDateTimeShort(hit.heldAt, locale) : '';
                  const metaLine = [heldLabel, hit.speakerOrOwner].filter(Boolean).join(' · ');
                  return (
                    <Pressable
                      key={hit.key}
                      accessibilityRole="button"
                      accessibilityLabel={copy.hitOpenA11y(kindLabel, hit.meetingTitle, hit.text)}
                      onPress={() => handleSelectHit(hit)}
                      style={[
                        styles.card,
                        {
                          minHeight: 48,
                          borderColor: palette.border,
                          backgroundColor: palette.surface,
                        },
                      ]}
                    >
                      <View style={styles.actionsRow}>
                        <Badge label={kindLabel} tone="info" />
                        <Badge
                          label={
                            hit.origin === 'online'
                              ? copy.originOnlineBadge
                              : copy.originOfflineBadge
                          }
                          tone={hit.origin === 'online' ? 'success' : 'info'}
                        />
                        {clockLabel ? <Badge label={clockLabel} tone="info" /> : null}
                        {hit.isPaymentPromise ? (
                          <Badge label={copy.paymentPromiseBadge} tone="warn" />
                        ) : null}
                        {hit.overdue ? <Badge label={copy.overdueBadge} tone="danger" /> : null}
                        {hit.isDraft ? <Badge label={copy.draftBadge} tone="warn" /> : null}
                      </View>
                      <Text style={[styles.cardTitle, { color: palette.text }]}>
                        {hit.meetingTitle}
                      </Text>
                      <Text numberOfLines={3} style={[styles.body, { color: palette.text }]}>
                        {hit.text}
                      </Text>
                      {hit.isPaymentPromise && hit.promiseDates.length > 0 ? (
                        <Text style={[styles.meta, { color: palette.warning }]}>
                          {`${copy.promiseDatePrefix} ${hit.promiseDates.join(', ')}`}
                        </Text>
                      ) : null}
                      {hit.dueLabel ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {`${copy.duePrefix} ${hit.dueLabel}`}
                        </Text>
                      ) : null}
                      {metaLine !== '' ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>{metaLine}</Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>
        ) : (
          <Banner tone="info">
            <Body tone="muted">{copy.idleHint}</Body>
          </Banner>
        )}
      </ScrollView>
    </Modal>
  );
}
