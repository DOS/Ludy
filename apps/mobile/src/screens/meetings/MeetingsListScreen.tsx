// SPDX-License-Identifier: AGPL-3.0-only
// Mobile meetings list screen: keyset-paginated meetings list, debounced title search, tenant-scoped offline cache, and drill-down to MeetingDetailScreen (issue #4889, Slice 3a).

import { type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  Share,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { SessionState } from '../../auth/session.ts';
import { normalizeServerUrl } from '../../config.ts';
import { externalBrowser } from '../../platform/browser.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import {
  activeRecordingStore,
  clientFor,
  meetingRecordingController,
  meetingRecordingQueueStore,
  meetingsCache,
  SERVER_POLICY,
  session,
  t,
} from '../../runtime.ts';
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
import { buildWebUrl, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import { fetchDeploymentAiEnabled, isValidUuid, type OrgRole } from '../conversations/model.ts';
import {
  acceptOpenActionItem,
  listMeetings,
  loadAgendaPrep,
  loadMeetingsTodayFacts,
  loadOpenActionItems,
  loadUpcomingAgenda,
  searchMeetingTranscripts,
  type LoadedAgendaPrep,
  type LoadedOpenActionItems,
  type LoadedUpcomingAgenda,
  type MeetingActionFailureReason,
} from './actions.ts';
import { evictMeetingFromSnapshot, type CachedMeetingsSnapshot } from './cache.ts';
import { DecisionsView } from './DecisionsView.tsx';
import { MeetingDetailScreen } from './MeetingDetailScreen.tsx';
import { MeetingInsightsView } from './MeetingInsightsView.tsx';
import {
  buildMeetingsListWebPath,
  buildRecordPrefillFromAgendaEvent,
  canRunTranscriptSearch,
  canShowDecisionsSubTabView,
  canShowDigestSubTabView,
  canShowInsightsSubTabView,
  canUsePersonalMeetingSettings,
  clearRevokedMeetingsQueries,
  countDistinctSearchMeetings,
  countSearchHitsByStage,
  createMeetingSearchDebouncer,
  filterActiveUpcomingAgendaEvents,
  filterSearchHitsByStage,
  formatMeetingDateTime,
  formatMeetingDuration,
  formatSearchHitQuotePlainText,
  formatTodayEventTimeRange,
  formatTranscriptClock,
  groupSearchHitsByMeeting,
  MEETING_SEARCH_DEBOUNCE_MS,
  MEETING_SEARCH_HITS_MAX,
  MEETING_SEARCH_MAX,
  MEETING_SEARCH_MIN,
  MEETING_SEARCH_PAGE_LIMIT,
  MEETINGS_PAGE_LIMIT,
  OPEN_ACTIONS_PAGE_LIMIT,
  meetingStatusLabelKey,
  meetingVisibilityLabelKey,
  mergeMeetingPages,
  mergeSearchHitPages,
  nextMeetingCursor,
  nextTranscriptSearchOffset,
  nextUpcomingExpiryDelayMs,
  normalizeMeetingSearchQuery,
  resolveMeetingsListAccessState,
  safeAgendaJoinUrl,
  safeMeetingErrorKey,
  splitMatchedSnippetParts,
  type MeetingListItem,
  type MeetingSearchHit,
  type MeetingSearchResult,
  type MeetingSearchStageFilter,
  type MeetingsListSubTab,
  type MeetingsTodayFacts,
  type OpenActionItemRow,
  type RecordMeetingPrefill,
  type UpcomingAgendaEvent,
} from './model.ts';
import { canViewMeetingHighlights } from './highlights.ts';
import {
  buildMobileDailyRitual,
  getMobileDailyRitualCopy,
  vietnamDayOfMs,
} from './daily-ritual-model.ts';
import {
  buildMobileMeetingListRows,
  computeMobileSmartChipCounts,
  filterMeetingsByMobileSmartChip,
  getMobileHubSmartViewsCopy,
  MOBILE_MEETING_GROUP_MODES,
  MOBILE_MEETING_SMART_CHIPS,
  type MobileMeetingGroupBy,
  type MobileMeetingListRow,
  type MobileMeetingSmartChip,
} from './hub-smart-views-model.ts';
import { MeetingsOrgAdminModal } from './MeetingsOrgAdminModal.tsx';
import { MeetingsPersonalSettingsModal } from './MeetingsPersonalSettingsModal.tsx';
import { HighlightReelModal } from './HighlightReelModal.tsx';
import { QuickKnowledgeSearchModal } from './QuickKnowledgeSearchModal.tsx';
import { reelText } from './i18n-reel-export.ts';
import { canManageOrgMeetingsAdmin } from './slice3y-model.ts';
import { OpenActionsView } from './OpenActionsView.tsx';
import { PreMeetingBriefSheet } from './PreMeetingBriefSheet.tsx';
import { PreMeetingPrepCard } from './PreMeetingPrepCard.tsx';
import { RecordMeetingScreen } from './RecordMeetingScreen.tsx';
import type { MeetingRecordingScope } from './recording-queue.ts';
import { TodayMeetingsHubCard } from './TodayMeetingsHubCard.tsx';
import {
  toggleMobileActionTaskStatus,
  type ToggleMobileActionTaskStatusFailureReason,
} from './today-checklist-actions.ts';
import {
  getRegisteredTodayChecklistCache,
  type CachedTodayChecklistSnapshot,
} from './today-checklist-cache.ts';
import { getRegisteredMomentsSearchCache } from './moments-search-cache.ts';
import {
  buildTodayChecklistMeetings,
  getTodayChecklistCopy,
  mergeRetainedCompletedRows,
  nextOptimisticTaskStatusMap,
  reconcileOptimisticCompletedAfterFetch,
  resolveChecklistMinePreviewRows,
  revertOptimisticTaskStatusMap,
  type AcceptedTaskRecord,
  type MobileActionTaskToggleStatus,
  type OptimisticTaskStatusMap,
  type RetainedCompletedRowsMap,
  type TodayChecklistQuickFilter,
} from './today-checklist-model.ts';
import { TodayActionChecklistCard } from './TodayActionChecklistCard.tsx';
import { copyOrShareQuoteText } from './transcript-search.ts';
import { UpcomingMeetingsCard } from './UpcomingMeetingsCard.tsx';
import { WeeklyDigestView } from './WeeklyDigestView.tsx';

interface MeetingsListScreenProps {
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  orgName: string;
  role: OrgRole;
  userId: string | null;
  locale: Locale;
  canSwitchOrg: boolean;
  onSwitchOrg: () => void;
  onOpenApprovals?: () => void;
  isActiveTab?: boolean;
  isReadOnly?: boolean;
  initialMeetingId?: string | null;
  onInitialMeetingConsumed?: () => void;
}

interface MeetingsCursor {
  afterStartedAt: string;
  afterId: string;
}

type MeetingsSubTab = MeetingsListSubTab;

/** Fail-closed user binding: session must be bound to the exact non-empty userId (#11112). */
export function isStrictlyBoundUser(bound: unknown, userId: unknown): boolean {
  return (
    typeof userId === 'string' &&
    userId.trim().length > 0 &&
    typeof bound === 'string' &&
    bound === userId
  );
}

/** Fail-closed tenant-session binding check for MeetingsListScreen (#11112). */
export function isMeetingsListSessionBound(input: {
  sessionState: SessionState;
  boundUserId: string | null;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
}): boolean {
  return (
    typeof input.serverUrl === 'string' &&
    input.serverUrl.trim().length > 0 &&
    typeof input.orgSlug === 'string' &&
    input.orgSlug.trim().length > 0 &&
    input.sessionState.status === 'active' &&
    !input.sessionState.readOnly &&
    input.sessionState.serverUrl === input.serverUrl &&
    input.sessionState.orgSlug === input.orgSlug &&
    isStrictlyBoundUser(input.boundUserId, input.userId)
  );
}

function safeRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.max(1, Math.ceil(value));
}

function isWhitespaceCodeUnit(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20 ||
    code === 0x85 ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function isInvisibleOrControlCodeUnit(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x034f ||
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  );
}

function isInvisibleSurrogatePair(high: number, low: number): boolean {
  if (high === 0xdb40) {
    return (low >= 0xdc00 && low <= 0xdc7f) || (low >= 0xdd00 && low <= 0xddef);
  }
  if (high === 0xd834) {
    return low >= 0xdd73 && low <= 0xdd7a;
  }
  if (high === 0xd804) {
    return low === 0xdcbd || low === 0xdccd;
  }
  return high === 0xd82f && low >= 0xdca0 && low <= 0xdca3;
}

function isCombiningMarkCodeUnit(code: number): boolean {
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe20 && code <= 0xfe2f)
  );
}

/**
 * Hermes-safe NFC/diacritic/invisible-character folding for offline meeting title search (#11112).
 * Uses explicit UTF-16 code-unit checks (zero Unicode property-escape regexes) so React Native
 * Hermes stays 100% compatible while matching Vietnamese diacritics, NFD/NFC inputs, and `đ`/`Đ`.
 */
export function foldMeetingTitleForOfflineSearch(value: string): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  let scrubbed = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (!isInvisibleSurrogatePair(code, next)) {
          scrubbed += value.slice(i, i + 2);
        }
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (isWhitespaceCodeUnit(code)) {
      scrubbed += ' ';
      continue;
    }
    if (isInvisibleOrControlCodeUnit(code)) {
      continue;
    }
    scrubbed += value.charAt(i);
  }

  const decomposed = scrubbed.normalize('NFD');
  let folded = '';
  let prevSpace = true;
  for (let i = 0; i < decomposed.length; i += 1) {
    const code = decomposed.charCodeAt(i);
    if (isCombiningMarkCodeUnit(code)) continue;
    if (code === 0x20) {
      if (!prevSpace) {
        folded += ' ';
        prevSpace = true;
      }
      continue;
    }
    prevSpace = false;
    if (code === 0x0111 || code === 0x0110) {
      folded += 'd';
    } else {
      folded += decomposed.charAt(i);
    }
  }
  return folded.trim().toLowerCase();
}

export function matchesOfflineMeetingTitle(title: string, query: string): boolean {
  const foldedQuery = foldMeetingTitleForOfflineSearch(query);
  if (foldedQuery.length === 0) return false;
  return foldMeetingTitleForOfflineSearch(title).includes(foldedQuery);
}

function extractMeetingListRowKey(row: MobileMeetingListRow | MeetingListItem): string {
  return 'kind' in row ? row.key : row.id;
}

function RowSeparator() {
  return <View style={{ height: 12 }} />;
}

