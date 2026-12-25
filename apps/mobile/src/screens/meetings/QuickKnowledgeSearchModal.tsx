// SPDX-License-Identifier: AGPL-3.0-only
// Quick Cross-Meeting Instant Search modal for Mobile Meetings (#12576, Initiative 4K-3 #12970):
// Instant offline search on keystroke (zero network calls) across cached meetings, tenant-scoped
// moments/highlights cache, and active offline live recording notes; explicit Submit-Only bounded
// online search across Decisions (25), Open Actions (25), Transcript Quotes (20), Highlight Reel (30),
// and recorder rough notes (up to 10 meetings); Hermes-safe Vietnamese <Text> highlighting, 5+1
// marker chips, source tabs, offline fallback banner, and 1-tap jump to audio timestamp.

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
import { isMfaRequired, isStepUpRequired } from '@ludy/client';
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
import { isAuthBlockingError, readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadDecisionRegister,
  loadMeetingNotes,
  loadOpenActionItems,
  searchMeetingTranscripts,
} from './actions.ts';
import type { CachedMeetingsSnapshot } from './cache.ts';
import {
  cleanMobileKnowledgeQuery,
  getMobileHubSmartViewsCopy,
} from './hub-smart-views-model.ts';
import {
  buildCachedMomentItemsFromNotes,
  buildCachedMomentItemsFromReel,
  buildHighlightedSnippetSpans,
  buildOnlineInstantHits,
  filterInstantSearchHits,
  getMobileInstantSearchCopy,
  INSTANT_SEARCH_ONLINE_ACTIONS_LIMIT,
  INSTANT_SEARCH_ONLINE_DECISIONS_LIMIT,
  INSTANT_SEARCH_ONLINE_NOTES_MEETINGS_LIMIT,
  INSTANT_SEARCH_ONLINE_QUOTES_LIMIT,
  INSTANT_SEARCH_ONLINE_REEL_LIMIT,
  mergeInstantSearchHits,
  MOBILE_MARKER_FILTER_CHIPS,
  MOBILE_SEARCH_SOURCE_TABS,
  searchOfflineInstantHits,
  summarizeInstantSearchHits,
  type MobileInstantSearchHit,
  type MobileMarkerFilterChip,
  type MobileSearchSourceTab,
  type OnlineRecorderNoteSource,
  type OnlineReelSearchItem,
} from './instant-search-model.ts';
import {
  getDefaultLiveRecordingNotesOfflineStore,
  type PersistedLiveRecordingNotes,
} from './live-notes-offline-store.ts';
import {
  formatTranscriptClock,
  isLikelyNetworkError,
  isMeetingsModuleUnavailableError,
  MEETING_SEARCH_MAX,
  MEETING_SEARCH_MIN,
  type MeetingListItem,
} from './model.ts';
import {
  getRegisteredMomentsSearchCache,
  type CachedMomentsSearchSnapshot,
} from './moments-search-cache.ts';

interface ServerReelItemShape {
  highlightId: string;
  meetingId: string;
  meetingTitle: string;
  meetingStartedAt?: string | null;
  heldAt?: string | null;
  startSeconds: number;
  clipEndSeconds?: number | null;
  quote?: string | null;
  speakerLabel?: string | null;
  captionSegments?: {
    startSeconds: number;
    endSeconds: number;
    speakerLabel: string | null;
    text: string;
  }[];
  mine?: boolean;
}

type ListReelFn = (input: {
  mineOnly: boolean;
  limit: number;
}) => Promise<{ items: ServerReelItemShape[] }>;

export interface QuickKnowledgeSearchModalProps {
  visible: boolean;
  serverUrl: string;
  orgId?: string | null;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  isBlocked: boolean;
  meetings: readonly MeetingListItem[];
  cachedSnapshot: CachedMeetingsSnapshot | null;
  onClose: () => void;
  onOpenMeeting: (
    meetingId: string,
    segmentId?: string | null,
    searchQuery?: string | null,
    seekSeconds?: number | null,
  ) => void;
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
    orgId = null,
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
  const instantCopy = getMobileInstantSearchCopy(locale);
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const momentsCache = getRegisteredMomentsSearchCache();

