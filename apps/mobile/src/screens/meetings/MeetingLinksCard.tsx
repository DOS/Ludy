// SPDX-License-Identifier: AGPL-3.0-only
// Mobile post-meeting entity linking card: inspect, add, and remove Customer/Deal/Project links,
// plus Vy's tainted contact/deal link proposals requiring explicit one-tap human confirmation (issue #9610, Refs #4889).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, Text, TextInput, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  addMeetingLink,
  loadMeetingLinkableProjects,
  loadMeetingLinks,
  loadMeetingLinkSuggestions,
  loadMeetingLinkTargets,
  loadMeetingPartyDeals,
  removeMeetingLink,
  searchMeetingParties,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  canManageMeetingLinks,
  canViewMeetingLinks,
  filterAddablePartyChoices,
  filterAddableProjectChoices,
  filterVisibleLinkSuggestions,
  meetingLinkKindLabelKey,
  PARTY_SEARCH_MIN_CHARS,
  PARTY_SEARCH_QUERY_MAX,
  resolveVyLinkSuggestionsAvailability,
  safeMeetingErrorKey,
  suggestionDismissKey,
  type MeetingAddableLinkKind,
  type MeetingDealPickerItem,
  type MeetingLinksSnapshot,
  type MeetingLinkSuggested,
  type MeetingLinkTargets,
  type MeetingPartyChoice,
  type MeetingProjectPickerItem,
  type ResolvedMeetingLink,
} from './model.ts';