export function MeetingsListScreen(props: MeetingsListScreenProps) {
  const {
    serverUrl,
    orgId: liveOrgId,
    orgSlug,
    orgName,
    role,
    userId,
    locale,
    canSwitchOrg,
    onSwitchOrg,
    onOpenApprovals,
    isActiveTab = true,
    isReadOnly = false,
    initialMeetingId,
    onInitialMeetingConsumed,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const todayChecklistCache = getRegisteredTodayChecklistCache();
  const momentsSearchCache = getRegisteredMomentsSearchCache();
  const todayChecklistCopy = useMemo(() => getTodayChecklistCopy(locale), [locale]);
  const sharePort = useMemo<SharePort>(
    () =>
      createSharePort({
        openShareSheet: (content) => Share.share(content),
      }),
    [],
  );

  const activeRecording = useSyncExternalStore(activeRecordingStore.subscribe, activeRecordingStore.get);
  const isRecordingActive = activeRecording !== null;
  const [rawQuery, setRawQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [recordingOpen, setRecordingOpen] = useState(() =>
    activeRecordingStore.matchesScope({ serverUrl, orgSlug, userId }),
  );
  const [recordPrefill, setRecordPrefill] = useState<RecordMeetingPrefill | null>(null);
  const [resolvedOrgId, setResolvedOrgId] = useState<string | null>(liveOrgId);
  const [pendingUploadCount, setPendingUploadCount] = useState(0);
  const [pendingAgendaIds, setPendingAgendaIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedMeetingId, setSelectedMeetingId] = useState<string | null>(() =>
    isValidUuid(initialMeetingId) ? initialMeetingId : null,
  );
  const [selectedMeetingSummary, setSelectedMeetingSummary] = useState<MeetingListItem | null>(null);
  const [selectedSegmentId, setSelectedSegmentId] = useState<string | null>(null);
  const [selectedSearchQuery, setSelectedSearchQuery] = useState<string | null>(null);
  const [selectedSeekSeconds, setSelectedSeekSeconds] = useState<number | null>(null);
  const [cachedSnapshot, setCachedSnapshot] = useState<CachedMeetingsSnapshot | null>(null);
  const [cacheLoaded, setCacheLoaded] = useState(false);
  const [cachedTodayChecklist, setCachedTodayChecklist] =
    useState<CachedTodayChecklistSnapshot | null>(null);
  const [checklistOptimisticStatus, setChecklistOptimisticStatus] =
    useState<OptimisticTaskStatusMap>({});
  const [checklistRetainedCompleted, setChecklistRetainedCompleted] =
    useState<RetainedCompletedRowsMap>({});
  const [checklistAcceptedMap, setChecklistAcceptedMap] = useState<
    Readonly<Record<string, AcceptedTaskRecord | boolean>>
  >({});
  const [checklistBusyItemId, setChecklistBusyItemId] = useState<string | null>(null);
  const [checklistBusyMode, setChecklistBusyMode] = useState<'toggle' | 'accept' | null>(null);
  const [checklistQuickFilter, setChecklistQuickFilter] =
    useState<TodayChecklistQuickFilter>('all');
  const [joiningChecklistAgendaId, setJoiningChecklistAgendaId] = useState<string | null>(null);
  const [checklistFeedbackByItem, setChecklistFeedbackByItem] = useState<
    Readonly<Record<string, { tone: 'info' | 'danger'; text: string }>>
  >({});
  const [checklistBannerFeedback, setChecklistBannerFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [openingWeb, setOpeningWeb] = useState(false);
  const [webFeedback, setWebFeedback] = useState<string | null>(null);
  const [personalSettingsOpen, setPersonalSettingsOpen] = useState(false);
  const [orgAdminOpen, setOrgAdminOpen] = useState(false);
  const [reelOpen, setReelOpen] = useState(false);
  const [knowledgeSearchOpen, setKnowledgeSearchOpen] = useState(false);
  const [smartChip, setSmartChip] = useState<MobileMeetingSmartChip>('all');
  const [groupBy, setGroupBy] = useState<MobileMeetingGroupBy>('none');
  const [briefSheetEvent, setBriefSheetEvent] = useState<UpcomingAgendaEvent | null>(null);
  const [subTab, setSubTab] = useState<MeetingsSubTab>('meetings');
  const [openActionsTotal, setOpenActionsTotal] = useState<number | null>(null);
  const [childRevocationReason, setChildRevocationReason] = useState<'module-disabled' | 'auth' | null>(null);
  const [agendaClockMs, setAgendaClockMs] = useState(() => Date.now());
  const [searchStageFilter, setSearchStageFilter] = useState<MeetingSearchStageFilter>('all');
  const [searchGroupedByMeeting, setSearchGroupedByMeeting] = useState(false);
  const [copyingQuoteSegmentId, setCopyingQuoteSegmentId] = useState<string | null>(null);
  const [searchQuoteFeedback, setSearchQuoteFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);
  const [, setSessionBindingTick] = useState(0);

  const mountedRef = useRef(true);
  const openWebSeqRef = useRef(0);
  const openingWebRef = useRef(false);
  const quoteShareSeqRef = useRef(0);
  const copyingQuoteRef = useRef(false);
  const checklistActionSeqRef = useRef(0);
  const checklistActionBusyRef = useRef(false);
  const checklistConfirmedDroppedRef = useRef<ReadonlySet<string>>(new Set());
  const checklistLastToggleAtMsRef = useRef(0);
  const joinChecklistSeqRef = useRef(0);
  const joiningChecklistRef = useRef(false);
  const scopeRef = useRef(`${serverUrl}:${orgSlug}:${userId ?? ''}`);
  scopeRef.current = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const prevScopeRef = useRef<string | null>(null);
  const consumedInitialMeetingRef = useRef<string | null>(null);
  const debouncerRef = useRef(createMeetingSearchDebouncer(MEETING_SEARCH_DEBOUNCE_MS));
  const uploadedQueueIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    const debouncer = debouncerRef.current;
    return () => {
      mountedRef.current = false;
      openWebSeqRef.current += 1;
      openingWebRef.current = false;
      quoteShareSeqRef.current += 1;
      copyingQuoteRef.current = false;
      checklistActionSeqRef.current += 1;
      checklistActionBusyRef.current = false;
      joinChecklistSeqRef.current += 1;
      joiningChecklistRef.current = false;
      debouncer.cancel();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const nextScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
    const scopeChanged = prevScopeRef.current !== null && prevScopeRef.current !== nextScope;
    prevScopeRef.current = nextScope;
    scopeRef.current = nextScope;
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
    if (scopeChanged) {
      setSelectedMeetingId(null);
      setSelectedMeetingSummary(null);
    }
    setSelectedSegmentId(null);
    setSelectedSearchQuery(null);
    setSelectedSeekSeconds(null);
    setRecordingOpen(activeRecordingStore.matchesScope({ serverUrl, orgSlug, userId }));
    setRecordPrefill(null);
    setPendingAgendaIds(new Set());
    uploadedQueueIdsRef.current.clear();
    setAgendaClockMs(Date.now());
    setCachedSnapshot(null);
    setCacheLoaded(false);
    setCachedTodayChecklist(null);
    checklistActionSeqRef.current += 1;
    checklistActionBusyRef.current = false;
    checklistConfirmedDroppedRef.current = new Set();
    joinChecklistSeqRef.current += 1;
    joiningChecklistRef.current = false;
    setChecklistOptimisticStatus({});
    setChecklistRetainedCompleted({});
    setChecklistAcceptedMap({});
    setChecklistBusyItemId(null);
    setChecklistBusyMode(null);
    setChecklistQuickFilter('all');
    setJoiningChecklistAgendaId(null);
    setChecklistFeedbackByItem({});
    setChecklistBannerFeedback(null);
    openWebSeqRef.current += 1;
    openingWebRef.current = false;
    setOpeningWeb(false);
    setWebFeedback(null);
    setPersonalSettingsOpen(false);
    setOrgAdminOpen(false);
    setReelOpen(false);
    setKnowledgeSearchOpen(false);
    setSmartChip('all');
    setGroupBy('none');
    setBriefSheetEvent(null);
    setSubTab('meetings');
    setOpenActionsTotal(null);
    setChildRevocationReason(null);
    quoteShareSeqRef.current += 1;
    copyingQuoteRef.current = false;
    setSearchStageFilter('all');
    setSearchGroupedByMeeting(false);
    setCopyingQuoteSegmentId(null);
    setSearchQuoteFeedback(null);

    if (!userId) {
      setCacheLoaded(true);
      return () => {
        cancelled = true;
      };
    }

    void meetingsCache
      .load(serverUrl, orgSlug, userId)
      .then((snap) => {
        if (!cancelled && mountedRef.current && scopeRef.current === nextScope) {
          setCachedSnapshot(snap);
          setCacheLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled && mountedRef.current && scopeRef.current === nextScope) {
          setCachedSnapshot(null);
          setCacheLoaded(true);
        }
      });

    if (todayChecklistCache && role !== 'viewer') {
      const checklistStartEpoch = todayChecklistCache.epoch();
      void todayChecklistCache
        .load(serverUrl, orgSlug, userId)
        .then((snap) => {
          if (
            !cancelled &&
            mountedRef.current &&
            scopeRef.current === nextScope &&
            todayChecklistCache.epoch() === checklistStartEpoch
          ) {
            setCachedTodayChecklist(snap);
          }
        })
        .catch(() => {
          if (!cancelled && mountedRef.current && scopeRef.current === nextScope) {
            setCachedTodayChecklist(null);
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [serverUrl, orgSlug, userId]);

  useEffect(() => {
    if (!isValidUuid(initialMeetingId)) {
      consumedInitialMeetingRef.current = null;
      return;
    }
    if (consumedInitialMeetingRef.current === initialMeetingId) {
      return;
    }
    consumedInitialMeetingRef.current = initialMeetingId;
    setRecordingOpen(false);
    setRecordPrefill(null);
    setSelectedMeetingId(initialMeetingId);
    setSelectedMeetingSummary(null);
    setSelectedSegmentId(null);
    setSelectedSearchQuery(null);
    setSelectedSeekSeconds(null);
    onInitialMeetingConsumed?.();
  }, [initialMeetingId, onInitialMeetingConsumed]);

  useEffect(() => {
    if (typeof session.subscribe !== 'function') return;
    return session.subscribe(() => {
      if (mountedRef.current) {
        const st = session.state();
        if (st.status !== 'active') {
          setBriefSheetEvent(null);
          setKnowledgeSearchOpen(false);
          setCachedTodayChecklist(null);
        } else if (
          st.serverUrl !== serverUrl ||
          st.orgSlug !== orgSlug ||
          !isStrictlyBoundUser(session.boundUserId(), userId)
        ) {
          setKnowledgeSearchOpen(false);
          setCachedTodayChecklist(null);
        }
        setSessionBindingTick((n) => n + 1);
      }
    });
  }, [serverUrl, orgSlug, userId]);

  useEffect(() => {
    let cancelled = false;
    if (liveOrgId && userId) {
      setResolvedOrgId(liveOrgId);
      void meetingRecordingQueueStore
        .rememberVerifiedOrgId(
          { serverUrl, orgId: liveOrgId, orgSlug, userId },
          { expectedEpoch: meetingRecordingQueueStore.epoch() },
        )
        .catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }
    if (!userId) {
      setResolvedOrgId(null);
      return () => {
        cancelled = true;
      };
    }
    void meetingRecordingQueueStore
      .resolveVerifiedOrgId(serverUrl, orgSlug, userId)
      .then((found) => {
        if (!cancelled) setResolvedOrgId(found);
      })
      .catch(() => {
        if (!cancelled) setResolvedOrgId(null);
      });
    return () => {
      cancelled = true;
    };
  }, [liveOrgId, serverUrl, orgSlug, userId]);

  const recordingScope = useMemo<MeetingRecordingScope | null>(
    () => (resolvedOrgId && userId ? { serverUrl, orgId: resolvedOrgId, orgSlug, userId } : null),
    [serverUrl, resolvedOrgId, orgSlug, userId],
  );

  const handleRecordingUploaded = useCallback(() => {
    if (!userId) return;
    void Promise.all([
      qc.invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug, userId ?? ''] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'today', serverUrl, orgSlug, userId ?? ''] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'agenda', serverUrl, orgSlug, userId ?? ''] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug, userId ?? ''] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug, userId ?? ''] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'digest', serverUrl, orgSlug, userId ?? ''] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'tracker-week', serverUrl, orgSlug, userId ?? ''] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'load-week', serverUrl, orgSlug, userId ?? ''] }),
    ]);
  }, [qc, serverUrl, orgSlug, userId]);

  useEffect(() => {
    if (!recordingScope) {
      setPendingUploadCount(0);
      setPendingAgendaIds(new Set());
      uploadedQueueIdsRef.current.clear();
      return;
    }
    let cancelled = false;
    let initialized = false;
    const expectedScope = `${recordingScope.serverUrl}:${recordingScope.orgSlug}:${recordingScope.userId}`;
    uploadedQueueIdsRef.current.clear();
    const syncCount = () => {
      const startEpoch = meetingsCache.epoch();
      void meetingRecordingController
        .load(recordingScope)
        .then((items) => {
          if (cancelled || !mountedRef.current || scopeRef.current !== expectedScope) return;
          const pending = items.filter((i) => i.status !== 'uploaded').length;
          setPendingUploadCount(pending);
          const queuedAgenda = new Set<string>();
          let sawNewUpload = false;
          for (const item of items) {
            if ((item.status === 'queued' || item.status === 'uploading') && item.agendaId) {
              queuedAgenda.add(item.agendaId.toLowerCase());
            }
            if (item.status === 'uploaded') {
              if (!initialized) {
                uploadedQueueIdsRef.current.add(item.id);
              } else if (!uploadedQueueIdsRef.current.has(item.id)) {
                uploadedQueueIdsRef.current.add(item.id);
                sawNewUpload = true;
              }
            }
          }
          initialized = true;
          setPendingAgendaIds(queuedAgenda);
          if (sawNewUpload && meetingsCache.epoch() === startEpoch) handleRecordingUploaded();
        })
        .catch(() => {
          if (cancelled || !mountedRef.current || scopeRef.current !== expectedScope) return;
          setPendingUploadCount(0);
          setPendingAgendaIds(new Set());
        });
    };
    syncCount();
    const unsub = meetingRecordingController.subscribe(syncCount);
    if (isActiveTab && !isReadOnly) {
      void Promise.resolve(
        meetingRecordingController.drain(recordingScope, { isOffline: isReadOnly, isReadOnly }),
      ).catch(() => undefined);
    }
    return () => {
      cancelled = true;
      unsub();
    };
  }, [recordingScope, isActiveTab, isReadOnly, handleRecordingUploaded]);

  function isSessionBoundToScope(): boolean {
    return isMeetingsListSessionBound({
      sessionState: session.state(),
      boundUserId: session.boundUserId(),
      serverUrl,
      orgSlug,
      userId,
    });
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      meetingsCache.epoch() === startEpoch &&
      isSessionBoundToScope()
    );
  }

  function createFencedKernelErrorReporter(
    activeScope: string,
    startEpoch: number,
    signal: AbortSignal,
  ) {
    return (err: unknown) => {
      if (signal.aborted) return;
      if (!isSameTenantEpoch(activeScope, startEpoch)) return;
      void session.reportKernelError(err);
    };
  }

  const sessionBound = isSessionBoundToScope();

  function handleQueryChange(next: string) {
    setRawQuery(next);
    const activeScope = scopeRef.current;
    debouncerRef.current.schedule(next, (normalized) => {
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      setDebouncedQuery(normalizeMeetingSearchQuery(normalized));
    });
  }

  function handleClearQuery() {
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
    setSearchStageFilter('all');
    setSearchQuoteFeedback(null);
  }

  useEffect(() => {
    setSearchStageFilter('all');
    setSearchQuoteFeedback(null);
  }, [debouncedQuery]);

  const aiEnabledQuery = useQuery<boolean>({
    queryKey: ['server-config-ai', serverUrl],
    queryFn: () => fetchDeploymentAiEnabled(serverUrl, { forceRefresh: true }),
    enabled: !isReadOnly && isActiveTab,
    staleTime: 60_000,
  });
  const aiEnabled = !isReadOnly && aiEnabledQuery.data === true;

  const listQueryKey = useMemo(
    () => ['meetings', 'list', serverUrl, orgSlug, userId ?? '', debouncedQuery] as const,
    [serverUrl, orgSlug, userId, debouncedQuery],
  );

  const meetingsQuery = useInfiniteQuery<
    MeetingListItem[],
    Error & { reason?: MeetingActionFailureReason },
    InfiniteData<MeetingListItem[]>,
    typeof listQueryKey,
    MeetingsCursor | undefined
  >({
    queryKey: listQueryKey,
    initialPageParam: undefined,
    queryFn: async ({ pageParam, signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await listMeetings(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, signal),
        },
        {
          search: debouncedQuery,
          ...(pageParam ? { afterStartedAt: pageParam.afterStartedAt, afterId: pageParam.afterId } : {}),
          limit: MEETINGS_PAGE_LIMIT,
        },
      );

      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        const isScopeRevocation =
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          (!pageParam && outcome.reason === 'not-found');
        if (isScopeRevocation) {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          if (todayChecklistCache) {
            void todayChecklistCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          }
          clearRevokedMeetingsQueries(qc, {
            serverUrl,
            orgSlug,
            preserveQueryKey: listQueryKey,
          });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedSnapshot(null);
            setCachedTodayChecklist(null);
            setOpenActionsTotal(null);
          }
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }

      if (!pageParam && debouncedQuery === '' && userId) {
        void meetingsCache
          .upsertList({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            items: outcome.value,
            expectedEpoch: startEpoch,
            signal,
            isSessionStillActive: () => isSessionBoundToScope(),
          })
          .then((saved) => {
            if (saved && isSameTenantEpoch(activeScope, startEpoch)) {
              setCachedSnapshot(saved);
            }
          })
          .catch(() => undefined);
      }

      return outcome.value;
    },
    getNextPageParam: (lastPage) => {
      if (lastPage.length < MEETINGS_PAGE_LIMIT) return undefined;
      return nextMeetingCursor(lastPage) ?? undefined;
    },
    enabled: !isReadOnly && isActiveTab && cacheLoaded && sessionBound && childRevocationReason === null,
    retry: false,
    staleTime: 15_000,
  });

  const errorReason = meetingsQuery.isError ? (meetingsQuery.error.reason ?? null) : null;
  const listScopeBlocked =
    errorReason === 'module-disabled' || errorReason === 'auth' || childRevocationReason !== null;
  const canUsePersonalSettings = canUsePersonalMeetingSettings({ role });
  const canManageOrgAdmin = canManageOrgMeetingsAdmin({ role });

  const todayQueryKey = useMemo(
    () => ['meetings', 'today', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  const todayQuery = useQuery<MeetingsTodayFacts, Error & { reason?: MeetingActionFailureReason }>({
    queryKey: todayQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const checklistStartEpoch = todayChecklistCache?.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingsTodayFacts(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, signal),
        },
        { role },
      );

      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          if (todayChecklistCache) {
            void todayChecklistCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          }
          clearRevokedMeetingsQueries(qc, {
            serverUrl,
            orgSlug,
          });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedSnapshot(null);
            setCachedTodayChecklist(null);
            setOpenActionsTotal(null);
            setChildRevocationReason(outcome.reason);
          }
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }
      if (userId && todayChecklistCache) {
        void todayChecklistCache
          .upsertToday({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            today: outcome.value,
            ...(checklistStartEpoch !== undefined ? { expectedEpoch: checklistStartEpoch } : {}),
            signal,
            isSessionStillActive: () => isSessionBoundToScope(),
          })
          .then((saved) => {
            if (saved && isSameTenantEpoch(activeScope, startEpoch)) {
              setCachedTodayChecklist(saved);
            }
          })
          .catch(() => undefined);
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && subTab === 'meetings' && canUsePersonalSettings && !listScopeBlocked && sessionBound,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const openActionsPreviewQueryKey = useMemo(
    () => ['meetings', 'open-actions', serverUrl, orgSlug, userId ?? '', 'checklist-preview'] as const,
    [serverUrl, orgSlug, userId],
  );

  const openActionsPreviewQuery = useQuery<
    LoadedOpenActionItems,
    Error & { reason?: MeetingActionFailureReason }
  >({
    queryKey: openActionsPreviewQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const checklistStartEpoch = todayChecklistCache?.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadOpenActionItems(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, signal),
        },
        {
          role,
          limit: OPEN_ACTIONS_PAGE_LIMIT,
        },
      );

      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          if (todayChecklistCache) {
            void todayChecklistCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          }
          clearRevokedMeetingsQueries(qc, {
            serverUrl,
            orgSlug,
          });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedSnapshot(null);
            setCachedTodayChecklist(null);
            setOpenActionsTotal(null);
            setChildRevocationReason(outcome.reason);
          }
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }

      if (isSameTenantEpoch(activeScope, startEpoch)) {
        setOpenActionsTotal(outcome.value.result.totalOpen);
      }

      if (userId && todayChecklistCache) {
        void todayChecklistCache
          .upsertOpenActions({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            rows: outcome.value.result.rows,
            totalOpen: outcome.value.result.totalOpen,
            overdueCount: outcome.value.result.overdueCount,
            ...(checklistStartEpoch !== undefined ? { expectedEpoch: checklistStartEpoch } : {}),
            signal,
            isSessionStillActive: () => isSessionBoundToScope(),
          })
          .then((saved) => {
            if (saved && isSameTenantEpoch(activeScope, startEpoch)) {
              setCachedTodayChecklist(saved);
            }
          })
          .catch(() => undefined);
      }

      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && subTab === 'meetings' && role !== 'viewer' && !listScopeBlocked && sessionBound,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    return () => {
      qc.removeQueries({ queryKey: openActionsPreviewQueryKey, exact: true });
    };
  }, [qc, openActionsPreviewQueryKey]);

  useEffect(() => {
    if (isReadOnly || listScopeBlocked) {
      qc.removeQueries({ queryKey: openActionsPreviewQueryKey, exact: true });
    }
  }, [qc, openActionsPreviewQueryKey, isReadOnly, listScopeBlocked]);

  const openActionsHasMore = openActionsPreviewQuery?.data?.result?.hasMore === true;
  const openActionsMinePreviewQueryKey = useMemo(
    () =>
      ['meetings', 'open-actions', serverUrl, orgSlug, userId ?? '', 'checklist-preview-mine'] as const,
    [serverUrl, orgSlug, userId],
  );
  const openActionsMinePreviewQuery = useQuery<
    LoadedOpenActionItems,
    Error & { reason?: MeetingActionFailureReason }
  >({
    queryKey: openActionsMinePreviewQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadOpenActionItems(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, signal),
        },
        {
          role,
          ownerScope: 'mine',
          limit: OPEN_ACTIONS_PAGE_LIMIT,
        },
      );
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          if (todayChecklistCache) {
            void todayChecklistCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          }
          clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedSnapshot(null);
            setCachedTodayChecklist(null);
            setOpenActionsTotal(null);
            setChildRevocationReason(outcome.reason);
          }
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled:
      !isReadOnly &&
      isActiveTab &&
      subTab === 'meetings' &&
      role !== 'viewer' &&
      !listScopeBlocked &&
      sessionBound &&
      checklistQuickFilter === 'mine' &&
      openActionsHasMore,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    return () => {
      qc.removeQueries({ queryKey: openActionsMinePreviewQueryKey, exact: true });
    };
  }, [qc, openActionsMinePreviewQueryKey]);

  useEffect(() => {
    if (isReadOnly || listScopeBlocked || !openActionsHasMore) {
      qc.removeQueries({ queryKey: openActionsMinePreviewQueryKey, exact: true });
    }
  }, [qc, openActionsMinePreviewQueryKey, isReadOnly, listScopeBlocked, openActionsHasMore]);

  const fetchedChecklistPreviewRows = openActionsPreviewQuery?.data?.result?.rows ?? null;
  const fetchedChecklistPreviewUpdatedAt = openActionsPreviewQuery?.dataUpdatedAt ?? 0;
  const fetchedChecklistPreviewIsFetching = openActionsPreviewQuery?.isFetching === true;
  useEffect(() => {
    if (!fetchedChecklistPreviewRows || fetchedChecklistPreviewIsFetching) return;
    if (fetchedChecklistPreviewUpdatedAt < checklistLastToggleAtMsRef.current) return;
    const reconciled = reconcileOptimisticCompletedAfterFetch({
      optimisticMap: checklistOptimisticStatus,
      retainedMap: checklistRetainedCompleted,
      confirmedDroppedIds: checklistConfirmedDroppedRef.current,
      fetchedRows: fetchedChecklistPreviewRows,
    });
    if (!reconciled.changed) return;
    checklistConfirmedDroppedRef.current = reconciled.confirmedDroppedIds;
    if (reconciled.optimisticMap !== checklistOptimisticStatus) {
      setChecklistOptimisticStatus(reconciled.optimisticMap);
    }
    if (reconciled.retainedMap !== checklistRetainedCompleted) {
      setChecklistRetainedCompleted(reconciled.retainedMap);
    }
  }, [
    fetchedChecklistPreviewRows,
    fetchedChecklistPreviewUpdatedAt,
    fetchedChecklistPreviewIsFetching,
    checklistOptimisticStatus,
    checklistRetainedCompleted,
  ]);

  useEffect(() => {
    return () => {
      qc.removeQueries({ queryKey: todayQueryKey, exact: true });
    };
  }, [qc, todayQueryKey]);

  useEffect(() => {
    if (isReadOnly || listScopeBlocked) {
      qc.removeQueries({ queryKey: todayQueryKey, exact: true });
    }
  }, [qc, todayQueryKey, isReadOnly, listScopeBlocked]);

  const upcomingAgendaQueryKey = useMemo(
    () => ['meetings', 'agenda', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  const upcomingAgendaQuery = useQuery<LoadedUpcomingAgenda, Error & { reason?: MeetingActionFailureReason }>({
    queryKey: upcomingAgendaQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadUpcomingAgenda(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, signal),
        },
        { role },
      );

      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          clearRevokedMeetingsQueries(qc, {
            serverUrl,
            orgSlug,
          });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedSnapshot(null);
            setOpenActionsTotal(null);
            setChildRevocationReason(outcome.reason);
          }
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && subTab === 'meetings' && !listScopeBlocked && sessionBound,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    return () => {
      qc.removeQueries({ queryKey: upcomingAgendaQueryKey, exact: true });
    };
  }, [qc, upcomingAgendaQueryKey]);

  useEffect(() => {
    if (isReadOnly || listScopeBlocked) {
      qc.removeQueries({ queryKey: upcomingAgendaQueryKey, exact: true });
    }
  }, [qc, upcomingAgendaQueryKey, isReadOnly, listScopeBlocked]);

  useEffect(() => {
    if (
      upcomingAgendaQuery.isSuccess ||
      (isActiveTab &&
        subTab === 'meetings' &&
        debouncedQuery === '' &&
        !recordingOpen &&
        !selectedMeetingId)
    ) {
      setAgendaClockMs(Date.now());
    }
  }, [
    upcomingAgendaQuery.isSuccess,
    upcomingAgendaQuery.dataUpdatedAt,
    isActiveTab,
    subTab,
    debouncedQuery,
    recordingOpen,
    selectedMeetingId,
  ]);

  const upcomingEventsForExpiry = useMemo(
    () =>
      !isReadOnly &&
      !listScopeBlocked &&
      isActiveTab &&
      subTab === 'meetings' &&
      debouncedQuery === '' &&
      !recordingOpen &&
      !selectedMeetingId &&
      upcomingAgendaQuery.isSuccess &&
      upcomingAgendaQuery.data.enabled
        ? filterActiveUpcomingAgendaEvents(upcomingAgendaQuery.data.events, agendaClockMs)
        : [],
    [
      isReadOnly,
      listScopeBlocked,
      isActiveTab,
      subTab,
      debouncedQuery,
      recordingOpen,
      selectedMeetingId,
      upcomingAgendaQuery.isSuccess,
      upcomingAgendaQuery.data,
      agendaClockMs,
    ],
  );

  useEffect(() => {
    if (upcomingEventsForExpiry.length === 0) return;
    const delayMs = nextUpcomingExpiryDelayMs(upcomingEventsForExpiry, Date.now());
    if (delayMs === null) return;
    const timer = setTimeout(() => {
      setAgendaClockMs(Date.now());
    }, delayMs);
    return () => clearTimeout(timer);
  }, [upcomingEventsForExpiry]);

  const hasLiveDailyRitualAgenda =
    !isReadOnly &&
    !listScopeBlocked &&
    isActiveTab &&
    subTab === 'meetings' &&
    debouncedQuery === '' &&
    !recordingOpen &&
    !selectedMeetingId &&
    ((todayQuery.data?.enabled === true && todayQuery.data.items.length > 0) ||
      upcomingEventsForExpiry.length > 0);

  const dailyRitualVnDayRef = useRef<string>(vietnamDayOfMs(Date.now()));
  const todayRefetchRef = useRef(todayQuery.refetch);
  todayRefetchRef.current = todayQuery.refetch;
  const upcomingRefetchRef = useRef(upcomingAgendaQuery.refetch);
  upcomingRefetchRef.current = upcomingAgendaQuery.refetch;

  useEffect(() => {
    if (!hasLiveDailyRitualAgenda) return;
    const checkDayRollover = (nextMs: number) => {
      const nextDay = vietnamDayOfMs(nextMs);
      if (nextDay !== dailyRitualVnDayRef.current) {
        dailyRitualVnDayRef.current = nextDay;
        setAgendaClockMs(nextMs);
        void upcomingRefetchRef.current();
        if (canUsePersonalSettings) {
          void todayRefetchRef.current();
        }
      }
    };
    checkDayRollover(Date.now());
    const timer = setInterval(() => {
      const nextMs = Date.now();
      setAgendaClockMs(nextMs);
      checkDayRollover(nextMs);
    }, 30_000);
    return () => clearInterval(timer);
  }, [hasLiveDailyRitualAgenda, canUsePersonalSettings]);

  // Keep offline Today checklist clock & midnight rollover fresh without making network calls.
  const hasOfflineChecklistView =
    isReadOnly &&
    !listScopeBlocked &&
    isActiveTab &&
    subTab === 'meetings' &&
    debouncedQuery === '' &&
    !recordingOpen &&
    !selectedMeetingId &&
    cachedTodayChecklist !== null;

  useEffect(() => {
    if (!hasOfflineChecklistView) return;
    let cancelled = false;
    const expectedScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
    const tickOfflineClock = () => {
      const nextMs = Date.now();
      setAgendaClockMs(nextMs);
      const nextDay = vietnamDayOfMs(nextMs);
      if (nextDay !== dailyRitualVnDayRef.current) {
        dailyRitualVnDayRef.current = nextDay;
        if (todayChecklistCache && userId && role !== 'viewer') {
          const checklistStartEpoch = todayChecklistCache.epoch();
          void todayChecklistCache
            .load(serverUrl, orgSlug, userId, { now: nextMs })
            .then((snap) => {
              if (
                !cancelled &&
                mountedRef.current &&
                scopeRef.current === expectedScope &&
                todayChecklistCache.epoch() === checklistStartEpoch
              ) {
                setCachedTodayChecklist(snap);
              }
            })
            .catch(() => undefined);
        }
      }
    };
    tickOfflineClock();
    const timer = setInterval(tickOfflineClock, 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [hasOfflineChecklistView, todayChecklistCache, serverUrl, orgSlug, userId, role]);

  const prepQueryKey = useMemo(
    () => ['meetings', 'prep', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  const prepQuery = useQuery<LoadedAgendaPrep, Error & { reason?: MeetingActionFailureReason }>({
    queryKey: prepQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadAgendaPrep(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, signal),
        },
        { role },
      );

      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          clearRevokedMeetingsQueries(qc, {
            serverUrl,
            orgSlug,
          });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedSnapshot(null);
            setOpenActionsTotal(null);
            setChildRevocationReason(outcome.reason);
          }
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled: !isReadOnly && isActiveTab && subTab === 'meetings' && role !== 'viewer' && !listScopeBlocked && sessionBound,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    return () => {
      qc.removeQueries({ queryKey: prepQueryKey, exact: true });
    };
  }, [qc, prepQueryKey]);

  useEffect(() => {
    if (isReadOnly || listScopeBlocked) {
      qc.removeQueries({ queryKey: prepQueryKey, exact: true });
    }
  }, [qc, prepQueryKey, isReadOnly, listScopeBlocked]);

  const transcriptSearchQueryKey = useMemo(
    () => ['meetings', 'transcript-search', serverUrl, orgSlug, userId ?? '', debouncedQuery] as const,
    [serverUrl, orgSlug, userId, debouncedQuery],
  );
  const transcriptSearchEnabled =
    !isReadOnly &&
    isActiveTab &&
    subTab === 'meetings' &&
    cacheLoaded &&
    role !== 'viewer' &&
    !listScopeBlocked &&
    sessionBound &&
    canRunTranscriptSearch(debouncedQuery);

  // `meetings.search` is an audited read; keep staleTime at 30s and refetchOnWindowFocus disabled.
  const transcriptSearchQuery = useInfiniteQuery<
    MeetingSearchResult,
    Error & { reason?: MeetingActionFailureReason; retryAfterSeconds?: number | null },
    InfiniteData<MeetingSearchResult>,
    typeof transcriptSearchQueryKey,
    number
  >({
    queryKey: transcriptSearchQueryKey,
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
      const requestedQuery = debouncedQuery;
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await searchMeetingTranscripts(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: createFencedKernelErrorReporter(activeScope, startEpoch, signal),
        },
        {
          q: requestedQuery,
          role,
          limit: MEETING_SEARCH_PAGE_LIMIT,
          offset: pageParam,
        },
      );

      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          clearRevokedMeetingsQueries(qc, {
            serverUrl,
            orgSlug,
            preserveQueryKey: transcriptSearchQueryKey,
          });
          if (mountedRef.current && scopeRef.current === activeScope) {
            setCachedSnapshot(null);
            setOpenActionsTotal(null);
            setChildRevocationReason(outcome.reason);
          }
        }
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }

      return outcome.value;
    },
    getNextPageParam: (lastPage, allPages) => {
      const currentOffset = allPages
        .slice(0, -1)
        .reduce((sum, page) => sum + page.hits.length, 0);
      return nextTranscriptSearchOffset(currentOffset, lastPage);
    },
    enabled: transcriptSearchEnabled,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  async function handleOpenWeb() {
    if (openingWebRef.current) return;
    const url = buildWebUrl(serverUrl, orgSlug, buildMeetingsListWebPath(), SERVER_POLICY);
    const allowedOrigin = normalizeServerUrl(serverUrl);
    if (!url || !allowedOrigin) {
      setWebFeedback(t('approvals.outcome.webError'));
      return;
    }

    openingWebRef.current = true;
    const seq = ++openWebSeqRef.current;
    const activeScope = scopeRef.current;
    setOpeningWeb(true);
    setWebFeedback(null);
    try {
      let ok = false;
      try {
        ok = await externalBrowser.openWeb(url, allowedOrigin);
      } catch {
        ok = false;
      }
      if (!mountedRef.current || scopeRef.current !== activeScope || openWebSeqRef.current !== seq) {
        return;
      }
      if (!ok) setWebFeedback(t('approvals.outcome.webError'));
    } finally {
      if (openWebSeqRef.current === seq) {
        openingWebRef.current = false;
      }
      if (mountedRef.current && scopeRef.current === activeScope && openWebSeqRef.current === seq) {
        setOpeningWeb(false);
      }
    }
  }

  function handleOpenMeetingById(targetMeetingId: string) {
    const matched = displayedItems.find((item) => item.id === targetMeetingId) ?? null;
    setSelectedMeetingSummary(matched);
    setSelectedSegmentId(null);
    setSelectedSearchQuery(null);
    setSelectedSeekSeconds(null);
    setSelectedMeetingId(targetMeetingId);
  }

  function handleOpenSearchHit(hit: MeetingSearchHit) {
    const matched = displayedItems.find((item) => item.id === hit.meetingId) ?? null;
    setSelectedMeetingSummary(matched);
    setSelectedSegmentId(hit.segmentId);
    setSelectedSearchQuery(debouncedQuery || null);
    setSelectedSeekSeconds(null);
    setSelectedMeetingId(hit.meetingId);
  }

  function handleOpenKnowledgeHit(
    targetMeetingId: string,
    targetSegmentId?: string | null,
    targetSearchQuery?: string | null,
    targetSeekSeconds?: number | null,
  ) {
    if (!isValidUuid(targetMeetingId)) return;
    const targetLower = targetMeetingId.toLowerCase();
    const matched =
      displayedItems.find((item) => item.id.toLowerCase() === targetLower) ??
      cachedSnapshot?.meetings.find((item) => item.id.toLowerCase() === targetLower) ??
      null;
    setSelectedMeetingSummary(matched);
    setSelectedSegmentId(
      targetSegmentId && isValidUuid(targetSegmentId) ? targetSegmentId : null,
    );
    setSelectedSearchQuery(
      targetSearchQuery && targetSearchQuery.trim() !== '' ? targetSearchQuery.trim() : null,
    );
    setSelectedSeekSeconds(
      typeof targetSeekSeconds === 'number' &&
        Number.isFinite(targetSeekSeconds) &&
        targetSeekSeconds >= 0
        ? targetSeekSeconds
        : null,
    );
    setSelectedMeetingId(matched?.id ?? targetMeetingId);
  }

  async function handleCopySearchQuote(hit: MeetingSearchHit) {
    if (copyingQuoteRef.current || copyingQuoteSegmentId !== null) return;
    const quoteText = formatSearchHitQuotePlainText(hit);
    if (quoteText === '') return;

    copyingQuoteRef.current = true;
    const seq = ++quoteShareSeqRef.current;
    const activeScope = scopeRef.current;
    setCopyingQuoteSegmentId(hit.segmentId);
    setSearchQuoteFeedback(null);
    try {
      let outcome: Awaited<ReturnType<typeof copyOrShareQuoteText>> = 'unavailable';
      try {
        outcome = await copyOrShareQuoteText(
          quoteText,
          sharePort,
          t('meetings.search.copyQuote'),
        );
      } catch {
        outcome = 'unavailable';
      }
      if (!mountedRef.current || scopeRef.current !== activeScope || quoteShareSeqRef.current !== seq) {
        return;
      }
      if (outcome === 'copied') {
        setSearchQuoteFeedback({ tone: 'info', text: t('meetings.search.quoteCopied') });
      } else if (outcome === 'shared') {
        setSearchQuoteFeedback({ tone: 'info', text: t('meetings.search.quoteShared') });
      } else if (outcome === 'unavailable') {
        setSearchQuoteFeedback({ tone: 'danger', text: t('meetings.search.quoteUnavailable') });
      }
    } finally {
      if (quoteShareSeqRef.current === seq) {
        copyingQuoteRef.current = false;
      }
      if (mountedRef.current && scopeRef.current === activeScope && quoteShareSeqRef.current === seq) {
        setCopyingQuoteSegmentId(null);
      }
    }
  }

  const searchErrorReason = transcriptSearchQuery.isError ? (transcriptSearchQuery.error?.reason ?? null) : null;
  const searchRetryAfterSeconds = transcriptSearchQuery.isError
    ? safeRetryAfterSeconds(transcriptSearchQuery.error?.retryAfterSeconds)
    : null;
  const access = resolveMeetingsListAccessState({
    meetingsErrorReason: errorReason,
    searchErrorReason,
    childRevocationReason,
    isReadOnly,
    role,
    subTab,
  });
  const { isModuleDisabled, isForbidden, isBlocked, isOffline, searchIsOffline } = access;

  useEffect(() => {
    if (isBlocked) {
      if (todayChecklistCache) {
        void todayChecklistCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
      }
      if (momentsSearchCache) {
        void momentsSearchCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
      }
      setCachedTodayChecklist(null);
      checklistActionSeqRef.current += 1;
      checklistActionBusyRef.current = false;
      checklistConfirmedDroppedRef.current = new Set();
      joinChecklistSeqRef.current += 1;
      joiningChecklistRef.current = false;
      setChecklistOptimisticStatus({});
      setChecklistRetainedCompleted({});
      setChecklistAcceptedMap({});
      setChecklistBusyItemId(null);
      setChecklistBusyMode(null);
      setJoiningChecklistAgendaId(null);
      setChecklistFeedbackByItem({});
      setChecklistBannerFeedback(null);
      setOpenActionsTotal(null);
      setPersonalSettingsOpen(false);
      setOrgAdminOpen(false);
      setKnowledgeSearchOpen(false);
      setBriefSheetEvent(null);
      setSelectedMeetingId(null);
      setSelectedMeetingSummary(null);
      setSelectedSegmentId(null);
      setSelectedSearchQuery(null);
      setSelectedSeekSeconds(null);
    }
  }, [isBlocked, todayChecklistCache, momentsSearchCache, serverUrl, orgSlug, userId]);

  useEffect(() => {
    if (role === 'viewer') {
      setKnowledgeSearchOpen(false);
      setCachedTodayChecklist(null);
      if (todayChecklistCache) {
        void todayChecklistCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
      }
      if (momentsSearchCache) {
        void momentsSearchCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
      }
    }
  }, [role, todayChecklistCache, momentsSearchCache, serverUrl, orgSlug, userId]);

  // Re-hydrate the persisted Today checklist when returning from sub-tabs (e.g. OpenActionsView
  // where items may have been completed or dismissed) or when entering offline mode.
  useEffect(() => {
    if (!todayChecklistCache || !userId || role === 'viewer' || isBlocked) return;
    if (!isActiveTab || subTab !== 'meetings') return;
    let cancelled = false;
    const expectedScope = `${serverUrl}:${orgSlug}:${userId}`;
    const checklistStartEpoch = todayChecklistCache.epoch();
    void todayChecklistCache
      .load(serverUrl, orgSlug, userId)
      .then((snap) => {
        if (
          !cancelled &&
          mountedRef.current &&
          scopeRef.current === expectedScope &&
          todayChecklistCache.epoch() === checklistStartEpoch
        ) {
          setCachedTodayChecklist(snap);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [todayChecklistCache, serverUrl, orgSlug, userId, role, isBlocked, isActiveTab, subTab, isOffline]);

  useEffect(() => {
    if (!userId || !knowledgeSearchOpen) return;
    let cancelled = false;
    const expectedScope = `${serverUrl}:${orgSlug}:${userId}`;
    const startEpoch = meetingsCache.epoch();
    void meetingsCache
      .load(serverUrl, orgSlug, userId)
      .then((snap) => {
        if (
          !cancelled &&
          mountedRef.current &&
          scopeRef.current === expectedScope &&
          meetingsCache.epoch() === startEpoch
        ) {
          setCachedSnapshot(snap);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [knowledgeSearchOpen, serverUrl, orgSlug, userId]);

  function handleRefreshMeetings() {
    setAgendaClockMs(Date.now());
    if (isReadOnly || !isSessionBoundToScope()) return;
    setChildRevocationReason(null);
    if (!checklistActionBusyRef.current) {
      checklistConfirmedDroppedRef.current = new Set();
      setChecklistOptimisticStatus({});
      setChecklistRetainedCompleted({});
    }
    setChecklistFeedbackByItem({});
    setChecklistBannerFeedback(null);
    void meetingsQuery.refetch();
    if (!isReadOnly && !isBlocked) {
      void upcomingAgendaQuery.refetch();
      if (canUsePersonalSettings) {
        void todayQuery.refetch();
      }
    }
    if (role !== 'viewer' && !isBlocked) {
      void prepQuery.refetch();
      void openActionsPreviewQuery?.refetch?.();
      if (checklistQuickFilter === 'mine' && openActionsHasMore) {
        void openActionsMinePreviewQuery?.refetch?.();
      }
    }
    if (transcriptSearchEnabled) {
      void transcriptSearchQuery.refetch();
    }
  }

  async function handleJoinChecklistMeeting(agendaId: string, rawJoinUrl: string) {
    if (isOffline || isBlocked || joiningChecklistRef.current) return;
    const safeUrl = safeAgendaJoinUrl(rawJoinUrl);
    if (!safeUrl) {
      setChecklistBannerFeedback({ tone: 'danger', text: todayChecklistCopy.joinError });
      return;
    }

    joiningChecklistRef.current = true;
    const seq = ++joinChecklistSeqRef.current;
    const activeScope = scopeRef.current;
    setJoiningChecklistAgendaId(agendaId);
    setChecklistBannerFeedback(null);
    try {
      let ok = false;
      try {
        ok = await externalBrowser.openWeb(safeUrl, new URL(safeUrl).origin);
      } catch {
        ok = false;
      }
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        joinChecklistSeqRef.current !== seq
      ) {
        return;
      }
      if (!ok) {
        setChecklistBannerFeedback({ tone: 'danger', text: todayChecklistCopy.joinError });
      }
    } finally {
      if (joinChecklistSeqRef.current === seq) {
        joiningChecklistRef.current = false;
      }
      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        joinChecklistSeqRef.current === seq
      ) {
        setJoiningChecklistAgendaId(null);
      }
    }
  }

  function mapChecklistToggleError(
    reason: ToggleMobileActionTaskStatusFailureReason,
    retryAfterSeconds?: number | null,
  ): string {
    if (reason === 'offline') return todayChecklistCopy.offlineMutationHint;
    if (reason === 'viewer') return todayChecklistCopy.viewerMutationHint;
    if (reason === 'task-hidden') return todayChecklistCopy.taskHiddenError;
    if (reason === 'task-not-found' || reason === 'unassigned') {
      return todayChecklistCopy.taskNotFoundError;
    }
    if (reason === 'rate-limited') {
      const wait = safeRetryAfterSeconds(retryAfterSeconds);
      return wait !== null
        ? t('meetings.detail.error.rateLimitedWait', { seconds: String(wait) })
        : t(safeMeetingErrorKey('rate-limited'));
    }
    if (reason === 'kernel-step-up') return t(safeMeetingErrorKey('kernel-step-up'));
    return todayChecklistCopy.updateFailedError;
  }

  function invalidateChecklistQueries(meetingId: string) {
    if (!userId) return;
    void Promise.all([
      qc.invalidateQueries({ queryKey: ['meetings', 'open-actions', serverUrl, orgSlug, userId] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'today', serverUrl, orgSlug, userId] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug, userId] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'digest', serverUrl, orgSlug, userId] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'detail', serverUrl, orgSlug, userId, meetingId] }),
    ]);
  }

  async function handleToggleChecklistTaskStatus(
    row: OpenActionItemRow,
    nextStatus: MobileActionTaskToggleStatus,
  ) {
    if (isOffline || role === 'viewer' || isBlocked || !isSessionBoundToScope()) return;
    if (checklistActionBusyRef.current) return;

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    const seq = ++checklistActionSeqRef.current;
    const previousOptimistic = Object.prototype.hasOwnProperty.call(checklistOptimisticStatus, row.id)
      ? checklistOptimisticStatus[row.id]
      : undefined;
    const acceptedEntry = Object.prototype.hasOwnProperty.call(checklistAcceptedMap, row.id)
      ? checklistAcceptedMap[row.id]
      : undefined;
    const knownTaskId =
      acceptedEntry && typeof acceptedEntry === 'object' ? acceptedEntry.taskId ?? null : null;
    const rowWithKnownTaskId: OpenActionItemRow & { taskId?: string | null } = knownTaskId
      ? { ...row, assigned: true, taskId: knownTaskId }
      : acceptedEntry
        ? { ...row, assigned: true }
        : row;

    checklistActionBusyRef.current = true;
    setChecklistBusyItemId(row.id);
    setChecklistBusyMode('toggle');
    setChecklistBannerFeedback(null);
    setChecklistFeedbackByItem((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, row.id)) return prev;
      const next = { ...prev };
      delete next[row.id];
      return next;
    });
    setChecklistOptimisticStatus((prev) => nextOptimisticTaskStatusMap(prev, row.id, nextStatus));

    try {
      const outcome = await toggleMobileActionTaskStatus({
        client,
        isOffline,
        role,
        row: rowWithKnownTaskId,
        nextStatus,
        isStillValid: () =>
          checklistActionSeqRef.current === seq && isSameTenantEpoch(activeScope, startEpoch),
        onKernelError: (err) => {
          if (
            checklistActionSeqRef.current === seq &&
            isSameTenantEpoch(activeScope, startEpoch)
          ) {
            void session.reportKernelError(err);
          }
        },
      });

      if (
        checklistActionSeqRef.current !== seq ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        return;
      }

      if (!outcome.ok) {
        setChecklistOptimisticStatus((prev) =>
          revertOptimisticTaskStatusMap(prev, row.id, previousOptimistic),
        );
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          if (todayChecklistCache) {
            void todayChecklistCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          }
          clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
          setCachedSnapshot(null);
          setCachedTodayChecklist(null);
          setOpenActionsTotal(null);
          setChildRevocationReason(outcome.reason);
          return;
        }
        const msg = mapChecklistToggleError(outcome.reason, outcome.retryAfterSeconds);
        setChecklistFeedbackByItem((prev) => ({
          ...prev,
          [row.id]: { tone: 'danger', text: msg },
        }));
        if (
          outcome.reason === 'offline' ||
          outcome.reason === 'rate-limited' ||
          outcome.reason === 'kernel-step-up'
        ) {
          setChecklistBannerFeedback({ tone: 'danger', text: msg });
        }
        return;
      }

      setChecklistOptimisticStatus((prev) => nextOptimisticTaskStatusMap(prev, row.id, nextStatus));
      setChecklistAcceptedMap((prev) => ({
        ...prev,
        [row.id]: { taskId: outcome.taskId },
      }));
      checklistLastToggleAtMsRef.current = Date.now();
      const nextDropped = new Set(checklistConfirmedDroppedRef.current);
      nextDropped.delete(row.id);
      checklistConfirmedDroppedRef.current = nextDropped;
      if (nextStatus === 'done') {
        setChecklistRetainedCompleted((prev) => ({
          ...prev,
          [row.id]: { ...rowWithKnownTaskId, assigned: true, taskId: outcome.taskId },
        }));
        if (userId && todayChecklistCache) {
          const checklistEpoch = todayChecklistCache.epoch();
          void todayChecklistCache
            .removeOpenAction({
              serverUrl,
              orgSlug,
              userId,
              itemId: row.id,
              savedAt: Date.now(),
              expectedEpoch: checklistEpoch,
              isSessionStillActive: () => isSessionBoundToScope(),
            })
            .then((saved) => {
              if (saved && isSameTenantEpoch(activeScope, startEpoch)) {
                setCachedTodayChecklist(saved);
              }
            })
            .catch(() => undefined);
        }
      }
      setChecklistFeedbackByItem((prev) => ({
        ...prev,
        [row.id]: {
          tone: 'info',
          text:
            nextStatus === 'done'
              ? todayChecklistCopy.completedFeedback
              : todayChecklistCopy.reopenedFeedback,
        },
      }));
      invalidateChecklistQueries(row.meetingId);
    } finally {
      if (checklistActionSeqRef.current === seq) {
        checklistActionBusyRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setChecklistBusyItemId(null);
          setChecklistBusyMode(null);
        }
      }
    }
  }

  async function handleAcceptCleanChecklistItem(row: OpenActionItemRow) {
    if (isOffline || role === 'viewer' || isBlocked || !isSessionBoundToScope()) return;
    if (row.assigned || row.taskHidden === true || row.clean !== true) return;
    const singleSeatId =
      Array.isArray(row.positions) &&
      row.positions.length === 1 &&
      typeof row.positions[0]?.id === 'string' &&
      isValidUuid(row.positions[0].id)
        ? row.positions[0].id
        : null;
    if (!singleSeatId) return;
    if (checklistActionBusyRef.current) return;

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    const seq = ++checklistActionSeqRef.current;

    checklistActionBusyRef.current = true;
    setChecklistBusyItemId(row.id);
    setChecklistBusyMode('accept');
    setChecklistBannerFeedback(null);
    setChecklistFeedbackByItem((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, row.id)) return prev;
      const next = { ...prev };
      delete next[row.id];
      return next;
    });

    try {
      const outcome = await acceptOpenActionItem(
        {
          client,
          isOffline,
          onKernelError: (err) => {
            if (
              checklistActionSeqRef.current === seq &&
              isSameTenantEpoch(activeScope, startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          row,
          role,
          confirmed: true,
          positionId: singleSeatId,
        },
      );

      if (
        checklistActionSeqRef.current !== seq ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          if (todayChecklistCache) {
            void todayChecklistCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          }
          clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
          setCachedSnapshot(null);
          setCachedTodayChecklist(null);
          setOpenActionsTotal(null);
          setChildRevocationReason(outcome.reason);
          return;
        }
        const msg =
          outcome.reason === 'rate-limited' && safeRetryAfterSeconds(outcome.retryAfterSeconds) !== null
            ? t('meetings.detail.error.rateLimitedWait', {
                seconds: String(safeRetryAfterSeconds(outcome.retryAfterSeconds)),
              })
            : t(safeMeetingErrorKey(outcome.reason));
        setChecklistFeedbackByItem((prev) => ({
          ...prev,
          [row.id]: { tone: 'danger', text: msg },
        }));
        if (
          outcome.reason === 'already-accepted' ||
          outcome.reason === 'already-dismissed' ||
          outcome.reason === 'stale'
        ) {
          invalidateChecklistQueries(row.meetingId);
        }
        return;
      }

      if (userId && typeof meetingsCache.markActionItemAccepted === 'function') {
        void meetingsCache
          .markActionItemAccepted({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            meetingId: row.meetingId,
            itemId: row.id,
            taskId: outcome.value.taskId,
            expectedEpoch: startEpoch,
          })
          .catch(() => undefined);
      }
      setChecklistAcceptedMap((prev) => ({
        ...prev,
        [row.id]: { taskId: outcome.value.taskId },
      }));
      setChecklistFeedbackByItem((prev) => ({
        ...prev,
        [row.id]: { tone: 'info', text: todayChecklistCopy.createdTaskFeedback },
      }));
      invalidateChecklistQueries(row.meetingId);
    } finally {
      if (checklistActionSeqRef.current === seq) {
        checklistActionBusyRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setChecklistBusyItemId(null);
          setChecklistBusyMode(null);
        }
      }
    }
  }

  const handleInitialPrefillConsumed = useCallback(() => {
    setRecordPrefill(null);
  }, []);

  function handleRecordTodayEvent(event: UpcomingAgendaEvent) {
    if (!canUsePersonalSettings || isReadOnly || isBlocked) return;
    if (activeRecordingStore.get() !== null) return;
    if (event.meetingId) {
      handleOpenMeetingById(event.meetingId);
      return;
    }
    if (pendingAgendaIds.has(event.id.toLowerCase())) return;
    setRecordPrefill(buildRecordPrefillFromAgendaEvent(event));
    setRecordingOpen(true);
  }

  function handleRecordUpcomingEvent(event: UpcomingAgendaEvent) {
    if (role === 'viewer' || isReadOnly || isBlocked) return;
    if (activeRecordingStore.get() !== null) return;
    const latestEvents = upcomingAgendaQuery.data?.enabled ? upcomingAgendaQuery.data.events : [];
    const liveEvent = latestEvents.find((item) => item.id === event.id) ?? event;
    if (liveEvent.meetingId) {
      handleOpenMeetingById(liveEvent.meetingId);
      return;
    }
    const endMs = Date.parse(liveEvent.endsAt);
    if (!Number.isNaN(endMs) && endMs <= Date.now()) {
      setAgendaClockMs(Date.now());
      return;
    }
    if (pendingAgendaIds.has(liveEvent.id.toLowerCase())) return;
    setRecordPrefill(buildRecordPrefillFromAgendaEvent(liveEvent));
    setRecordingOpen(true);
  }

  if (recordingOpen) {
    return (
      <RecordMeetingScreen
        key={`record-meeting:${serverUrl}:${orgSlug}:${userId ?? ''}`}
        serverUrl={serverUrl}
        orgId={resolvedOrgId}
        orgSlug={orgSlug}
        orgName={orgName}
        role={role}
        userId={userId}
        locale={locale}
        isReadOnly={isReadOnly}
        initialPrefill={recordPrefill}
        onInitialPrefillConsumed={handleInitialPrefillConsumed}
        onBack={() => {
          setRecordingOpen(false);
          setRecordPrefill(null);
        }}
        onRecordingUploaded={handleRecordingUploaded}
        onScopeRevoked={(reason) => {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
          setRecordingOpen(false);
          setRecordPrefill(null);
          setBriefSheetEvent(null);
          setChildRevocationReason(reason);
          setCachedSnapshot(null);
          setOpenActionsTotal(null);
        }}
        onOpenMeeting={(meetingId) => {
          if (!isValidUuid(meetingId)) return;
          setRecordingOpen(false);
          setRecordPrefill(null);
          setSelectedMeetingSummary(null);
          setSelectedSegmentId(null);
          setSelectedSearchQuery(null);
          setSelectedSeekSeconds(null);
          setSelectedMeetingId(meetingId.toLowerCase());
        }}
      />
    );
  }

  if (selectedMeetingId && !isBlocked) {
    return (
      <MeetingDetailScreen
        key={`meeting-detail:${serverUrl}:${orgSlug}:${userId ?? ''}:${selectedMeetingId}`}
        meetingId={selectedMeetingId}
        initialMeeting={selectedMeetingSummary}
        initialSegmentId={selectedSegmentId}
        initialSearchQuery={selectedSearchQuery}
        initialSeekSeconds={selectedSeekSeconds}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        aiEnabled={aiEnabled}
        isReadOnly={isReadOnly}
        onBack={() => {
          setSelectedMeetingId(null);
          setSelectedMeetingSummary(null);
          setSelectedSegmentId(null);
          setSelectedSearchQuery(null);
          setSelectedSeekSeconds(null);
          if (userId) {
            const expectedScope = `${serverUrl}:${orgSlug}:${userId}`;
            const startEpoch = meetingsCache.epoch();
            void meetingsCache
              .load(serverUrl, orgSlug, userId)
              .then((snap) => {
                if (
                  mountedRef.current &&
                  scopeRef.current === expectedScope &&
                  meetingsCache.epoch() === startEpoch
                ) {
                  setCachedSnapshot(snap);
                }
              })
              .catch(() => undefined);
          }
        }}
        onOpenMeeting={handleOpenMeetingById}
        onOpenApprovals={onOpenApprovals}
        onMeetingNotFound={(notFoundId) => {
          setSelectedMeetingSummary((prev) => (prev?.id === notFoundId ? null : prev));
          setCachedSnapshot((prev) =>
            prev && prev.serverUrl === serverUrl && prev.orgSlug === orgSlug && prev.userId === userId
              ? evictMeetingFromSnapshot(prev, notFoundId)
              : prev,
          );
        }}
        onMeetingRenamed={(renamedId, nextTitle) => {
          setSelectedMeetingSummary((prev) =>
            prev?.id === renamedId ? { ...prev, title: nextTitle } : prev,
          );
          setCachedSnapshot((prev) => {
            if (!prev || prev.serverUrl !== serverUrl || prev.orgSlug !== orgSlug || prev.userId !== userId) {
              return prev;
            }
            const existingDetail = Object.hasOwn(prev.details, renamedId) ? prev.details[renamedId] : undefined;
            return {
              ...prev,
              meetings: prev.meetings.map((m) =>
                m.id === renamedId ? { ...m, title: nextTitle } : m,
              ),
              details: existingDetail
                ? {
                    ...prev.details,
                    [renamedId]: {
                      ...existingDetail,
                      meeting: { ...existingDetail.meeting, title: nextTitle },
                    },
                  }
                : prev.details,
            };
          });
        }}
      />
    );
  }

  const liveItems = meetingsQuery.data ? mergeMeetingPages(meetingsQuery.data.pages) : [];
  const foldedOfflineQuery = isOffline && debouncedQuery ? foldMeetingTitleForOfflineSearch(debouncedQuery) : '';
  const displayedItems = isBlocked
    ? []
    : isOffline
      ? debouncedQuery
        ? foldedOfflineQuery.length === 0
          ? []
          : (cachedSnapshot?.meetings ?? []).filter((m) =>
              foldMeetingTitleForOfflineSearch(m.title).includes(foldedOfflineQuery),
            )
        : (cachedSnapshot?.meetings ?? [])
      : liveItems;

  const transcriptHits =
    !isBlocked && transcriptSearchQuery.data
      ? mergeSearchHitPages(transcriptSearchQuery.data.pages.map((p) => p.hits))
      : [];
  const searchStageCounts = countSearchHitsByStage(transcriptHits);
  const searchDistinctMeetingsCount = countDistinctSearchMeetings(transcriptHits);
  const filteredTranscriptHits = filterSearchHitsByStage(transcriptHits, searchStageFilter);
  const groupedTranscriptHits = searchGroupedByMeeting
    ? groupSearchHitsByMeeting(filteredTranscriptHits)
    : [];
  const lastTranscriptPage =
    !isBlocked && transcriptSearchQuery.data && transcriptSearchQuery.data.pages.length > 0
      ? transcriptSearchQuery.data.pages[transcriptSearchQuery.data.pages.length - 1] ?? null
      : null;

  const cachedTimeLabel = cachedSnapshot ? formatDateTimeShort(cachedSnapshot.savedAt, locale) : '';
  const openActionsTabLabel =
    !isBlocked && openActionsTotal !== null
      ? t('meetings.tabs.openActionsCount', { count: String(openActionsTotal) })
      : t('meetings.tabs.openActions');

  const sharedHeader = (
    <View style={{ gap: 12 }}>
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 2 }}>
          <Title>{t('meetings.title')}</Title>
          <Body tone="muted">{t('meetings.subtitle')}</Body>
        </View>
        {canSwitchOrg ? (
          <LinkButton label={t('approvals.orgSwitch')} onPress={onSwitchOrg} />
        ) : null}
      </View>

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('home.org', { org: orgName })}
      </Text>

      {access.showSubTabs ? (
        <View accessibilityRole="tablist" style={styles.actionsRow}>
          <ChoiceChip
            accessibilityRole="tab"
            label={t('meetings.tabs.list')}
            selected={subTab === 'meetings'}
            onPress={() => setSubTab('meetings')}
          />
          <ChoiceChip
            accessibilityRole="tab"
            label={openActionsTabLabel}
            selected={subTab === 'actions'}
            onPress={() => setSubTab('actions')}
          />
          <ChoiceChip
            accessibilityRole="tab"
            label={t('meetings.tabs.decisions')}
            selected={subTab === 'decisions'}
            onPress={() => setSubTab('decisions')}
          />
          <ChoiceChip
            accessibilityRole="tab"
            label={t('meetings.tabs.digest')}
            selected={subTab === 'digest'}
            onPress={() => setSubTab('digest')}
          />
          <ChoiceChip
            accessibilityRole="tab"
            label={t('meetings.tabs.insights')}
            selected={subTab === 'insights'}
            onPress={() => setSubTab('insights')}
          />
        </View>
      ) : null}
    </View>
  );

  if (access.showOpenActionsView) {
    return (
      <OpenActionsView
        key={`open-actions:${serverUrl}:${orgSlug}:${userId ?? ''}`}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        isReadOnly={isReadOnly}
        isActiveTab={isActiveTab && access.showOpenActionsView}
        headerContent={sharedHeader}
        onOpenMeeting={handleOpenMeetingById}
        onAllCountChange={setOpenActionsTotal}
        onScopeRevoked={(reason) => {
          setChildRevocationReason(reason);
          setCachedSnapshot(null);
          setOpenActionsTotal(null);
        }}
      />
    );
  }

  const showDecisionsView = canShowDecisionsSubTabView({ subTab, isBlocked });
  if (showDecisionsView) {
    return (
      <DecisionsView
        key={`decisions:${serverUrl}:${orgSlug}:${userId ?? ''}`}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        isReadOnly={isReadOnly}
        isActiveTab={isActiveTab && showDecisionsView}
        headerContent={sharedHeader}
        onOpenMeeting={handleOpenMeetingById}
        onScopeRevoked={(reason) => {
          setChildRevocationReason(reason);
          setCachedSnapshot(null);
          setOpenActionsTotal(null);
        }}
      />
    );
  }

  const showDigestView = canShowDigestSubTabView({ subTab, isBlocked });
  if (showDigestView) {
    return (
      <WeeklyDigestView
        key={`digest:${serverUrl}:${orgSlug}:${userId ?? ''}`}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        aiEnabled={aiEnabled}
        isReadOnly={isReadOnly}
        isActiveTab={isActiveTab && showDigestView}
        headerContent={sharedHeader}
        onOpenMeeting={handleOpenMeetingById}
        onScopeRevoked={(reason) => {
          setChildRevocationReason(reason);
          setCachedSnapshot(null);
          setOpenActionsTotal(null);
        }}
      />
    );
  }

  const showInsightsView = canShowInsightsSubTabView({ subTab, isBlocked });
  if (showInsightsView) {
    return (
      <MeetingInsightsView
        key={`insights:${serverUrl}:${orgSlug}:${userId ?? ''}`}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        isReadOnly={isReadOnly}
        isActiveTab={isActiveTab && showInsightsView}
        headerContent={sharedHeader}
        onOpenMeeting={handleOpenMeetingById}
        onScopeRevoked={(reason) => {
          setChildRevocationReason(reason);
          setCachedSnapshot(null);
          setOpenActionsTotal(null);
        }}
      />
    );
  }

  const prepErrorReason = prepQuery.isError ? (prepQuery.error.reason ?? null) : null;
  const prepIsOffline = isReadOnly || prepErrorReason === 'offline';
  const upcomingAgendaData =
    !isReadOnly &&
    !isBlocked &&
    debouncedQuery === '' &&
    upcomingAgendaQuery.isSuccess &&
    upcomingAgendaQuery.data.enabled &&
    upcomingAgendaQuery.data.events.length > 0
      ? upcomingAgendaQuery.data
      : null;
  const activeUpcomingEvents = upcomingAgendaData
    ? filterActiveUpcomingAgendaEvents(upcomingAgendaData.events, agendaClockMs)
    : [];
  const latestUpcomingEvents = upcomingAgendaQuery.data?.enabled
    ? upcomingAgendaQuery.data.events
    : [];
  const resolvedBriefSheetEvent = briefSheetEvent
    ? (latestUpcomingEvents.find((item) => item.id === briefSheetEvent.id) ?? briefSheetEvent)
    : null;

  const hubNowMs = agendaClockMs;
  const hubViewsCopy = getMobileHubSmartViewsCopy(locale);
  const dailyRitualCopy = getMobileDailyRitualCopy(locale);
  const currentSessionState = session.state();
  const isSameTenantActiveForOfflineCache =
    currentSessionState.status === 'active' &&
    currentSessionState.serverUrl === serverUrl &&
    currentSessionState.orgSlug === orgSlug &&
    isStrictlyBoundUser(session.boundUserId(), userId);
  const checklistTodayData =
    isBlocked || !canUsePersonalSettings
      ? null
      : isOffline
        ? isSameTenantActiveForOfflineCache
          ? (cachedTodayChecklist?.today ?? null)
          : null
        : (todayQuery.data ?? null);
  const rawChecklistFetchedOpenActions: readonly OpenActionItemRow[] =
    isBlocked || role === 'viewer'
      ? []
      : isOffline
        ? isSameTenantActiveForOfflineCache
          ? (cachedTodayChecklist?.openActions ?? [])
          : []
        : (openActionsPreviewQuery?.data?.result?.rows ?? []);
  const checklistOpenActions: readonly OpenActionItemRow[] =
    isBlocked || role === 'viewer'
      ? []
      : isOffline
        ? rawChecklistFetchedOpenActions
        : mergeRetainedCompletedRows(
            rawChecklistFetchedOpenActions,
            checklistRetainedCompleted,
            checklistOptimisticStatus,
          );
  const rawChecklistFetchedMineActions: readonly OpenActionItemRow[] | null =
    !isOffline && !isBlocked && role !== 'viewer' && openActionsHasMore
      ? (openActionsMinePreviewQuery?.data?.result?.rows ?? null)
      : null;
  const checklistMineOpenActions: readonly OpenActionItemRow[] | null =
    resolveChecklistMinePreviewRows({
      hasMore: !isOffline && !isBlocked && role !== 'viewer' && openActionsHasMore,
      mineFetchedRows: rawChecklistFetchedMineActions,
      retainedCompleted: checklistRetainedCompleted,
      optimisticStatus: checklistOptimisticStatus,
      userId,
    });
  const checklistMineTotalOpenCount =
    !isOffline && !isBlocked && role !== 'viewer' && openActionsHasMore
      ? (openActionsMinePreviewQuery?.data?.result?.totalOpen ?? null)
      : null;
  const checklistTotalOpenCount = isOffline
    ? (cachedTodayChecklist?.totalOpen ?? null)
    : (openActionsPreviewQuery?.data?.result?.totalOpen ?? null);
  const checklistServerOverdueCount = isOffline
    ? (cachedTodayChecklist?.overdueCount ?? null)
    : (openActionsPreviewQuery?.data?.result?.overdueCount ?? null);
  const checklistHasMoreOpenActions = isOffline
    ? (cachedTodayChecklist ? cachedTodayChecklist.totalOpen > cachedTodayChecklist.openActions.length : false)
    : openActionsHasMore;
  const checklistTodayPreview = buildTodayChecklistMeetings({
    today: checklistTodayData,
    pendingAgendaIds,
    isOffline,
    isBlocked,
    isRecordingActive,
    role,
    nowMs: hubNowMs,
  });
  const hasChecklistTodayMeetings = checklistTodayPreview.rows.length > 0;
  const showTodayChecklistCard =
    !isBlocked &&
    debouncedQuery === '' &&
    (hasChecklistTodayMeetings || checklistOpenActions.length > 0);
  const dailyRitual = buildMobileDailyRitual({
    today: todayQuery.data ?? null,
    upcomingEvents: activeUpcomingEvents,
    openActionsTotal,
    displayedItems,
    role,
    isOffline,
    isBlocked,
    isRecordingActive,
    hasMoreMeetings: meetingsQuery.hasNextPage === true,
    pendingAgendaIds,
    searchQuery: debouncedQuery,
    nowMs: hubNowMs,
  });
  const smartChipCounts = computeMobileSmartChipCounts(displayedItems, hubNowMs);
  const filteredDisplayedItems = filterMeetingsByMobileSmartChip(displayedItems, smartChip, hubNowMs);
  const listRows: MobileMeetingListRow[] = isBlocked
    ? []
    : buildMobileMeetingListRows(filteredDisplayedItems, groupBy, locale, hubNowMs);

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <FlatList
        data={listRows}
        keyExtractor={extractMeetingListRowKey}
        ItemSeparatorComponent={RowSeparator}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={meetingsQuery.isFetching && !meetingsQuery.isPending && !meetingsQuery.isFetchingNextPage}
            onRefresh={handleRefreshMeetings}
          />
        }
        ListHeaderComponent={
          <View style={{ gap: 12, marginBottom: 4 }}>
            {sharedHeader}

            <View style={{ gap: 8 }}>
              {access.showSearchControls ? (
                <TextInput
                  accessibilityLabel={t('meetings.searchLabel')}
                  value={rawQuery}
                  onChangeText={handleQueryChange}
                  onSubmitEditing={() => debouncerRef.current.flush()}
                  maxLength={MEETING_SEARCH_MAX}
                  placeholder={t('meetings.searchPlaceholder')}
                  placeholderTextColor={palette.muted}
                  autoCorrect={false}
                  returnKeyType="search"
                  style={[styles.input, { borderColor: palette.border, color: palette.text, backgroundColor: palette.surface }]}
                />
              ) : null}
              <View style={styles.actionsRow}>
                {access.showRecordButton ? (
                  <PrimaryButton
                    label={t('meetings.recordButton')}
                    onPress={() => {
                      setRecordPrefill(null);
                      setRecordingOpen(true);
                    }}
                  />
                ) : null}
                {access.showSearchControls && rawQuery.length > 0 ? (
                  <SecondaryButton label={t('meetings.searchClear')} onPress={handleClearQuery} />
                ) : null}
                {!isReadOnly ? (
                  <SecondaryButton
                    label={t('meetings.refresh')}
                    busy={meetingsQuery.isFetching && !meetingsQuery.isPending}
                    onPress={handleRefreshMeetings}
                  />
                ) : null}
                {!isReadOnly && !isBlocked && canViewMeetingHighlights({ role }) ? (
                  <SecondaryButton label={reelText(locale, 'reelOpen')} onPress={() => setReelOpen(true)} />
                ) : null}
                {!isBlocked && role !== 'viewer' ? (
                  <SecondaryButton
                    label={hubViewsCopy.openQuickSearch}
                    accessibilityLabel={hubViewsCopy.openQuickSearchA11y}
                    onPress={() => setKnowledgeSearchOpen(true)}
                  />
                ) : null}
                {!isBlocked && canUsePersonalSettings ? (
                  <SecondaryButton
                    label={t('meetings.settings.openButton')}
                    onPress={() => setPersonalSettingsOpen(true)}
                  />
                ) : null}
                {!isBlocked && canManageOrgAdmin ? (
                  <SecondaryButton
                    label={t('meetings.admin.openButton')}
                    onPress={() => setOrgAdminOpen(true)}
                  />
                ) : null}
                <SecondaryButton
                  label={t('meetings.openWeb')}
                  busy={openingWeb}
                  disabled={openingWeb}
                  onPress={() => void handleOpenWeb()}
                />
              </View>
            </View>

            {pendingUploadCount > 0 ? (
              <Banner tone="warn">
                <Body tone="warning">
                  {t('meetings.pendingUploads', { count: String(pendingUploadCount) })}
                </Body>
              </Banner>
            ) : null}

            {webFeedback ? (
              <Banner tone="danger">
                <Body tone="danger">{webFeedback}</Body>
              </Banner>
            ) : null}

            {isModuleDisabled ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.moduleDisabled')}</Body>
              </Banner>
            ) : null}

            {isOffline && cachedSnapshot ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.offlineBanner', { time: cachedTimeLabel })}</Body>
              </Banner>
            ) : isOffline && !cachedSnapshot ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.offlineNoCache')}</Body>
              </Banner>
            ) : isForbidden ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.error.forbidden')}</Body>
              </Banner>
            ) : meetingsQuery.isError && !isModuleDisabled ? (
              <Banner tone="danger">
                <Body tone="danger">{t('meetings.error.generic')}</Body>
              </Banner>
            ) : null}

            {showTodayChecklistCard ? (
              <TodayActionChecklistCard
                today={checklistTodayData}
                openActions={checklistOpenActions}
                fetchedOpenActions={rawChecklistFetchedOpenActions}
                mineOpenActions={checklistMineOpenActions}
                fetchedMineOpenActions={rawChecklistFetchedMineActions}
                mineTotalOpenCount={checklistMineTotalOpenCount}
                mineLoading={
                  !isOffline &&
                  checklistQuickFilter === 'mine' &&
                  openActionsHasMore &&
                  openActionsMinePreviewQuery?.isPending === true
                }
                totalOpenCount={checklistTotalOpenCount}
                serverOverdueCount={checklistServerOverdueCount}
                hasMoreOpenActions={checklistHasMoreOpenActions}
                quickFilter={checklistQuickFilter}
                onQuickFilterChange={setChecklistQuickFilter}
                role={role}
                userId={userId}
                locale={locale}
                isOffline={isOffline}
                isBlocked={isBlocked}
                isRecordingActive={isRecordingActive}
                pendingAgendaIds={pendingAgendaIds}
                nowMs={hubNowMs}
                optimisticStatuses={checklistOptimisticStatus}
                acceptedMap={checklistAcceptedMap}
                busyItemId={checklistBusyItemId}
                busyMode={checklistBusyMode}
                feedbackByItemId={checklistFeedbackByItem}
                bannerFeedback={checklistBannerFeedback}
                canOpenActionsTab={access.showSubTabs && role !== 'viewer'}
                joiningAgendaId={joiningChecklistAgendaId}
                onJoinMeeting={(agendaId, joinUrl) =>
                  void handleJoinChecklistMeeting(agendaId, joinUrl)
                }
                onOpenMeeting={handleOpenMeetingById}
                onRecordEvent={handleRecordTodayEvent}
                onOpenBrief={(event) => setBriefSheetEvent(event)}
                onToggleTaskStatus={(row, nextStatus) =>
                  void handleToggleChecklistTaskStatus(row, nextStatus)
                }
                onAcceptCleanItem={(row) => void handleAcceptCleanChecklistItem(row)}
                onViewAllActions={() => setSubTab('actions')}
              />
            ) : dailyRitual.visible ? (
              <View
                testID="mobile-meetings-daily-ritual"
                style={[
                  styles.card,
                  {
                    borderColor: palette.border,
                    backgroundColor: palette.surface,
                    gap: 8,
                  },
                ]}
              >
                <SectionHeading>{dailyRitualCopy.heading}</SectionHeading>

                <View style={styles.actionsRow}>
                  {dailyRitual.todayRemainingUnrecordedCount > 0 ? (
                    <Badge
                      label={dailyRitualCopy.remainingUnrecorded(
                        dailyRitual.todayRemainingUnrecordedCount,
                      )}
                      tone="info"
                    />
                  ) : null}
                  {dailyRitual.followUpCount > 0 ? (
                    <Badge
                      label={
                        dailyRitual.followUpSource === 'offline-cache'
                          ? dailyRitualCopy.followUpOfflinePill(dailyRitual.followUpCount)
                          : dailyRitual.followUpSource === 'loaded'
                            ? dailyRitualCopy.followUpLoadedPill(
                                dailyRitual.followUpCount,
                                dailyRitual.hasMoreFollowUpPages,
                              )
                            : dailyRitualCopy.followUpPill(dailyRitual.followUpCount)
                      }
                      tone="warn"
                    />
                  ) : null}
                </View>

                {dailyRitual.nextMeeting ? (() => {
                  const nextMeeting = dailyRitual.nextMeeting;
                  const nextTitle = nextMeeting.title || dailyRitualCopy.untitledMeeting;
                  const timeRange = formatTodayEventTimeRange(
                    nextMeeting.startsAt,
                    nextMeeting.endsAt,
                  );
                  const briefCue = dailyRitualCopy.briefCue(
                    nextMeeting.briefDecisionsCount,
                    nextMeeting.briefOpenItemsCount,
                    nextMeeting.briefDealsCount,
                  );
                  return (
                    <View
                      style={{
                        borderTopWidth: 1,
                        borderTopColor: palette.border,
                        paddingTop: 8,
                        gap: 6,
                      }}
                    >
                      <View style={styles.actionsRow}>
                        <Badge
                          label={dailyRitualCopy.statusLabels[nextMeeting.status]}
                          tone={
                            nextMeeting.status === 'in_progress'
                              ? 'success'
                              : nextMeeting.status === 'starting_soon'
                                ? 'warn'
                                : 'info'
                          }
                        />
                        {timeRange ? (
                          <Text style={[styles.meta, { color: palette.muted }]}>{timeRange}</Text>
                        ) : null}
                        {nextMeeting.isPendingUpload ? (
                          <Badge label={dailyRitualCopy.pendingUploadBadge} tone="warn" />
                        ) : null}
                      </View>
                      <Text style={[styles.cardTitle, { color: palette.text }]}>{nextTitle}</Text>
                      {briefCue ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>{briefCue}</Text>
                      ) : null}
                      <View style={styles.actionsRow}>
                        {nextMeeting.recordedMeetingId ? (
                          <SecondaryButton
                            label={dailyRitualCopy.openMeeting}
                            accessibilityLabel={dailyRitualCopy.openMeetingA11y(nextTitle)}
                            onPress={() => handleOpenMeetingById(nextMeeting.recordedMeetingId!)}
                          />
                        ) : nextMeeting.canRecordNow ? (
                          <SecondaryButton
                            label={dailyRitualCopy.recordNow}
                            accessibilityLabel={dailyRitualCopy.recordNowA11y(nextTitle)}
                            onPress={() => handleRecordTodayEvent(nextMeeting.event)}
                          />
                        ) : null}
                        {nextMeeting.canOpenBrief ? (
                          <SecondaryButton
                            label={dailyRitualCopy.viewBrief}
                            accessibilityLabel={dailyRitualCopy.viewBriefA11y(nextTitle)}
                            onPress={() => setBriefSheetEvent(nextMeeting.event)}
                          />
                        ) : null}
                      </View>
                    </View>
                  );
                })() : null}

                {dailyRitual.followUpCount > 0 ? (
                  <View style={styles.actionsRow}>
                    {dailyRitual.canOpenActionsTab ? (
                      <ChoiceChip
                        label={dailyRitualCopy.openActionsTab}
                        selected={subTab === 'actions'}
                        onPress={() => setSubTab('actions')}
                      />
                    ) : null}
                    <ChoiceChip
                      label={dailyRitualCopy.filterNeedsAction}
                      selected={smartChip === 'needs_action'}
                      onPress={() =>
                        setSmartChip(smartChip === 'needs_action' ? 'all' : 'needs_action')
                      }
                    />
                  </View>
                ) : null}
              </View>
            ) : null}

            {!hasChecklistTodayMeetings && !isReadOnly && !isBlocked && canUsePersonalSettings && debouncedQuery === '' ? (
              <TodayMeetingsHubCard
                key={`today-hub:${serverUrl}:${orgSlug}:${userId ?? ''}`}
                today={todayQuery.data ?? null}
                isLoading={todayQuery.isPending && !isReadOnly}
                isError={todayQuery.isError}
                errorReason={todayQuery.isError ? (todayQuery.error.reason ?? null) : null}
                isOffline={isReadOnly}
                role={role}
                locale={locale}
                isRecordingActive={isRecordingActive}
                pendingAgendaIds={pendingAgendaIds}
                onOpenMeeting={handleOpenMeetingById}
                onRecordEvent={handleRecordTodayEvent}
                onOpenPersonalSettings={() => setPersonalSettingsOpen(true)}
                onRetry={() => void todayQuery.refetch()}
              />
            ) : null}

            {upcomingAgendaData && activeUpcomingEvents.length > 0 ? (
              <UpcomingMeetingsCard
                events={activeUpcomingEvents}
                more={upcomingAgendaData.more}
                role={role}
                locale={locale}
                isRecordingActive={isRecordingActive}
                pendingAgendaIds={pendingAgendaIds}
                nowMs={agendaClockMs}
                onOpenMeeting={handleOpenMeetingById}
                onRecordEvent={handleRecordUpcomingEvent}
                onOpenBrief={(event) => setBriefSheetEvent(event)}
              />
            ) : null}

            {access.showPrepCard && debouncedQuery === '' ? (
              <PreMeetingPrepCard
                prep={prepQuery.data ?? null}
                isLoading={prepQuery.isPending && !isReadOnly}
                isError={prepQuery.isError}
                errorReason={prepErrorReason}
                isOffline={prepIsOffline}
                locale={locale}
                onRetry={() => void prepQuery.refetch()}
                onOpenMeeting={handleOpenMeetingById}
              />
            ) : null}

            {debouncedQuery !== '' && access.showSearchControls ? (
              debouncedQuery.length < MEETING_SEARCH_MIN ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('meetings.search.minCharsHint', { min: String(MEETING_SEARCH_MIN) })}
                </Text>
              ) : (
                <View style={{ gap: 10 }}>
                  <View style={styles.row}>
                    <SectionHeading>{t('meetings.search.transcriptHeading')}</SectionHeading>
                    {transcriptHits.length > 0 ? (
                      <Badge
                        label={
                          transcriptSearchQuery.hasNextPage
                            ? `${transcriptHits.length}+`
                            : String(transcriptHits.length)
                        }
                        tone="info"
                      />
                    ) : null}
                  </View>

                  {role === 'viewer' ? (
                    <Banner tone="info">
                      <Body tone="muted">{t('meetings.search.viewerReadOnly')}</Body>
                    </Banner>
                  ) : searchIsOffline ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.search.offline')}</Body>
                    </Banner>
                  ) : transcriptSearchQuery.isPending ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <ActivityIndicator accessibilityLabel={t('meetings.search.loading')} />
                      <Body tone="muted">{t('meetings.search.loading')}</Body>
                    </View>
                  ) : transcriptSearchQuery.isError ? (
                    <View style={{ gap: 8 }}>
                      <Banner tone="danger">
                        <Body tone="danger">
                          {searchErrorReason === 'rate-limited' && searchRetryAfterSeconds !== null
                            ? t('meetings.detail.error.rateLimitedWait', {
                                seconds: String(searchRetryAfterSeconds),
                              })
                            : searchErrorReason === 'rate-limited' || searchErrorReason === 'kernel-step-up'
                              ? t(safeMeetingErrorKey(searchErrorReason))
                              : t('meetings.search.error')}
                        </Body>
                      </Banner>
                      <SecondaryButton
                        label={t('meetings.prep.retry')}
                        onPress={() => void transcriptSearchQuery.refetch()}
                      />
                    </View>
                  ) : transcriptHits.length === 0 ? (
                    displayedItems.length > 0 ? (
                      <Body tone="muted">{t('meetings.search.transcriptEmpty')}</Body>
                    ) : null
                  ) : (
                    <View style={{ gap: 10 }}>
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {t('meetings.search.summary', {
                          hits: transcriptSearchQuery.hasNextPage
                            ? `${transcriptHits.length}+`
                            : String(transcriptHits.length),
                          meetings: String(searchDistinctMeetingsCount),
                        })}
                      </Text>

                      <View
                        accessibilityLabel={t('meetings.search.stageFilterLabel')}
                        style={styles.actionsRow}
                      >
                        <ChoiceChip
                          label={t('meetings.search.stageAll', {
                            count: String(searchStageCounts.all),
                          })}
                          selected={searchStageFilter === 'all'}
                          onPress={() => setSearchStageFilter('all')}
                        />
                        <ChoiceChip
                          label={t('meetings.search.stagePublished', {
                            count: String(searchStageCounts.published),
                          })}
                          selected={searchStageFilter === 'published'}
                          onPress={() => setSearchStageFilter('published')}
                        />
                        <ChoiceChip
                          label={t('meetings.search.stageDraft', {
                            count: String(searchStageCounts.draft),
                          })}
                          selected={searchStageFilter === 'draft'}
                          onPress={() => setSearchStageFilter('draft')}
                        />
                      </View>

                      <View
                        accessibilityLabel={t('meetings.search.viewModeLabel')}
                        style={styles.actionsRow}
                      >
                        <ChoiceChip
                          label={t('meetings.search.viewFlat')}
                          selected={!searchGroupedByMeeting}
                          onPress={() => setSearchGroupedByMeeting(false)}
                        />
                        <ChoiceChip
                          label={t('meetings.search.viewGrouped')}
                          selected={searchGroupedByMeeting}
                          onPress={() => setSearchGroupedByMeeting(true)}
                        />
                      </View>

                      {searchQuoteFeedback ? (
                        <Banner tone={searchQuoteFeedback.tone}>
                          <Body
                            tone={searchQuoteFeedback.tone === 'danger' ? 'danger' : 'normal'}
                          >
                            {searchQuoteFeedback.text}
                          </Body>
                        </Banner>
                      ) : null}

                      {filteredTranscriptHits.length === 0 ? (
                        <View style={{ gap: 8 }}>
                          <Body tone="muted">{t('meetings.search.stageEmpty')}</Body>
                          <SecondaryButton
                            label={t('meetings.search.stageReset')}
                            onPress={() => setSearchStageFilter('all')}
                          />
                        </View>
                      ) : searchGroupedByMeeting ? (
                        <View style={{ gap: 10 }}>
                          {groupedTranscriptHits.map((group) => {
                            const heldLabel = formatDateTimeShort(group.heldAt, locale);
                            return (
                              <View
                                key={group.meetingId}
                                style={[
                                  styles.card,
                                  {
                                    borderColor: palette.border,
                                    backgroundColor: palette.surface,
                                    gap: 10,
                                  },
                                ]}
                              >
                                <View style={styles.row}>
                                  <View style={{ flex: 1, gap: 2 }}>
                                    <Text style={[styles.cardTitle, { color: palette.text }]}>
                                      {group.meetingTitle}
                                    </Text>
                                    <Text style={[styles.meta, { color: palette.muted }]}>
                                      {heldLabel}
                                    </Text>
                                  </View>
                                  <Badge
                                    label={t('meetings.search.groupHitCount', {
                                      count: String(group.hits.length),
                                    })}
                                    tone="info"
                                  />
                                </View>

                                {group.hits.map((hit) => {
                                  const clockLabel = formatTranscriptClock(hit.startSeconds) ?? '00:00';
                                  const parts = splitMatchedSnippetParts(hit.text, debouncedQuery);
                                  return (
                                    <View
                                      key={hit.segmentId}
                                      style={{
                                        borderTopWidth: 1,
                                        borderTopColor: palette.border,
                                        paddingTop: 8,
                                        gap: 8,
                                      }}
                                    >
                                      <Pressable
                                        accessibilityRole="button"
                                        accessibilityLabel={t('meetings.search.hitA11y', {
                                          title: hit.meetingTitle,
                                          time: clockLabel,
                                          speaker: hit.speakerLabel,
                                          text: hit.text,
                                        })}
                                        onPress={() => handleOpenSearchHit(hit)}
                                        style={{ minHeight: 48, gap: 6 }}
                                      >
                                        <View style={styles.actionsRow}>
                                          <Badge label={clockLabel} tone="info" />
                                          {hit.stage === 'draft' ? (
                                            <Badge label={t('meetings.detail.draftBadge')} tone="warn" />
                                          ) : null}
                                        </View>
                                        <Text style={[styles.meta, { color: palette.muted }]}>
                                          {hit.speakerLabel}
                                        </Text>
                                        <Text numberOfLines={3} style={[styles.body, { color: palette.text }]}>
                                          {parts.map((part, idx) =>
                                            part.mark ? (
                                              <Text
                                                key={`${hit.segmentId}-gm-${idx}`}
                                                style={{
                                                  backgroundColor: palette.warningBg,
                                                  color: palette.warning,
                                                  fontWeight: '700',
                                                }}
                                              >
                                                {part.text}
                                              </Text>
                                            ) : (
                                              <Text key={`${hit.segmentId}-gm-${idx}`}>{part.text}</Text>
                                            ),
                                          )}
                                        </Text>
                                      </Pressable>
                                      <SecondaryButton
                                        label={t('meetings.search.copyQuote')}
                                        accessibilityLabel={t('meetings.search.copyQuoteA11y', {
                                          title: hit.meetingTitle,
                                          time: clockLabel,
                                        })}
                                        busy={copyingQuoteSegmentId === hit.segmentId}
                                        disabled={copyingQuoteSegmentId !== null}
                                        onPress={() => void handleCopySearchQuote(hit)}
                                      />
                                    </View>
                                  );
                                })}
                              </View>
                            );
                          })}
                        </View>
                      ) : (
                        <View style={{ gap: 10 }}>
                          {filteredTranscriptHits.map((hit) => {
                            const clockLabel = formatTranscriptClock(hit.startSeconds) ?? '00:00';
                            const heldLabel = formatDateTimeShort(hit.heldAt, locale);
                            const parts = splitMatchedSnippetParts(hit.text, debouncedQuery);
                            return (
                              <View
                                key={hit.segmentId}
                                style={[
                                  styles.card,
                                  {
                                    borderColor: palette.border,
                                    backgroundColor: palette.surface,
                                    gap: 8,
                                  },
                                ]}
                              >
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={t('meetings.search.hitA11y', {
                                    title: hit.meetingTitle,
                                    time: clockLabel,
                                    speaker: hit.speakerLabel,
                                    text: hit.text,
                                  })}
                                  onPress={() => handleOpenSearchHit(hit)}
                                  style={{ minHeight: 48, gap: 6 }}
                                >
                                  <View style={styles.actionsRow}>
                                    <Badge label={clockLabel} tone="info" />
                                    {hit.stage === 'draft' ? (
                                      <Badge label={t('meetings.detail.draftBadge')} tone="warn" />
                                    ) : null}
                                  </View>
                                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                                    {hit.meetingTitle}
                                  </Text>
                                  <Text style={[styles.meta, { color: palette.muted }]}>
                                    {`${heldLabel} · ${hit.speakerLabel}`}
                                  </Text>
                                  <Text numberOfLines={3} style={[styles.body, { color: palette.text }]}>
                                    {parts.map((part, idx) =>
                                      part.mark ? (
                                        <Text
                                          key={`${hit.segmentId}-m-${idx}`}
                                          style={{
                                            backgroundColor: palette.warningBg,
                                            color: palette.warning,
                                            fontWeight: '700',
                                          }}
                                        >
                                          {part.text}
                                        </Text>
                                      ) : (
                                        <Text key={`${hit.segmentId}-m-${idx}`}>{part.text}</Text>
                                      ),
                                    )}
                                  </Text>
                                </Pressable>
                                <SecondaryButton
                                  label={t('meetings.search.copyQuote')}
                                  accessibilityLabel={t('meetings.search.copyQuoteA11y', {
                                    title: hit.meetingTitle,
                                    time: clockLabel,
                                  })}
                                  busy={copyingQuoteSegmentId === hit.segmentId}
                                  disabled={copyingQuoteSegmentId !== null}
                                  onPress={() => void handleCopySearchQuote(hit)}
                                />
                              </View>
                            );
                          })}
                        </View>
                      )}

                      {lastTranscriptPage?.capped ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('meetings.search.capped', { max: String(MEETING_SEARCH_HITS_MAX) })}
                        </Text>
                      ) : null}

                      {transcriptSearchQuery.hasNextPage ? (
                        <SecondaryButton
                          label={
                            transcriptSearchQuery.isFetchingNextPage
                              ? t('meetings.search.loadingMore')
                              : t('meetings.search.loadMore')
                          }
                          busy={transcriptSearchQuery.isFetchingNextPage}
                          onPress={() => void transcriptSearchQuery.fetchNextPage()}
                        />
                      ) : null}
                    </View>
                  )}

                  {displayedItems.length > 0 ? (
                    <SectionHeading>{t('meetings.search.titleMatchesHeading')}</SectionHeading>
                  ) : null}
                </View>
              )
            ) : null}

            {!isBlocked && (displayedItems.length > 0 || smartChip !== 'all' || groupBy !== 'none') ? (
              <View style={{ gap: 8 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {hubViewsCopy.chipsHeading}
                </Text>
                <View style={styles.actionsRow}>
                  {MOBILE_MEETING_SMART_CHIPS.map((chip) => (
                    <ChoiceChip
                      key={chip}
                      label={`${hubViewsCopy.chips[chip]} (${smartChipCounts[chip]})`}
                      selected={smartChip === chip}
                      onPress={() => setSmartChip(chip)}
                    />
                  ))}
                </View>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {hubViewsCopy.groupByLabel}
                </Text>
                <View style={styles.actionsRow}>
                  {MOBILE_MEETING_GROUP_MODES.map((mode) => (
                    <ChoiceChip
                      key={mode}
                      label={hubViewsCopy.groupModes[mode]}
                      selected={groupBy === mode}
                      onPress={() => setGroupBy(mode)}
                    />
                  ))}
                </View>
              </View>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          !isModuleDisabled && !isForbidden && meetingsQuery.isPending && !isReadOnly ? (
            <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
              <ActivityIndicator accessibilityLabel={t('meetings.loading')} />
              <Body tone="muted">{t('meetings.loading')}</Body>
            </View>
          ) : !isBlocked && smartChip !== 'all' && displayedItems.length > 0 && filteredDisplayedItems.length === 0 ? (
            <View style={{ gap: 8 }}>
              <Banner tone="info">
                <Body tone="muted">{hubViewsCopy.emptyFiltered}</Body>
              </Banner>
              <SecondaryButton
                label={hubViewsCopy.resetFilter}
                onPress={() => setSmartChip('all')}
              />
            </View>
          ) : !isModuleDisabled &&
            !isForbidden &&
            !isOffline &&
            !meetingsQuery.isError &&
            !(
              canRunTranscriptSearch(debouncedQuery) &&
              (transcriptHits.length > 0 || (transcriptSearchEnabled && transcriptSearchQuery.isPending))
            ) ? (
            <Banner tone="info">
              <Body tone="muted">
                {debouncedQuery
                  ? t('meetings.emptySearch', { query: debouncedQuery })
                  : t('meetings.empty')}
              </Body>
            </Banner>
          ) : undefined
        }
        ListFooterComponent={
          !isOffline && !isModuleDisabled && !isForbidden && meetingsQuery.hasNextPage ? (
            <View style={{ marginTop: 12 }}>
              <SecondaryButton
                label={meetingsQuery.isFetchingNextPage ? t('meetings.loadingMore') : t('meetings.loadMore')}
                busy={meetingsQuery.isFetchingNextPage}
                onPress={() => void meetingsQuery.fetchNextPage()}
              />
            </View>
          ) : undefined
        }
        renderItem={({ item }) => {
          const maybeRow = item as MobileMeetingListRow | MeetingListItem;
          if ('kind' in maybeRow && maybeRow.kind === 'header') {
            return (
              <View accessibilityRole="header" style={styles.row}>
                <SectionHeading>{maybeRow.title}</SectionHeading>
                <Badge label={String(maybeRow.count)} tone="info" />
              </View>
            );
          }
          const meeting =
            'kind' in maybeRow && maybeRow.kind === 'meeting' ? maybeRow.item : (maybeRow as MeetingListItem);
          const dateLabel = formatMeetingDateTime(meeting, locale);
          const durationLabel = formatMeetingDuration(meeting.lengthSeconds, locale);
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${meeting.title}${dateLabel ? `, ${dateLabel}` : ''}`}
              onPress={() => {
                setSelectedMeetingSummary(meeting);
                setSelectedSegmentId(null);
                setSelectedSearchQuery(null);
                setSelectedSeekSeconds(null);
                setSelectedMeetingId(meeting.id);
              }}
              style={[
                styles.card,
                {
                  minHeight: 48,
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                },
              ]}
            >
              <Text style={[styles.cardTitle, { color: palette.text }]}>{meeting.title}</Text>
              <View style={styles.actionsRow}>
                <Badge label={t(meetingVisibilityLabelKey(meeting.visibility))} tone="info" />
                <Badge
                  label={t(meetingStatusLabelKey(meeting.status))}
                  tone={meeting.status === 'error' ? 'danger' : meeting.status === 'completed' ? 'success' : 'info'}
                />
                {meeting.labels.map((label, idx) => (
                  <Badge key={`${meeting.id}-lbl-${idx}`} label={label} tone="info" />
                ))}
              </View>
              <Text style={[styles.meta, { color: palette.muted }]}>
                {durationLabel ? `${dateLabel} · ${durationLabel}` : dateLabel}
              </Text>
              {meeting.place ? (
                <Text style={[styles.meta, { color: palette.muted }]}>{meeting.place}</Text>
              ) : null}
            </Pressable>
          );
        }}
      />
      {!isBlocked && role !== 'viewer' ? (
        <QuickKnowledgeSearchModal
          key={`knowledge-search:${serverUrl}:${orgSlug}:${userId ?? ''}`}
          visible={knowledgeSearchOpen}
          serverUrl={serverUrl}
          orgId={resolvedOrgId}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          locale={locale}
          isReadOnly={isReadOnly}
          isBlocked={isBlocked}
          meetings={liveItems}
          cachedSnapshot={cachedSnapshot}
          onClose={() => setKnowledgeSearchOpen(false)}
          onOpenMeeting={handleOpenKnowledgeHit}
          onScopeRevoked={(reason) => {
            void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
            clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
            setKnowledgeSearchOpen(false);
            setChildRevocationReason(reason);
            setCachedSnapshot(null);
            setOpenActionsTotal(null);
          }}
        />
      ) : null}
      {reelOpen && !isBlocked && !isReadOnly && sessionBound ? (
        <HighlightReelModal
          key={`reel:${serverUrl}:${orgSlug}:${userId ?? ''}`}
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          locale={locale}
          meetings={liveItems}
          onClose={() => setReelOpen(false)}
          onOpenMeeting={handleOpenMeetingById}
        />
      ) : null}
      <PreMeetingBriefSheet
        key={`pre-brief-sheet:${serverUrl}:${orgSlug}:${userId ?? ''}`}
        visible={resolvedBriefSheetEvent !== null && !isBlocked}
        event={resolvedBriefSheetEvent}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        isReadOnly={isReadOnly}
        isRecordingActive={isRecordingActive}
        isPendingUpload={
          resolvedBriefSheetEvent !== null &&
          pendingAgendaIds.has(resolvedBriefSheetEvent.id.trim().toLowerCase())
        }
        cachedSnapshot={cachedSnapshot}
        onClose={() => setBriefSheetEvent(null)}
        onRecordNow={(event) => {
          setBriefSheetEvent(null);
          handleRecordUpcomingEvent(event);
        }}
        onScopeRevoked={(reason) => {
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId }).catch(() => undefined);
          clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
          setBriefSheetEvent(null);
          setChildRevocationReason(reason);
          setCachedSnapshot(null);
          setOpenActionsTotal(null);
        }}
      />
      <MeetingsPersonalSettingsModal
        visible={personalSettingsOpen && !isBlocked}
        serverUrl={serverUrl}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        isReadOnly={isReadOnly}
        onClose={() => setPersonalSettingsOpen(false)}
        onScopeRevoked={(reason) => {
          setChildRevocationReason(reason);
          setCachedSnapshot(null);
          setOpenActionsTotal(null);
          setPersonalSettingsOpen(false);
        }}
      />
      {canManageOrgAdmin ? (
        <MeetingsOrgAdminModal
          visible={orgAdminOpen && !isBlocked}
          serverUrl={serverUrl}
          orgSlug={orgSlug}
          userId={userId}
          role={role}
          locale={locale}
          isReadOnly={isReadOnly}
          onClose={() => setOrgAdminOpen(false)}
          onOpenMeeting={handleOpenMeetingById}
          onScopeRevoked={(reason) => {
            setChildRevocationReason(reason);
            setCachedSnapshot(null);
            setOpenActionsTotal(null);
            setOrgAdminOpen(false);
          }}
        />
      ) : null}
    </View>
  );
}