  const [query, setQuery] = useState('');
  const [activeMarkerFilter, setActiveMarkerFilter] = useState<MobileMarkerFilterChip>('all');
  const [activeSourceTab, setActiveSourceTab] = useState<MobileSearchSourceTab>('all');
  const [onlineSubmittedQuery, setOnlineSubmittedQuery] = useState('');
  const [onlineHits, setOnlineHits] = useState<MobileInstantSearchHit[]>([]);
  const [onlineLoading, setOnlineLoading] = useState(false);
  const [partialErrorSources, setPartialErrorSources] = useState<string[]>([]);
  const [networkFallbackActive, setNetworkFallbackActive] = useState(false);
  const [tooShortHint, setTooShortHint] = useState(false);
  const [momentsSnapshot, setMomentsSnapshot] = useState<CachedMomentsSearchSnapshot | null>(null);
  const [liveNotesDraft, setLiveNotesDraft] = useState<PersistedLiveRecordingNotes | null>(null);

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

  const clearSearchQueryState = () => {
    requestSeqRef.current += 1;
    onlineLoadingRef.current = false;
    setQuery('');
    setActiveMarkerFilter('all');
    setActiveSourceTab('all');
    setOnlineSubmittedQuery('');
    setOnlineHits([]);
    setOnlineLoading(false);
    setPartialErrorSources([]);
    setNetworkFallbackActive(false);
    setTooShortHint(false);
  };