export interface MeetingLinksCardProps {
  meetingId: string;
  hasTranscript: boolean;
  aiEnabled: boolean;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  isReadOnly: boolean;
  isDetailPending: boolean;
  hasLiveDetail: boolean;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

const PARTY_SEARCH_DEBOUNCE_MS = 300;

export function MeetingLinksCard(props: MeetingLinksCardProps) {
  const {
    meetingId,
    hasTranscript,
    aiEnabled,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    isReadOnly,
    isDetailPending,
    hasLiveDetail,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerTab, setPickerTab] = useState<MeetingAddableLinkKind>('party');
  const [partySearchText, setPartySearchText] = useState('');
  const [debouncedPartyQuery, setDebouncedPartyQuery] = useState('');
  const [projectFilterText, setProjectFilterText] = useState('');

  const [suggestionsRequested, setSuggestionsRequested] = useState(false);
  const [dismissedKeys, setDismissedKeys] = useState<ReadonlySet<string>>(() => new Set());

  const [addingKey, setAddingKey] = useState<string | null>(null);
  const [removingLinkId, setRemovingLinkId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scopeRef = useRef(currentScope);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    actingRef.current = false;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setPickerOpen(false);
    setPickerTab('party');
    setPartySearchText('');
    setDebouncedPartyQuery('');
    setProjectFilterText('');
    setSuggestionsRequested(false);
    setDismissedKeys(new Set());
    setAddingKey(null);
    setRemovingLinkId(null);
    setFeedback(null);
  }, [currentScope]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const stillValid =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!stillValid && mountedRef.current) {
        setPickerOpen(false);
        setSuggestionsRequested(false);
      }
    });
  }, [serverUrl, orgSlug, userId]);

  useEffect(() => {
    const trimmed = partySearchText.trim();
    if (trimmed.length < PARTY_SEARCH_MIN_CHARS) {
      setDebouncedPartyQuery('');
      return;
    }
    const timer = setTimeout(() => {
      if (mountedRef.current) {
        setDebouncedPartyQuery(trimmed);
      }
    }, PARTY_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [partySearchText]);

  const canView = canViewMeetingLinks({ role });
  const canManage = canManageMeetingLinks({ isRecorder, role, isReadOnly: false });
  const vyAvailability = resolveVyLinkSuggestionsAvailability({
    isRecorder,
    role,
    hasTranscript,
    aiEnabled,
    isReadOnly,
  });

  useEffect(() => {
    if (isReadOnly || !canManage) {
      setPickerOpen(false);
    }
  }, [isReadOnly, canManage]);

  useEffect(() => {
    if (vyAvailability !== 'available') {
      setSuggestionsRequested(false);
    }
  }, [vyAvailability]);

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (bound === null || bound === userId)
    );
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function formatOutcomeError(outcome: {
    reason: MeetingActionFailureReason;
    retryAfterSeconds?: number | null;
  }): string {
    if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
      return t('meetings.detail.error.rateLimitedWait', {
        seconds: String(outcome.retryAfterSeconds),
      });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  const linksQueryKey = useMemo(
    () => ['meetings', 'links', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const linksQuery = useQuery<MeetingLinksSnapshot, QueryReasonError>({
    queryKey: linksQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingLinks(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, role },
      );

      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }

      return outcome.value;
    },
    enabled: canView && !isReadOnly && hasLiveDetail,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const links = useMemo(() => linksQuery.data?.links ?? [], [linksQuery.data]);
  const linkedPartyIds = useMemo(
    () => links.filter((link) => link.kind === 'party').map((link) => link.targetId),
    [links],
  );
  const existingDealLink = useMemo(
    () => links.find((link) => link.kind === 'deal') ?? null,
    [links],
  );
  const existingProjectLink = useMemo(
    () => links.find((link) => link.kind === 'project') ?? null,
    [links],
  );

  const linkTargetsQueryKey = useMemo(
    () => ['meetings', 'link-targets', serverUrl, orgSlug, userId ?? ''] as const,
    [serverUrl, orgSlug, userId],
  );

  const linkTargetsQuery = useQuery<MeetingLinkTargets, Error>({
    queryKey: linkTargetsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const targets = await loadMeetingLinkTargets({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      return targets;
    },
    enabled: pickerOpen && canManage && !isReadOnly && hasLiveDetail,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const partySearchQuery = useQuery<MeetingPartyChoice[], QueryReasonError>({
    queryKey: ['meetings', 'link-party-search', serverUrl, orgSlug, userId ?? '', debouncedPartyQuery],
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await searchMeetingParties(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { query: debouncedPartyQuery, isRecorder, role, limit: 10 },
      );
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }
      return outcome.value;
    },
    enabled:
      pickerOpen &&
      pickerTab === 'party' &&
      canManage &&
      !isReadOnly &&
      hasLiveDetail &&
      debouncedPartyQuery.length >= PARTY_SEARCH_MIN_CHARS,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const linkedPartyKey = linkedPartyIds.join(',');
  const partyDealsQuery = useQuery<MeetingDealPickerItem[], QueryReasonError>({
    queryKey: ['meetings', 'link-party-deals', serverUrl, orgSlug, userId ?? '', linkedPartyKey],
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingPartyDeals(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { partyIds: linkedPartyIds, isRecorder, role },
      );
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }
      return outcome.value;
    },
    enabled:
      pickerOpen &&
      pickerTab === 'deal' &&
      !existingDealLink &&
      linkedPartyIds.length > 0 &&
      canManage &&
      !isReadOnly &&
      hasLiveDetail,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const projectsQuery = useQuery<MeetingProjectPickerItem[], QueryReasonError>({
    queryKey: ['meetings', 'link-projects', serverUrl, orgSlug, userId ?? ''],
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingLinkableProjects(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { isRecorder, role },
      );
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }
      return outcome.value;
    },
    enabled:
      pickerOpen &&
      pickerTab === 'project' &&
      !existingProjectLink &&
      canManage &&
      !isReadOnly &&
      hasLiveDetail,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const suggestionsQueryKey = useMemo(
    () => ['meetings', 'link-suggestions', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const suggestionsQuery = useQuery<MeetingLinkSuggested, QueryReasonError>({
    queryKey: suggestionsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingLinkSuggestions(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, isRecorder, role, hasTranscript, aiEnabled },
      );
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }
      return outcome.value;
    },
    enabled:
      suggestionsRequested &&
      vyAvailability === 'available' &&
      !isReadOnly &&
      hasLiveDetail,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    let matchedRevoked: Error | null = null;
    let matchedNotFound: Error | null = null;
    if (
      linksQuery.error &&
      (linksQuery.error.reason === 'module-disabled' || linksQuery.error.reason === 'auth')
    ) {
      matchedRevoked = linksQuery.error;
    } else if (suggestionsQuery.error && suggestionsQuery.error.reason === 'module-disabled') {
      matchedRevoked = suggestionsQuery.error;
    }
    if (linksQuery.error && linksQuery.error.reason === 'not-found') {
      matchedNotFound = linksQuery.error;
    } else if (suggestionsQuery.error && suggestionsQuery.error.reason === 'not-found') {
      matchedNotFound = suggestionsQuery.error;
    }
    if (matchedRevoked && matchedRevoked !== revokedErrRef.current) {
      revokedErrRef.current = matchedRevoked;
      onScopeRevoked();
    } else if (!matchedRevoked) {
      revokedErrRef.current = null;
    }
    if (matchedNotFound && matchedNotFound !== notFoundErrRef.current) {
      notFoundErrRef.current = matchedNotFound;
      onMeetingNotFound();
    } else if (!matchedNotFound) {
      notFoundErrRef.current = null;
    }
  }, [linksQuery.error, suggestionsQuery.error, onScopeRevoked, onMeetingNotFound]);

  const recentPartyChoices = useMemo(
    () =>
      filterAddablePartyChoices({
        candidates: linkTargetsQuery.data?.parties,
        existingLinks: links,
      }),
    [linkTargetsQuery.data?.parties, links],
  );

  const searchedPartyChoices = useMemo(
    () =>
      filterAddablePartyChoices({
        candidates: partySearchQuery.data,
        existingLinks: links,
      }),
    [partySearchQuery.data, links],
  );

  const availableProjects = useMemo(() => {
    const primary = projectsQuery.data;
    const fallbackTargets =
      projectsQuery.isError && projectsQuery.error?.reason !== 'projects-module-disabled'
        ? (linkTargetsQuery.data?.projects ?? []).map((p) => ({
            id: p.id,
            name: p.name,
            status: 'active',
          }))
        : [];
    const source = primary && primary.length > 0 ? primary : fallbackTargets;
    return filterAddableProjectChoices({
      projects: source,
      query: projectFilterText,
      existingProjectId: existingProjectLink?.targetId ?? null,
    });
  }, [
    projectsQuery.data,
    projectsQuery.isError,
    projectsQuery.error,
    linkTargetsQuery.data?.projects,
    projectFilterText,
    existingProjectLink?.targetId,
  ]);

  const visibleSuggestions = useMemo(
    () =>
      filterVisibleLinkSuggestions({
        suggested: suggestionsQuery.data,
        existingLinks: links,
        dismissedKeys,
      }),
    [suggestionsQuery.data, links, dismissedKeys],
  );

  const anyBusy = addingKey !== null || removingLinkId !== null;
  const actionsDisabled =
    isReadOnly || isDetailPending || !hasLiveDetail || (canView && linksQuery.isPending);

  async function invalidateAfterLinkMutation(startEpoch: number): Promise<void> {
    if (!isSameTenantSessionEpoch(startEpoch)) return;
    await Promise.all([
      qc.invalidateQueries({ queryKey: linksQueryKey, exact: true }),
      qc.invalidateQueries({ queryKey: suggestionsQueryKey, exact: true }),
      qc.invalidateQueries({
        queryKey: ['meetings', 'speaker-links', serverUrl, orgSlug, userId ?? '', meetingId],
        exact: true,
      }),
      qc.invalidateQueries({
        queryKey: ['meetings', 'context-history', serverUrl, orgSlug, userId ?? '', meetingId],
        exact: true,
      }),
      qc.invalidateQueries({
        queryKey: ['meetings', 'brief-facts', serverUrl, orgSlug, userId ?? '', meetingId],
        exact: true,
      }),
      qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
      qc.invalidateQueries({ queryKey: ['meetings', 'list', serverUrl, orgSlug] }),
    ]);
  }

  async function handleAddLink(kind: MeetingAddableLinkKind, targetId: string, displayName: string) {
    if (actingRef.current || anyBusy || actionsDisabled || !canManage) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const opKey = `${kind}:${targetId}`;
    actingRef.current = true;
    setAddingKey(opKey);
    setFeedback(null);

    try {
      const outcome = await addMeetingLink(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          kind,
          targetId,
          isRecorder,
          role,
        },
      );

      if (!outcome.ok) {
        if (
          (outcome.reason === 'meeting-has-deal' || outcome.reason === 'meeting-has-project') &&
          isSameTenantSessionEpoch(startEpoch)
        ) {
          await invalidateAfterLinkMutation(startEpoch);
        }
        if (!isSameTenantEpoch(activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked();
        } else if (outcome.reason === 'not-found') {
          onMeetingNotFound();
        }
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      // Always invalidate caches under tenant-session epoch even if screen unmounted mid-mutation.
      await invalidateAfterLinkMutation(startEpoch);
      if (!isSameTenantEpoch(activeScope, startEpoch)) return;

      const kindLabel = t(meetingLinkKindLabelKey(kind));
      if (kind === 'party') {
        setPartySearchText('');
        setDebouncedPartyQuery('');
      } else if (kind === 'project') {
        setProjectFilterText('');
      }
      setFeedback({
        tone: 'info',
        text: t('meetings.detail.links.addedSuccess', {
          kind: kindLabel,
          name: displayName || t('meetings.detail.links.unnamed'),
        }),
      });
    } finally {
      if (scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setAddingKey(null);
        }
      }
    }
  }

  async function handleExecuteRemoveLink(
    link: ResolvedMeetingLink,
    activeScope: string,
    startEpoch: number,
  ) {
    if (!isSameTenantEpoch(activeScope, startEpoch) || actingRef.current || anyBusy || !canManage) {
      return;
    }
    actingRef.current = true;
    setRemovingLinkId(link.id);
    setFeedback(null);

    try {
      const outcome = await removeMeetingLink(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          linkId: link.id,
          isRecorder,
          role,
          confirmed: true,
        },
      );

      if (!outcome.ok) {
        if (outcome.reason === 'link-not-found') {
          await invalidateAfterLinkMutation(startEpoch);
        }
        if (!isSameTenantEpoch(activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked();
        } else if (outcome.reason === 'not-found') {
          onMeetingNotFound();
        }
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      await invalidateAfterLinkMutation(startEpoch);
      if (!isSameTenantEpoch(activeScope, startEpoch)) return;

      const kindLabel = t(meetingLinkKindLabelKey(link.kind));
      const name = link.displayName ?? t('meetings.detail.links.unnamed');
      setFeedback({
        tone: 'info',
        text: t('meetings.detail.links.removedSuccess', { kind: kindLabel, name }),
      });
    } finally {
      if (scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setRemovingLinkId(null);
        }
      }
    }
  }

  function handleConfirmRemoveLink(link: ResolvedMeetingLink) {
    if (!canManage || actionsDisabled || anyBusy || actingRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const kindLabel = t(meetingLinkKindLabelKey(link.kind));
    const name = link.displayName ?? t('meetings.detail.links.unnamed');
    Alert.alert(
      t('meetings.detail.links.removeConfirmTitle'),
      t('meetings.detail.links.removeConfirmBody', { kind: kindLabel, name }),
      [
        { text: t('meetings.detail.links.removeCancel'), style: 'cancel' },
        {
          text: t('meetings.detail.links.removeConfirmAction'),
          style: 'destructive',
          onPress: () => {
            void handleExecuteRemoveLink(link, activeScope, startEpoch);
          },
        },
      ],
    );
  }

  function handleDismissSuggestion(kind: 'party' | 'deal', targetId: string) {
    const key = suggestionDismissKey(kind, targetId);
    setDismissedKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }

  function handleRequestSuggestions() {
    if (vyAvailability !== 'available' || actionsDisabled) return;
    setFeedback(null);
    if (!suggestionsRequested) {
      setSuggestionsRequested(true);
    } else {
      setDismissedKeys(new Set());
      void suggestionsQuery.refetch();
    }
  }

  const crmDisabledForSearch =
    partySearchQuery.isError && partySearchQuery.error?.reason === 'crm-module-disabled';
  const crmDisabledForDeals =
    partyDealsQuery.isError && partyDealsQuery.error?.reason === 'crm-module-disabled';
  const projectsDisabled =
    projectsQuery.isError && projectsQuery.error?.reason === 'projects-module-disabled';

  const suggestionItemsCount =
    (visibleSuggestions?.parties.length ?? 0) + (visibleSuggestions?.deals.length ?? 0);

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.links.heading')}</SectionHeading>
        {canManage ? (
          <SecondaryButton
            label={
              pickerOpen
                ? t('meetings.detail.links.closeAddButton')
                : t('meetings.detail.links.addButton')
            }
            accessibilityLabel={
              pickerOpen
                ? t('meetings.detail.links.closeAddButton')
                : t('meetings.detail.links.addA11y')
            }
            expanded={pickerOpen}
            disabled={actionsDisabled || anyBusy}
            onPress={() => {
              setFeedback(null);
              setPickerOpen((open) => !open);
            }}
          />
        ) : null}
      </View>

      {!canView ? (
        <Body tone="muted">{t('meetings.detail.links.viewerRestricted')}</Body>
      ) : (
        <>
          {isReadOnly ? (
            <Body tone="muted">{t('meetings.detail.links.offlineNote')}</Body>
          ) : null}

          {linksQuery.isPending && !isReadOnly && hasLiveDetail ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              <ActivityIndicator accessibilityLabel={t('meetings.detail.links.loading')} />
              <Body tone="muted">{t('meetings.detail.links.loading')}</Body>
            </View>
          ) : null}

          {linksQuery.isError &&
          !isReadOnly &&
          linksQuery.error?.reason !== 'module-disabled' &&
          linksQuery.error?.reason !== 'auth' &&
          linksQuery.error?.reason !== 'not-found' ? (
            <View style={{ gap: 8 }}>
              <Banner tone="danger">
                <Body tone="danger">
                  {linksQuery.error?.reason
                    ? formatOutcomeError({
                        reason: linksQuery.error.reason,
                        retryAfterSeconds: linksQuery.error.retryAfterSeconds,
                      })
                    : t('meetings.detail.links.loadError')}
                </Body>
              </Banner>
              <SecondaryButton
                label={t('meetings.detail.links.retry')}
                onPress={() => void linksQuery.refetch()}
              />
            </View>
          ) : null}

          {!linksQuery.isPending && !linksQuery.isError && links.length === 0 ? (
            <Body tone="muted">{t('meetings.detail.links.empty')}</Body>
          ) : null}

          {links.length > 0 ? (
            <View style={{ gap: 8 }}>
              {links.map((link) => {
                const kindLabel = t(meetingLinkKindLabelKey(link.kind));
                const name = link.displayName ?? t('meetings.detail.links.unnamed');
                const isRemoving = removingLinkId === link.id;
                return (
                  <View
                    key={link.id}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      paddingVertical: 6,
                      borderBottomWidth: 1,
                      borderBottomColor: palette.border,
                    }}
                  >
                    <View style={{ flex: 1, gap: 4 }}>
                      <Badge label={kindLabel} tone="info" />
                      <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                        {name}
                      </Text>
                    </View>
                    {canManage ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t('meetings.detail.links.removeA11y', {
                          kind: kindLabel,
                          name,
                        })}
                        accessibilityState={{
                          disabled: actionsDisabled || anyBusy,
                          busy: isRemoving,
                        }}
                        disabled={actionsDisabled || anyBusy}
                        onPress={() => handleConfirmRemoveLink(link)}
                        style={{
                          minHeight: 48,
                          minWidth: 64,
                          paddingHorizontal: 14,
                          borderRadius: 10,
                          borderWidth: 1,
                          borderColor: palette.danger,
                          alignItems: 'center',
                          justifyContent: 'center',
                          opacity: actionsDisabled || anyBusy ? 0.55 : 1,
                        }}
                      >
                        {isRemoving ? (
                          <ActivityIndicator
                            color={palette.danger}
                            accessibilityLabel={t('meetings.detail.links.removing')}
                          />
                        ) : (
                          <Text style={{ fontSize: 14, fontWeight: '600', color: palette.danger }}>
                            {t('meetings.detail.links.removeButton')}
                          </Text>
                        )}
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}

          {canManage && vyAvailability === 'available' ? (
            <View
              style={{
                borderWidth: 1,
                borderStyle: 'dashed',
                borderColor: palette.border,
                borderRadius: 10,
                padding: 12,
                gap: 8,
              }}
            >
              <View style={styles.row}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                  {t('meetings.detail.links.vy.heading')}
                </Text>
                <Badge label={t('meetings.detail.links.vy.taintedBadge')} tone="warn" />
              </View>
              <Body tone="muted">{t('meetings.detail.links.vy.note')}</Body>

              <SecondaryButton
                label={
                  suggestionsRequested
                    ? t('meetings.detail.links.vy.refreshButton')
                    : t('meetings.detail.links.vy.button')
                }
                busy={suggestionsQuery.isFetching}
                disabled={actionsDisabled || anyBusy || suggestionsQuery.isFetching}
                onPress={handleRequestSuggestions}
              />

              {suggestionsRequested && suggestionsQuery.isPending ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <ActivityIndicator accessibilityLabel={t('meetings.detail.links.vy.loading')} />
                  <Body tone="muted">{t('meetings.detail.links.vy.loading')}</Body>
                </View>
              ) : null}

              {suggestionsRequested &&
              suggestionsQuery.isError &&
              suggestionsQuery.error?.reason !== 'module-disabled' &&
              suggestionsQuery.error?.reason !== 'not-found' ? (
                <Banner tone="warn">
                  <Body tone="warning">
                    {suggestionsQuery.error?.reason === 'ai-budget'
                      ? t('meetings.detail.links.vy.budgetNotice')
                      : suggestionsQuery.error?.reason === 'auth'
                        ? t('meetings.detail.error.forbidden')
                        : t('meetings.detail.links.vy.failedNotice')}
                  </Body>
                </Banner>
              ) : null}

              {suggestionsRequested &&
              !suggestionsQuery.isPending &&
              !suggestionsQuery.isError &&
              visibleSuggestions ? (
                <>
                  {visibleSuggestions.ai === 'budget' ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.detail.links.vy.budgetNotice')}</Body>
                    </Banner>
                  ) : visibleSuggestions.ai === 'busy' ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.detail.links.vy.busyNotice')}</Body>
                    </Banner>
                  ) : visibleSuggestions.ai === 'failed' ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.detail.links.vy.failedNotice')}</Body>
                    </Banner>
                  ) : null}

                  {suggestionItemsCount === 0 ? (
                    <Body tone="muted">{t('meetings.detail.links.vy.empty')}</Body>
                  ) : (
                    <View style={{ gap: 10 }}>
                      {visibleSuggestions.parties.map((party) => {
                        const partyKindLabel = t('meetings.detail.links.kind.party');
                        const opKey = `party:${party.partyId}`;
                        const busyThis = addingKey === opKey;
                        const detailParts: string[] = [];
                        if (party.invited) {
                          detailParts.push(t('meetings.detail.links.vy.invited'));
                        }
                        if (party.mentions > 0) {
                          detailParts.push(
                            t('meetings.detail.links.vy.mentions', {
                              count: String(party.mentions),
                            }),
                          );
                        }
                        return (
                          <View
                            key={opKey}
                            style={{
                              borderWidth: 1,
                              borderColor: palette.border,
                              borderRadius: 10,
                              padding: 10,
                              backgroundColor: palette.background,
                              gap: 8,
                            }}
                          >
                            <View style={{ gap: 2 }}>
                              <Badge label={partyKindLabel} tone="info" />
                              <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                                {party.name}
                              </Text>
                              {detailParts.length > 0 ? (
                                <Text style={[styles.meta, { color: palette.muted }]}>
                                  {detailParts.join(', ')}
                                </Text>
                              ) : null}
                            </View>
                            <View style={styles.actionsRow}>
                              <PrimaryButton
                                label={
                                  busyThis
                                    ? t('meetings.detail.links.linking')
                                    : t('meetings.detail.links.vy.confirmAction')
                                }
                                accessibilityLabel={t('meetings.detail.links.vy.confirmA11y', {
                                  kind: partyKindLabel,
                                  name: party.name,
                                })}
                                busy={busyThis}
                                disabled={actionsDisabled || anyBusy}
                                onPress={() => void handleAddLink('party', party.partyId, party.name)}
                              />
                              <SecondaryButton
                                label={t('meetings.detail.links.vy.dismissAction')}
                                accessibilityLabel={t('meetings.detail.links.vy.dismissA11y', {
                                  kind: partyKindLabel,
                                  name: party.name,
                                })}
                                disabled={anyBusy}
                                onPress={() => handleDismissSuggestion('party', party.partyId)}
                              />
                            </View>
                          </View>
                        );
                      })}

                      {visibleSuggestions.deals.map((deal) => {
                        const dealKindLabel = t('meetings.detail.links.kind.deal');
                        const displayName = deal.partyName
                          ? `${deal.title} (${deal.partyName})`
                          : deal.title;
                        const opKey = `deal:${deal.dealId}`;
                        const busyThis = addingKey === opKey;
                        const subtitle = [
                          deal.partyName,
                          deal.invited ? t('meetings.detail.links.vy.invited') : null,
                        ]
                          .filter(Boolean)
                          .join(', ');
                        return (
                          <View
                            key={opKey}
                            style={{
                              borderWidth: 1,
                              borderColor: palette.border,
                              borderRadius: 10,
                              padding: 10,
                              backgroundColor: palette.background,
                              gap: 8,
                            }}
                          >
                            <View style={{ gap: 2 }}>
                              <Badge label={dealKindLabel} tone="info" />
                              <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                                {deal.title}
                              </Text>
                              {subtitle ? (
                                <Text style={[styles.meta, { color: palette.muted }]}>{subtitle}</Text>
                              ) : null}
                            </View>
                            <View style={styles.actionsRow}>
                              <PrimaryButton
                                label={
                                  busyThis
                                    ? t('meetings.detail.links.linking')
                                    : t('meetings.detail.links.vy.confirmAction')
                                }
                                accessibilityLabel={t('meetings.detail.links.vy.confirmA11y', {
                                  kind: dealKindLabel,
                                  name: displayName,
                                })}
                                busy={busyThis}
                                disabled={actionsDisabled || anyBusy}
                                onPress={() => void handleAddLink('deal', deal.dealId, displayName)}
                              />
                              <SecondaryButton
                                label={t('meetings.detail.links.vy.dismissAction')}
                                accessibilityLabel={t('meetings.detail.links.vy.dismissA11y', {
                                  kind: dealKindLabel,
                                  name: displayName,
                                })}
                                disabled={anyBusy}
                                onPress={() => handleDismissSuggestion('deal', deal.dealId)}
                              />
                            </View>
                          </View>
                        );
                      })}
                    </View>
                  )}
                </>
              ) : null}
            </View>
          ) : null}

          {canManage && pickerOpen && !isReadOnly ? (
            <View
              style={{
                borderWidth: 1,
                borderColor: palette.border,
                borderRadius: 10,
                padding: 12,
                backgroundColor: palette.background,
                gap: 10,
              }}
            >
              <View accessibilityRole="tablist" style={styles.actionsRow}>
                <ChoiceChip
                  label={t('meetings.detail.links.tab.party')}
                  accessibilityRole="tab"
                  selected={pickerTab === 'party'}
                  onPress={() => setPickerTab('party')}
                />
                <ChoiceChip
                  label={t('meetings.detail.links.tab.deal')}
                  accessibilityRole="tab"
                  selected={pickerTab === 'deal'}
                  onPress={() => setPickerTab('deal')}
                />
                <ChoiceChip
                  label={t('meetings.detail.links.tab.project')}
                  accessibilityRole="tab"
                  selected={pickerTab === 'project'}
                  onPress={() => setPickerTab('project')}
                />
              </View>

              {pickerTab === 'party' ? (
                <View style={{ gap: 8 }}>
                  <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                    {t('meetings.detail.links.partySearchLabel')}
                  </Text>
                  <TextInput
                    accessibilityLabel={t('meetings.detail.links.partySearchLabel')}
                    value={partySearchText}
                    onChangeText={setPartySearchText}
                    maxLength={PARTY_SEARCH_QUERY_MAX}
                    editable={!actionsDisabled && !anyBusy}
                    placeholder={t('meetings.detail.links.partySearchPlaceholder')}
                    placeholderTextColor={palette.muted}
                    style={[
                      styles.input,
                      {
                        borderColor: palette.border,
                        color: palette.text,
                        backgroundColor: palette.surface,
                      },
                    ]}
                  />

                  {crmDisabledForSearch ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.detail.links.partyCrmDisabled')}</Body>
                    </Banner>
                  ) : debouncedPartyQuery.length >= PARTY_SEARCH_MIN_CHARS ? (
                    partySearchQuery.isPending ? (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                        <ActivityIndicator
                          accessibilityLabel={t('meetings.detail.links.partySearching')}
                        />
                        <Body tone="muted">{t('meetings.detail.links.partySearching')}</Body>
                      </View>
                    ) : partySearchQuery.isError ? (
                      <Banner tone="danger">
                        <Body tone="danger">
                          {partySearchQuery.error?.reason
                            ? formatOutcomeError({
                                reason: partySearchQuery.error.reason,
                                retryAfterSeconds: partySearchQuery.error.retryAfterSeconds,
                              })
                            : t('meetings.detail.links.loadError')}
                        </Body>
                      </Banner>
                    ) : searchedPartyChoices.length === 0 ? (
                      <Body tone="muted">{t('meetings.detail.links.partyNoMatches')}</Body>
                    ) : (
                      <View style={{ gap: 6 }}>
                        {searchedPartyChoices.map((party) => {
                          const opKey = `party:${party.id}`;
                          const busyThis = addingKey === opKey;
                          const partyKindLabel = t('meetings.detail.links.kind.party');
                          return (
                            <Pressable
                              key={party.id}
                              accessibilityRole="button"
                              accessibilityLabel={t('meetings.detail.links.linkItemA11y', {
                                kind: partyKindLabel,
                                name: party.name,
                              })}
                              accessibilityState={{
                                disabled: actionsDisabled || anyBusy,
                                busy: busyThis,
                              }}
                              disabled={actionsDisabled || anyBusy}
                              onPress={() => void handleAddLink('party', party.id, party.name)}
                              style={{
                                minHeight: 48,
                                flexDirection: 'row',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 10,
                                borderWidth: 1,
                                borderColor: palette.border,
                                borderRadius: 10,
                                paddingHorizontal: 12,
                                paddingVertical: 8,
                                opacity: actionsDisabled || anyBusy ? 0.55 : 1,
                              }}
                            >
                              <View style={{ flex: 1 }}>
                                <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                                  {party.name}
                                </Text>
                                {party.taxCode ? (
                                  <Text style={[styles.meta, { color: palette.muted }]}>
                                    {party.taxCode}
                                  </Text>
                                ) : null}
                              </View>
                              {busyThis ? (
                                <ActivityIndicator color={palette.primary} />
                              ) : (
                                <Text style={{ fontSize: 14, fontWeight: '600', color: palette.primary }}>
                                  {t('meetings.detail.links.linkAction')}
                                </Text>
                              )}
                            </Pressable>
                          );
                        })}
                      </View>
                    )
                  ) : null}

                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600', marginTop: 4 }]}>
                    {t('meetings.detail.links.partyRecentHeading')}
                  </Text>
                  {linkTargetsQuery.isPending ? (
                    <Body tone="muted">{t('meetings.detail.links.partyLoadingRecent')}</Body>
                  ) : recentPartyChoices.length === 0 ? (
                    <Body tone="muted">{t('meetings.detail.links.partyRecentEmpty')}</Body>
                  ) : (
                    <View style={{ gap: 6 }}>
                      {recentPartyChoices.map((party) => {
                        const opKey = `party:${party.id}`;
                        const busyThis = addingKey === opKey;
                        const partyKindLabel = t('meetings.detail.links.kind.party');
                        return (
                          <Pressable
                            key={party.id}
                            accessibilityRole="button"
                            accessibilityLabel={t('meetings.detail.links.linkItemA11y', {
                              kind: partyKindLabel,
                              name: party.name,
                            })}
                            accessibilityState={{
                              disabled: actionsDisabled || anyBusy,
                              busy: busyThis,
                            }}
                            disabled={actionsDisabled || anyBusy}
                            onPress={() => void handleAddLink('party', party.id, party.name)}
                            style={{
                              minHeight: 48,
                              flexDirection: 'row',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 10,
                              borderWidth: 1,
                              borderColor: palette.border,
                              borderRadius: 10,
                              paddingHorizontal: 12,
                              paddingVertical: 8,
                              opacity: actionsDisabled || anyBusy ? 0.55 : 1,
                            }}
                          >
                            <Text style={[styles.body, { color: palette.text, flex: 1 }]}>
                              {party.name}
                            </Text>
                            {busyThis ? (
                              <ActivityIndicator color={palette.primary} />
                            ) : (
                              <Text style={{ fontSize: 14, fontWeight: '600', color: palette.primary }}>
                                {t('meetings.detail.links.linkAction')}
                              </Text>
                            )}
                          </Pressable>
                        );
                      })}
                    </View>
                  )}
                </View>
              ) : null}

              {pickerTab === 'deal' ? (
                <View style={{ gap: 8 }}>
                  {existingDealLink ? (
                    <Body tone="muted">{t('meetings.detail.links.dealAlreadyLinked')}</Body>
                  ) : linkedPartyIds.length === 0 ? (
                    <Body tone="muted">{t('meetings.detail.links.dealNeedParty')}</Body>
                  ) : crmDisabledForDeals || linksQuery.data?.crmUnavailable ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.detail.links.dealCrmDisabled')}</Body>
                    </Banner>
                  ) : partyDealsQuery.isPending ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <ActivityIndicator accessibilityLabel={t('meetings.detail.links.dealLoading')} />
                      <Body tone="muted">{t('meetings.detail.links.dealLoading')}</Body>
                    </View>
                  ) : partyDealsQuery.isError ? (
                    <Banner tone="danger">
                      <Body tone="danger">
                        {partyDealsQuery.error?.reason
                          ? formatOutcomeError({
                              reason: partyDealsQuery.error.reason,
                              retryAfterSeconds: partyDealsQuery.error.retryAfterSeconds,
                            })
                          : t('meetings.detail.links.loadError')}
                      </Body>
                    </Banner>
                  ) : (partyDealsQuery.data?.length ?? 0) === 0 ? (
                    <Body tone="muted">{t('meetings.detail.links.dealEmpty')}</Body>
                  ) : (
                    <View style={{ gap: 6 }}>
                      {(partyDealsQuery.data ?? []).map((deal) => {
                        const opKey = `deal:${deal.id}`;
                        const busyThis = addingKey === opKey;
                        const dealKindLabel = t('meetings.detail.links.kind.deal');
                        const displayName = deal.partyName
                          ? `${deal.title} (${deal.partyName})`
                          : deal.title;
                        return (
                          <Pressable
                            key={deal.id}
                            accessibilityRole="button"
                            accessibilityLabel={t('meetings.detail.links.linkItemA11y', {
                              kind: dealKindLabel,
                              name: displayName,
                            })}
                            accessibilityState={{
                              disabled: actionsDisabled || anyBusy,
                              busy: busyThis,
                            }}
                            disabled={actionsDisabled || anyBusy}
                            onPress={() => void handleAddLink('deal', deal.id, displayName)}
                            style={{
                              minHeight: 48,
                              flexDirection: 'row',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 10,
                              borderWidth: 1,
                              borderColor: palette.border,
                              borderRadius: 10,
                              paddingHorizontal: 12,
                              paddingVertical: 8,
                              opacity: actionsDisabled || anyBusy ? 0.55 : 1,
                            }}
                          >
                            <View style={{ flex: 1 }}>
                              <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                                {deal.title}
                              </Text>
                              {deal.partyName ? (
                                <Text style={[styles.meta, { color: palette.muted }]}>
                                  {deal.partyName}
                                </Text>
                              ) : null}
                            </View>
                            {busyThis ? (
                              <ActivityIndicator color={palette.primary} />
                            ) : (
                              <Text style={{ fontSize: 14, fontWeight: '600', color: palette.primary }}>
                                {t('meetings.detail.links.linkAction')}
                              </Text>
                            )}
                          </Pressable>
                        );
                      })}
                    </View>
                  )}
                </View>
              ) : null}

              {pickerTab === 'project' ? (
                <View style={{ gap: 8 }}>
                  {existingProjectLink ? (
                    <Body tone="muted">{t('meetings.detail.links.projectAlreadyLinked')}</Body>
                  ) : projectsDisabled || linksQuery.data?.projectsUnavailable ? (
                    <Banner tone="warn">
                      <Body tone="warning">{t('meetings.detail.links.projectDisabled')}</Body>
                    </Banner>
                  ) : projectsQuery.isPending ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <ActivityIndicator
                        accessibilityLabel={t('meetings.detail.links.projectLoading')}
                      />
                      <Body tone="muted">{t('meetings.detail.links.projectLoading')}</Body>
                    </View>
                  ) : projectsQuery.isError && availableProjects.length === 0 ? (
                    <View style={{ gap: 8 }}>
                      <Banner tone="danger">
                        <Body tone="danger">
                          {projectsQuery.error?.reason
                            ? formatOutcomeError({
                                reason: projectsQuery.error.reason,
                                retryAfterSeconds: projectsQuery.error.retryAfterSeconds,
                              })
                            : t('meetings.detail.links.loadError')}
                        </Body>
                      </Banner>
                      <SecondaryButton
                        label={t('meetings.detail.links.retry')}
                        onPress={() => void projectsQuery.refetch()}
                      />
                    </View>
                  ) : (
                    <>
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('meetings.detail.links.projectSearchLabel')}
                      </Text>
                      <TextInput
                        accessibilityLabel={t('meetings.detail.links.projectSearchLabel')}
                        value={projectFilterText}
                        onChangeText={setProjectFilterText}
                        maxLength={120}
                        editable={!actionsDisabled && !anyBusy}
                        placeholder={t('meetings.detail.links.projectSearchPlaceholder')}
                        placeholderTextColor={palette.muted}
                        style={[
                          styles.input,
                          {
                            borderColor: palette.border,
                            color: palette.text,
                            backgroundColor: palette.surface,
                          },
                        ]}
                      />
                      {availableProjects.length === 0 ? (
                        <Body tone="muted">{t('meetings.detail.links.projectEmpty')}</Body>
                      ) : (
                        <View style={{ gap: 6 }}>
                          {availableProjects.map((project) => {
                            const opKey = `project:${project.id}`;
                            const busyThis = addingKey === opKey;
                            const projectKindLabel = t('meetings.detail.links.kind.project');
                            return (
                              <Pressable
                                key={project.id}
                                accessibilityRole="button"
                                accessibilityLabel={t('meetings.detail.links.linkItemA11y', {
                                  kind: projectKindLabel,
                                  name: project.name,
                                })}
                                accessibilityState={{
                                  disabled: actionsDisabled || anyBusy,
                                  busy: busyThis,
                                }}
                                disabled={actionsDisabled || anyBusy}
                                onPress={() => void handleAddLink('project', project.id, project.name)}
                                style={{
                                  minHeight: 48,
                                  flexDirection: 'row',
                                  alignItems: 'center',
                                  justifyContent: 'space-between',
                                  gap: 10,
                                  borderWidth: 1,
                                  borderColor: palette.border,
                                  borderRadius: 10,
                                  paddingHorizontal: 12,
                                  paddingVertical: 8,
                                  opacity: actionsDisabled || anyBusy ? 0.55 : 1,
                                }}
                              >
                                <Text style={[styles.body, { color: palette.text, flex: 1 }]}>
                                  {project.name}
                                </Text>
                                {busyThis ? (
                                  <ActivityIndicator color={palette.primary} />
                                ) : (
                                  <Text style={{ fontSize: 14, fontWeight: '600', color: palette.primary }}>
                                    {t('meetings.detail.links.linkAction')}
                                  </Text>
                                )}
                              </Pressable>
                            );
                          })}
                        </View>
                      )}
                    </>
                  )}
                </View>
              ) : null}
            </View>
          ) : null}

          {feedback ? (
            <Banner tone={feedback.tone}>
              <Body
                tone={
                  feedback.tone === 'danger'
                    ? 'danger'
                    : feedback.tone === 'warn'
                      ? 'warning'
                      : 'normal'
                }
              >
                {feedback.text}
              </Body>
            </Banner>
          ) : null}
        </>
      )}
    </View>
  );
}