  const resetModalState = () => {
    clearSearchQueryState();
    setMomentsSnapshot(null);
    setLiveNotesDraft(null);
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

  // Hydrate tenant-scoped offline moments cache and active live recording notes (zero network calls).
  useEffect(() => {
    if (!visible || role === 'viewer' || isBlocked || !sessionMatchesTenant || !userId) {
      return;
    }
    let cancelled = false;
    const expectedScope = scopeKey;
    const startMeetingsEpoch = readCacheEpoch();
    const startMomentsEpoch = momentsCache ? momentsCache.epoch() : 0;

    if (momentsCache) {
      void momentsCache
        .load(serverUrl, orgSlug, userId)
        .then((snap) => {
          if (
            !cancelled &&
            mountedRef.current &&
            visibleRef.current &&
            scopeRef.current === expectedScope &&
            readCacheEpoch() === startMeetingsEpoch &&
            momentsCache.epoch() === startMomentsEpoch
          ) {
            setMomentsSnapshot(snap);
          }
        })
        .catch(() => {
          if (!cancelled && mountedRef.current && scopeRef.current === expectedScope) {
            setMomentsSnapshot(null);
          }
        });
    }

    if (typeof orgId === 'string' && orgId.trim().length > 0) {
      const liveStore = getDefaultLiveRecordingNotesOfflineStore();
      const startLiveEpoch = liveStore.epoch();
      void liveStore
        .load({ serverUrl, orgId, userId })
        .then((draft) => {
          if (
            !cancelled &&
            mountedRef.current &&
            visibleRef.current &&
            scopeRef.current === expectedScope &&
            readCacheEpoch() === startMeetingsEpoch &&
            liveStore.epoch() === startLiveEpoch
          ) {
            setLiveNotesDraft(draft);
          }
        })
        .catch(() => {
          if (!cancelled && mountedRef.current && scopeRef.current === expectedScope) {
            setLiveNotesDraft(null);
          }
        });
    } else {
      setLiveNotesDraft(null);
    }

    return () => {
      cancelled = true;
    };
  }, [
    visible,
    role,
    isBlocked,
    sessionMatchesTenant,
    scopeKey,
    serverUrl,
    orgId,
    orgSlug,
    userId,
    momentsCache,
  ]);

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
    return searchOfflineInstantHits({
      query: cleanedQuery,
      meetings,
      cachedSnapshot,
      momentsSnapshot,
      liveNotesDraft,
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
    momentsSnapshot,
    liveNotesDraft,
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
    () => mergeInstantSearchHits(offlineHits, activeOnlineHits),
    [offlineHits, activeOnlineHits],
  );

  const counts = useMemo(() => summarizeInstantSearchHits(unifiedHits), [unifiedHits]);
  const filteredHits = useMemo(
    () =>
      filterInstantSearchHits(unifiedHits, {
        markerFilter: activeMarkerFilter,
        sourceTab: activeSourceTab,
      }),
    [unifiedHits, activeMarkerFilter, activeSourceTab],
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
      setNetworkFallbackActive(false);
    }
    if (nextCleaned === '') {
      setOnlineSubmittedQuery('');
      setOnlineHits([]);
      setActiveMarkerFilter('all');
      setActiveSourceTab('all');
      setNetworkFallbackActive(false);
    }
  }

  function handleClear() {
    clearSearchQueryState();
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
    const startMomentsEpoch = momentsCache ? momentsCache.epoch() : 0;
    setOnlineLoading(true);
    setPartialErrorSources([]);
    setNetworkFallbackActive(false);

    const deps = {
      client,
      isOffline: isReadOnly,
      onKernelError: (err: unknown) => {
        if (!isResponseStillValid(activeScope, startEpoch, seq)) return;
        void session.reportKernelError(err);
      },
    };

    const listReelFn = (
      client as unknown as { meetings?: { highlight?: { listReel?: ListReelFn } } }
    )?.meetings?.highlight?.listReel;
    const hasNotesGet =
      typeof (
        client as unknown as { meetings?: { results?: { notesGet?: unknown } } }
      )?.meetings?.results?.notesGet === 'function';

    const recorderCandidates = hasNotesGet && userId
      ? meetings
          .filter((m) => m.recorderUserId === userId)
          .slice(0, INSTANT_SEARCH_ONLINE_NOTES_MEETINGS_LIMIT)
      : [];

    const loadReelSafe = async (): Promise<
      | { ok: true; items: OnlineReelSearchItem[] }
      | { ok: false; skip: boolean; reason: 'auth' | 'module-disabled' | 'network' | 'error' }
    > => {
      if (typeof listReelFn !== 'function') {
        return { ok: true, items: [] };
      }
      try {
        const res = await listReelFn({
          mineOnly: false,
          limit: INSTANT_SEARCH_ONLINE_REEL_LIMIT,
        });
        const items: OnlineReelSearchItem[] = Array.isArray(res?.items)
          ? res.items.slice(0, INSTANT_SEARCH_ONLINE_REEL_LIMIT)
          : [];
        return { ok: true, items };
      } catch (err) {
        if (isStepUpRequired(err) || isMfaRequired(err)) {
          deps.onKernelError(err);
          return { ok: false, skip: false, reason: 'error' };
        }
        if (isAuthBlockingError(err)) {
          deps.onKernelError(err);
          return { ok: false, skip: false, reason: 'auth' };
        }
        if (isMeetingsModuleUnavailableError(err)) {
          return { ok: false, skip: false, reason: 'module-disabled' };
        }
        const { code, status } = readErrorCodeAndStatus(err);
        if (code === 'NOT_FOUND' || status === 404) {
          return { ok: true, items: [] };
        }
        if (isLikelyNetworkError(err)) {
          return { ok: false, skip: false, reason: 'network' };
        }
        return { ok: false, skip: false, reason: 'error' };
      }
    };

    const loadRecorderNotesSafe = async (): Promise<{
      notes: OnlineRecorderNoteSource[];
      anyNetworkError: boolean;
      anyOtherError: boolean;
      revokedReason: 'auth' | 'module-disabled' | null;
    }> => {
      if (recorderCandidates.length === 0) {
        return { notes: [], anyNetworkError: false, anyOtherError: false, revokedReason: null };
      }
      const settled = await Promise.all(
        recorderCandidates.map(async (m) => {
          const outcome = await loadMeetingNotes(deps, {
            meetingId: m.id,
            isRecorder: true,
            role,
          });
          return { meeting: m, outcome };
        }),
      );
      const notes: OnlineRecorderNoteSource[] = [];
      let anyNetworkError = false;
      let anyOtherError = false;
      for (const { meeting: m, outcome } of settled) {
        if (!outcome.ok) {
          if (outcome.reason === 'auth' || outcome.reason === 'module-disabled') {
            return { notes: [], anyNetworkError: false, anyOtherError: false, revokedReason: outcome.reason };
          }
          if (outcome.reason === 'network' || outcome.reason === 'offline') {
            anyNetworkError = true;
          } else if (outcome.reason !== 'not-found') {
            anyOtherError = true;
          }
          continue;
        }
        notes.push({
          meetingId: m.id,
          meetingTitle: m.title,
          heldAt: m.startedAt ?? m.createdAt ?? '',
          body: outcome.value.body,
        });
      }
      return { notes, anyNetworkError, anyOtherError, revokedReason: null };
    };

    try {
      const [decisionsOutcome, actionsOutcome, quotesOutcome, reelOutcome, notesOutcome] =
        await Promise.all([
          loadDecisionRegister(deps, {
            role,
            q,
            limit: INSTANT_SEARCH_ONLINE_DECISIONS_LIMIT,
          }),
          loadOpenActionItems(deps, {
            role,
            q,
            limit: INSTANT_SEARCH_ONLINE_ACTIONS_LIMIT,
            includeChart: false,
          }),
          searchMeetingTranscripts(deps, {
            role,
            q,
            limit: INSTANT_SEARCH_ONLINE_QUOTES_LIMIT,
          }),
          loadReelSafe(),
          loadRecorderNotesSafe(),
        ]);

      if (!isResponseStillValid(activeScope, startEpoch, seq)) {
        return;
      }

      const coreOutcomes = [decisionsOutcome, actionsOutcome, quotesOutcome] as const;
      for (const outcome of coreOutcomes) {
        if (!outcome.ok && (outcome.reason === 'module-disabled' || outcome.reason === 'auth')) {
          resetModalState();
          onScopeRevoked?.(outcome.reason);
          emitCloseOnce();
          return;
        }
      }
      if (!reelOutcome.ok && (reelOutcome.reason === 'module-disabled' || reelOutcome.reason === 'auth')) {
        resetModalState();
        onScopeRevoked?.(reelOutcome.reason);
        emitCloseOnce();
        return;
      }
      if (notesOutcome.revokedReason) {
        resetModalState();
        onScopeRevoked?.(notesOutcome.revokedReason);
        emitCloseOnce();
        return;
      }

      const failedSources: string[] = [];
      let hitNetworkFailure = false;
      if (!decisionsOutcome.ok) {
        failedSources.push(copy.sourceNames.decisions);
        if (decisionsOutcome.reason === 'network' || decisionsOutcome.reason === 'offline') {
          hitNetworkFailure = true;
        }
      }
      if (!actionsOutcome.ok) {
        failedSources.push(copy.sourceNames.actions);
        if (actionsOutcome.reason === 'network' || actionsOutcome.reason === 'offline') {
          hitNetworkFailure = true;
        }
      }
      if (!quotesOutcome.ok) {
        failedSources.push(copy.sourceNames.quotes);
        if (quotesOutcome.reason === 'network' || quotesOutcome.reason === 'offline') {
          hitNetworkFailure = true;
        }
      }
      if (!reelOutcome.ok && !reelOutcome.skip) {
        failedSources.push(instantCopy.reelSourceName);
        if (reelOutcome.reason === 'network') {
          hitNetworkFailure = true;
        }
      }
      if (notesOutcome.anyNetworkError || notesOutcome.anyOtherError) {
        failedSources.push(instantCopy.notesSourceName);
        if (notesOutcome.anyNetworkError) {
          hitNetworkFailure = true;
        }
      }

      const nextOnlineHits = buildOnlineInstantHits(
        {
          decisions: decisionsOutcome.ok ? decisionsOutcome.value.rows : [],
          actions: actionsOutcome.ok ? actionsOutcome.value.result.rows : [],
          quotes: quotesOutcome.ok ? quotesOutcome.value.hits : [],
          reelItems: reelOutcome.ok ? reelOutcome.items : [],
          recorderNotes: notesOutcome.notes,
        },
        q,
        locale,
      );

      setOnlineHits(nextOnlineHits);
      setOnlineSubmittedQuery(q);
      setPartialErrorSources(failedSources);
      setNetworkFallbackActive(hitNetworkFailure);

      // Persist newly fetched highlights & recorder markers into tenant-scoped cache while valid.
      if (momentsCache && userId) {
        const nowMs = Date.now();
        const isStillActive = () =>
          isResponseStillValid(activeScope, startEpoch, seq) &&
          momentsCache.epoch() === startMomentsEpoch;

        if (reelOutcome.ok && reelOutcome.items.length > 0) {
          const cachedReel = buildCachedMomentItemsFromReel(reelOutcome.items, nowMs);
          if (cachedReel.length > 0) {
            void momentsCache
              .upsertReelHighlights({
                serverUrl,
                orgSlug,
                userId,
                savedAt: nowMs,
                items: cachedReel,
                expectedEpoch: startMomentsEpoch,
                isSessionStillActive: isStillActive,
              })
              .then((saved) => {
                if (saved && isStillActive()) setMomentsSnapshot(saved);
              })
              .catch(() => undefined);
          }
        }
        for (const noteSrc of notesOutcome.notes) {
          const cachedMarkers = buildCachedMomentItemsFromNotes({
            meetingId: noteSrc.meetingId,
            meetingTitle: noteSrc.meetingTitle,
            heldAt: noteSrc.heldAt,
            notesBody: noteSrc.body,
            cachedAt: nowMs,
          });
          void momentsCache
            .upsertMeetingMarkers({
              serverUrl,
              orgSlug,
              userId,
              savedAt: nowMs,
              meetingId: noteSrc.meetingId,
              meetingTitle: noteSrc.meetingTitle,
              heldAt: noteSrc.heldAt,
              items: cachedMarkers,
              expectedEpoch: startMomentsEpoch,
              isSessionStillActive: isStillActive,
            })
            .then((saved) => {
              if (saved && isStillActive()) setMomentsSnapshot(saved);
            })
            .catch(() => undefined);
        }
      }
    } catch (err) {
      if (isResponseStillValid(activeScope, startEpoch, seq)) {
        setPartialErrorSources([
          copy.sourceNames.decisions,
          copy.sourceNames.actions,
          copy.sourceNames.quotes,
        ]);
        setNetworkFallbackActive(true);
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

  function handleSelectHit(hit: MobileInstantSearchHit) {
    if (hit.isLiveRecording || !hit.meetingId) return;
    onClose();
    onOpenMeeting(hit.meetingId, hit.segmentId, cleanedQuery || null, hit.startSeconds);
  }

  const canSubmitOnline =
    !isReadOnly &&
    isSessionMatchingTenant({ serverUrl, orgSlug, userId, requireWritable: true });

  const showOfflineBanner = isReadOnly || networkFallbackActive;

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
          <SecondaryButton
            label={copy.closeLabel}
            accessibilityLabel={copy.closeLabel}
            onPress={onClose}
          />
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
              minHeight: 48,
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
              accessibilityLabel={onlineLoading ? copy.submitOnlineBusy : copy.submitOnlineLabel}
              busy={onlineLoading}
              disabled={onlineLoading || cleanedQuery === ''}
              onPress={() => void handleSubmitOnlineSearch()}
            />
          ) : null}
          {query.length > 0 ? (
            <SecondaryButton
              label={copy.clearLabel}
              accessibilityLabel={copy.clearLabel}
              onPress={handleClear}
            />
          ) : null}
        </View>

        {showOfflineBanner ? (
          <Banner tone="warn" accessibilityRole="alert">
            <Body tone="warning">{instantCopy.offlineBannerTitle}</Body>
            {isReadOnly ? <Body tone="warning">{copy.offlineOnlyNotice}</Body> : null}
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
            <Text style={[styles.meta, { color: palette.muted }]}>
              {instantCopy.sourceSectionLabel}
            </Text>
            <View style={styles.actionsRow}>
              {MOBILE_SEARCH_SOURCE_TABS.map((tab) => {
                const label = `${instantCopy.sourceTabs[tab]} (${counts.sources[tab]})`;
                return (
                  <ChoiceChip
                    key={`source:${tab}`}
                    label={label}
                    accessibilityRole="tab"
                    accessibilityLabel={label}
                    selected={activeSourceTab === tab}
                    onPress={() => setActiveSourceTab(tab)}
                  />
                );
              })}
            </View>

            <Text style={[styles.meta, { color: palette.muted }]}>
              {instantCopy.markerSectionLabel}
            </Text>
            <View style={styles.actionsRow}>
              {MOBILE_MARKER_FILTER_CHIPS.map((chip) => {
                const label = `${instantCopy.markerChips[chip]} (${counts.markers[chip]})`;
                return (
                  <ChoiceChip
                    key={`marker:${chip}`}
                    label={label}
                    accessibilityLabel={label}
                    selected={activeMarkerFilter === chip}
                    onPress={() => setActiveMarkerFilter(chip)}
                  />
                );
              })}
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
                  label={instantCopy.resetFiltersLabel}
                  accessibilityLabel={instantCopy.resetFiltersLabel}
                  onPress={() => {
                    setActiveMarkerFilter('all');
                    setActiveSourceTab('all');
                  }}
                />
              </View>
            ) : (
              <View style={{ gap: 10 }}>
                {filteredHits.map((hit) => {
                  const primaryBadgeLabel = hit.markerCategory
                    ? instantCopy.momentBadges[hit.markerCategory]
                    : instantCopy.sourceBadges[hit.sourceKind];
                  const clockLabel =
                    hit.startSeconds !== null ? formatTranscriptClock(hit.startSeconds) : null;
                  const heldLabel = hit.heldAt ? formatDateTimeShort(hit.heldAt, locale) : '';
                  const metaLine = [heldLabel, hit.speakerOrOwner].filter(Boolean).join(' · ');
                  const spans = buildHighlightedSnippetSpans(
                    hit.snippet || hit.text,
                    cleanedQuery,
                  );
                  const canOpen = !hit.isLiveRecording && hit.meetingId.length > 0;
                  const a11yText = clockLabel
                    ? `${copy.hitOpenA11y(primaryBadgeLabel, hit.meetingTitle, hit.text)} (${instantCopy.jumpAtClockA11y(clockLabel)})`
                    : copy.hitOpenA11y(primaryBadgeLabel, hit.meetingTitle, hit.text);
                  return (
                    <Pressable
                      key={hit.key}
                      accessibilityRole="button"
                      accessibilityLabel={a11yText}
                      accessibilityState={{ disabled: !canOpen }}
                      disabled={!canOpen}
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
                        <Badge label={primaryBadgeLabel} tone="info" />
                        <Badge
                          label={
                            hit.origin === 'online'
                              ? instantCopy.onlineSourceBadge
                              : instantCopy.savedOnDeviceBadge
                          }
                          tone={hit.origin === 'online' ? 'success' : 'info'}
                        />
                        {clockLabel ? <Badge label={`[${clockLabel}]`} tone="info" /> : null}
                        {hit.isLiveRecording ? (
                          <Badge label={instantCopy.liveRecordingBadge} tone="warn" />
                        ) : null}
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
                        {spans.map((span, idx) => (
                          <Text
                            key={`${hit.key}:span:${idx}`}
                            style={
                              span.matched
                                ? {
                                    backgroundColor: palette.warningBg,
                                    color: palette.text,
                                    fontWeight: '700',
                                  }
                                : undefined
                            }
                          >
                            {span.text}
                          </Text>
                        ))}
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
