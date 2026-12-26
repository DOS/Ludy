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
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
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
  scope?: string;
  epoch?: number;
};

const PARTY_SEARCH_DEBOUNCE_MS = 300;
const BIND_WAIT_INTERVAL_MS = 250;
const BIND_WAIT_ATTEMPTS = 40;

/** Longest rate-limit wait shown to the user: one day (#11470). */
export const MEETING_LINKS_RETRY_SECONDS_MAX = 86_400;

// `Banner` is itself the live-region View, so these props go on it directly: a second wrapping
// alert View would nest two live regions and announce the same message twice.
const ALERT_A11Y = {
  accessibilityRole: 'alert',
  accessibilityLiveRegion: 'assertive',
} as const;

export type MeetingLinkSuggestionErrorDisplay =
  | { kind: 'budget' }
  | { kind: 'auth' }
  | { kind: 'rate-limited'; retryAfterSeconds: number | null }
  | { kind: 'failed' };

/**
 * Strict fail-closed user binding check for tenant/session fencing.
 * A missing or blank ID on either side never matches; IDs compare trimmed and case-insensitively.
 */
export function isStrictMeetingLinksUserMatch(
  boundUserId: string | null | undefined,
  expectedUserId: string | null | undefined,
): boolean {
  if (typeof boundUserId !== 'string' || typeof expectedUserId !== 'string') return false;
  const bound = boundUserId.trim().toLowerCase();
  return bound !== '' && bound === expectedUserId.trim().toLowerCase();
}

/** Builds the collision-free NUL-delimited scope key for card state and async guards. */
export function buildMeetingLinksScope(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  meetingId: string,
): string {
  return `${serverUrl}\0${orgSlug}\0${userId ?? ''}\0${meetingId}`;
}

/**
 * React Query filters for every cache entry this card owns under one tenant and user.
 * Keys ending in a meeting ID, search text or party list match by prefix, so entries of other
 * meetings and earlier searches go too. `link-targets` is exact: the recorder screen keeps its
 * own entry under a longer key.
 */
export function meetingLinksPurgeFilters(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
): { queryKey: readonly string[]; exact: boolean }[] {
  const tenant = [serverUrl, orgSlug, userId ?? ''];
  return [
    { queryKey: ['meetings', 'links', ...tenant], exact: false },
    { queryKey: ['meetings', 'link-targets', ...tenant], exact: true },
    { queryKey: ['meetings', 'link-party-search', ...tenant], exact: false },
    { queryKey: ['meetings', 'link-party-deals', ...tenant], exact: false },
    { queryKey: ['meetings', 'link-projects', ...tenant], exact: false },
    { queryKey: ['meetings', 'link-suggestions', ...tenant], exact: false },
  ];
}

/** Hermes-safe display text for a link or target name; `fallback` when nothing visible is left. */
export function safeMeetingLinkText(raw: unknown, fallback: string): string {
  return sanitizeHermesDisplayLine(raw) || fallback;
}

/** Hermes-safe "deal (customer)" label; the customer part is left out when it has no visible text. */
export function safeMeetingDealName(title: unknown, partyName: unknown, fallback: string): string {
  const safeTitle = safeMeetingLinkText(title, fallback);
  const safeParty = sanitizeHermesDisplayLine(partyName);
  return safeParty ? `${safeTitle} (${safeParty})` : safeTitle;
}

/** Whole seconds in [1, MEETING_LINKS_RETRY_SECONDS_MAX], or null when there is no usable wait. */
export function safeMeetingLinksRetrySeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.min(MEETING_LINKS_RETRY_SECONDS_MAX, Math.ceil(value));
}

/**
 * Identifies the internal `stale-session` sentinel thrown on tenant/epoch mismatch
 * so UI error banners never flash fake red load errors during sign-out or switching.
 */
export function isStaleSessionQueryError(
  error: { message?: string; reason?: MeetingActionFailureReason } | null | undefined,
): boolean {
  return error?.message === 'stale-session' && error.reason === undefined;
}

/**
 * Classifies Vy link-suggestion query failures while preserving finite positive
 * `retryAfterSeconds` countdowns (capped at one day) for `rate-limited` responses.
 */
export function classifyMeetingLinkSuggestionError(
  error:
    | {
        reason?: MeetingActionFailureReason;
        retryAfterSeconds?: number | null;
      }
    | null
    | undefined,
): MeetingLinkSuggestionErrorDisplay {
  if (error?.reason === 'ai-budget') {
    return { kind: 'budget' };
  }
  if (error?.reason === 'auth') {
    return { kind: 'auth' };
  }
  if (error?.reason === 'rate-limited') {
    return {
      kind: 'rate-limited',
      retryAfterSeconds: safeMeetingLinksRetrySeconds(error.retryAfterSeconds),
    };
  }
  return { kind: 'failed' };
}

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
  // Re-renders the card when the session binding or its purged cache entries changed underneath it.
  const [, setSessionRevision] = useState(0);

  const unnamed = t('meetings.detail.links.unnamed');
  const hasUserId = typeof userId === 'string' && userId.trim() !== '';
  const hasStrictUserBinding = isBoundSessionActive();
  const canView = canViewMeetingLinks({ role });
  const canManage = canManageMeetingLinks({ isRecorder, role, isReadOnly: false });
  const vyAvailability = resolveVyLinkSuggestionsAvailability({
    isRecorder,
    role,
    hasTranscript,
    aiEnabled,
    isReadOnly,
  });

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const alertOpenRef = useRef(false);
  const vyRefetchingRef = useRef(false);
  const linksRefetchingRef = useRef(false);
  const projectsRefetchingRef = useRef(false);
  const suggestionsRequestedRef = useRef(false);
  const opSeqRef = useRef(0);
  const alertSeqRef = useRef(0);
  const vyRefetchSeqRef = useRef(0);
  const linksRefetchSeqRef = useRef(0);
  const projectsRefetchSeqRef = useRef(0);
  const canManageRef = useRef(canManage);
  const isReadOnlyRef = useRef(isReadOnly);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const currentScope = buildMeetingLinksScope(serverUrl, orgSlug, userId, meetingId);
  const scopeRef = useRef(currentScope);

  function isBoundSessionActive(): boolean {
    const cur = session.state();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictMeetingLinksUserMatch(session.boundUserId(), userId)
    );
  }

  function purgeCardQueries() {
    for (const filter of meetingLinksPurgeFilters(serverUrl, orgSlug, userId)) {
      try {
        void Promise.resolve(qc.cancelQueries(filter)).catch(() => undefined);
      } catch {
        // A failed cancel must never block the removal below or the session teardown.
      }
      try {
        qc.removeQueries(filter);
      } catch {
        // A failed purge must never block the session teardown.
      }
    }
  }

  function resetCardState() {
    actingRef.current = false;
    alertOpenRef.current = false;
    vyRefetchingRef.current = false;
    linksRefetchingRef.current = false;
    projectsRefetchingRef.current = false;
    suggestionsRequestedRef.current = false;
    opSeqRef.current += 1;
    alertSeqRef.current += 1;
    vyRefetchSeqRef.current += 1;
    linksRefetchSeqRef.current += 1;
    projectsRefetchSeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    if (!mountedRef.current) return;
    setPickerOpen(false);
    setPickerTab('party');
    setPartySearchText('');
    setDebouncedPartyQuery('');
    setProjectFilterText('');
    setSuggestionsRequested(false);
    setDismissedKeys((prev) => (prev.size === 0 ? prev : new Set()));
    setAddingKey(null);
    setRemovingLinkId(null);
    setFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      alertOpenRef.current = false;
      vyRefetchingRef.current = false;
      linksRefetchingRef.current = false;
      projectsRefetchingRef.current = false;
      suggestionsRequestedRef.current = false;
      opSeqRef.current += 1;
      alertSeqRef.current += 1;
      vyRefetchSeqRef.current += 1;
      linksRefetchSeqRef.current += 1;
      projectsRefetchSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    canManageRef.current = canManage;
    isReadOnlyRef.current = isReadOnly;
  }, [canManage, isReadOnly]);

  useEffect(() => {
    scopeRef.current = currentScope;
    resetCardState();
  }, [currentScope]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    let wasBound = isBoundSessionActive();
    const unsubscribe = session.subscribe(() => {
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const isBound = isBoundSessionActive();
      const stillValid = !epochChanged && isBound;
      if (!stillValid) {
        resetCardState();
        purgeCardQueries();
      }
      if (mountedRef.current && (!stillValid || isBound !== wasBound)) {
        setSessionRevision((n) => n + 1);
      }
      wasBound = isBound;
    });
    return () => {
      unsubscribe();
      // Org/user switch or sign-out that unmounts the card before its listener runs.
      if (!isBoundSessionActive()) purgeCardQueries();
    };
  }, [serverUrl, orgSlug, userId, qc]);

  const awaitingBind =
    canView && !isReadOnly && hasLiveDetail && hasUserId && !hasStrictUserBinding;

  // session.bindUser() does not notify session.subscribe(); poll briefly while unbound on mount.
  useEffect(() => {
    if (!awaitingBind) return;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      timer = null;
      if (!mountedRef.current || scopeRef.current !== currentScope) return;
      if (isBoundSessionActive()) {
        setSessionRevision((n) => n + 1);
        return;
      }
      attempts += 1;
      if (attempts < BIND_WAIT_ATTEMPTS) {
        timer = setTimeout(check, BIND_WAIT_INTERVAL_MS);
      }
    };
    timer = setTimeout(check, 0);
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [awaitingBind, currentScope]);

  useEffect(() => {
    const trimmed = partySearchText.trim();
    if (trimmed.length < PARTY_SEARCH_MIN_CHARS) {
      setDebouncedPartyQuery('');
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    const timer = setTimeout(() => {
      if (isSameTenantEpoch(activeScope, startEpoch)) {
        setDebouncedPartyQuery(trimmed);
      }
    }, PARTY_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [partySearchText, currentScope]);

  useEffect(() => {
    if (isReadOnly || !canManage) {
      setPickerOpen(false);
      if (!canManage) {
        alertOpenRef.current = false;
        alertSeqRef.current += 1;
      }
    }
  }, [isReadOnly, canManage]);

  useEffect(() => {
    if (vyAvailability !== 'available') {
      suggestionsRequestedRef.current = false;
      vyRefetchingRef.current = false;
      vyRefetchSeqRef.current += 1;
      setSuggestionsRequested(false);
    }
  }, [vyAvailability]);

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isBoundSessionActive();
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
    const wait =
      outcome.reason === 'rate-limited'
        ? safeMeetingLinksRetrySeconds(outcome.retryAfterSeconds)
        : null;
    if (wait !== null) {
      return t('meetings.detail.error.rateLimitedWait', { seconds: String(wait) });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  function formatSuggestionError(error: QueryReasonError | null | undefined): string {
    const classified = classifyMeetingLinkSuggestionError(error);
    switch (classified.kind) {
      case 'budget':
        return t('meetings.detail.links.vy.budgetNotice');
      case 'auth':
        return t('meetings.detail.error.forbidden');
      case 'rate-limited':
        return formatOutcomeError({
          reason: 'rate-limited',
          retryAfterSeconds: classified.retryAfterSeconds,
        });
      case 'failed':
        return t('meetings.detail.links.vy.failedNotice');
    }
  }

  const linksQueryKey = useMemo(
    () => ['meetings', 'links', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const linksQuery = useQuery<MeetingLinksSnapshot, QueryReasonError>({
    queryKey: linksQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingLinks(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantEpoch(currentScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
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
          scope: currentScope,
          epoch: startEpoch,
        });
      }

      return outcome.value;
    },
    enabled: hasStrictUserBinding && canView && !isReadOnly && hasLiveDetail,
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
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const targets = await loadMeetingLinkTargets({
        client,
        isOffline: isReadOnly,
        onKernelError: (err) => {
          if (!signal.aborted && isSameTenantEpoch(currentScope, startEpoch)) {
            void session.reportKernelError(err);
          }
        },
      });
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      return targets;
    },
    enabled: hasStrictUserBinding && pickerOpen && canManage && !isReadOnly && hasLiveDetail,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const partySearchQuery = useQuery<MeetingPartyChoice[], QueryReasonError>({
    queryKey: ['meetings', 'link-party-search', serverUrl, orgSlug, userId ?? '', debouncedPartyQuery],
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await searchMeetingParties(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantEpoch(currentScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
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
      hasStrictUserBinding &&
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
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingPartyDeals(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantEpoch(currentScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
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
      hasStrictUserBinding &&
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
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingLinkableProjects(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantEpoch(currentScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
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
      hasStrictUserBinding &&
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
      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingLinkSuggestions(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantEpoch(currentScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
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
          scope: currentScope,
          epoch: startEpoch,
        });
      }
      return outcome.value;
    },
    enabled:
      hasStrictUserBinding &&
      suggestionsRequested &&
      vyAvailability === 'available' &&
      !isReadOnly &&
      hasLiveDetail,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  function isLiveScopeError(err: QueryReasonError): boolean {
    return (
      err.scope === currentScope &&
      typeof err.epoch === 'number' &&
      isSameTenantEpoch(currentScope, err.epoch)
    );
  }

  useEffect(() => {
    let matchedRevoked: QueryReasonError | null = null;
    let matchedNotFound: QueryReasonError | null = null;
    if (
      linksQuery.error &&
      !isStaleSessionQueryError(linksQuery.error) &&
      (linksQuery.error.reason === 'module-disabled' || linksQuery.error.reason === 'auth')
    ) {
      matchedRevoked = linksQuery.error;
    } else if (
      suggestionsQuery.error &&
      !isStaleSessionQueryError(suggestionsQuery.error) &&
      suggestionsQuery.error.reason === 'module-disabled'
    ) {
      matchedRevoked = suggestionsQuery.error;
    }
    if (
      linksQuery.error &&
      !isStaleSessionQueryError(linksQuery.error) &&
      linksQuery.error.reason === 'not-found'
    ) {
      matchedNotFound = linksQuery.error;
    } else if (
      suggestionsQuery.error &&
      !isStaleSessionQueryError(suggestionsQuery.error) &&
      suggestionsQuery.error.reason === 'not-found'
    ) {
      matchedNotFound = suggestionsQuery.error;
    }
    if (matchedRevoked && matchedRevoked !== revokedErrRef.current) {
      if (isLiveScopeError(matchedRevoked)) {
        revokedErrRef.current = matchedRevoked;
        onScopeRevoked();
      }
    } else if (!matchedRevoked) {
      revokedErrRef.current = null;
    }
    if (matchedNotFound && matchedNotFound !== notFoundErrRef.current) {
      if (isLiveScopeError(matchedNotFound)) {
        notFoundErrRef.current = matchedNotFound;
        onMeetingNotFound();
      }
    } else if (!matchedNotFound) {
      notFoundErrRef.current = null;
    }
  }, [linksQuery.error, suggestionsQuery.error, currentScope, onScopeRevoked, onMeetingNotFound]);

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
      projectsQuery.isError &&
      !isStaleSessionQueryError(projectsQuery.error) &&
      projectsQuery.error?.reason !== 'projects-module-disabled'
        ? (linkTargetsQuery.data?.projects ?? []).map((p) => ({
            id: p.id,
            name: p.name,
            status: 'active',
          }))
        : [];
    const source = primary && primary.length > 0 ? primary : fallbackTargets;
    return filterAddableProjectChoices({
      // Match the typed text against the name as displayed; a name with no visible text keeps its
      // raw value here so its row still shows (as unnamed) instead of vanishing.
      projects: source.map((p) => ({ ...p, name: sanitizeHermesDisplayLine(p.name) || p.name })),
      query: sanitizeHermesDisplayLine(projectFilterText),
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
    if (actingRef.current || alertOpenRef.current || anyBusy || actionsDisabled || !canManage) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const myOpSeq = opSeqRef.current + 1;
    opSeqRef.current = myOpSeq;
    const opKey = `${kind}:${targetId}`;
    actingRef.current = true;
    setAddingKey(opKey);
    setFeedback(null);

    try {
      const outcome = await addMeetingLink(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isSameTenantEpoch(activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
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
        if (!isSameTenantEpoch(activeScope, startEpoch) || opSeqRef.current !== myOpSeq) return;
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
      if (!isSameTenantEpoch(activeScope, startEpoch) || opSeqRef.current !== myOpSeq) return;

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
          name: safeMeetingLinkText(displayName, unnamed),
        }),
      });
    } catch {
      if (isSameTenantEpoch(activeScope, startEpoch) && opSeqRef.current === myOpSeq) {
        setFeedback({ tone: 'danger', text: t('meetings.detail.links.loadError') });
      }
    } finally {
      if (opSeqRef.current === myOpSeq) {
        actingRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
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
    if (
      !isSameTenantEpoch(activeScope, startEpoch) ||
      actingRef.current ||
      anyBusy ||
      !canManage ||
      !canManageRef.current ||
      isReadOnlyRef.current
    ) {
      return;
    }
    const myOpSeq = opSeqRef.current + 1;
    opSeqRef.current = myOpSeq;
    actingRef.current = true;
    setRemovingLinkId(link.id);
    setFeedback(null);

    try {
      const outcome = await removeMeetingLink(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isSameTenantEpoch(activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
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
        if (!isSameTenantEpoch(activeScope, startEpoch) || opSeqRef.current !== myOpSeq) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked();
        } else if (outcome.reason === 'not-found') {
          onMeetingNotFound();
        }
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      await invalidateAfterLinkMutation(startEpoch);
      if (!isSameTenantEpoch(activeScope, startEpoch) || opSeqRef.current !== myOpSeq) return;

      const kindLabel = t(meetingLinkKindLabelKey(link.kind));
      const name = safeMeetingLinkText(link.displayName, unnamed);
      setFeedback({
        tone: 'info',
        text: t('meetings.detail.links.removedSuccess', { kind: kindLabel, name }),
      });
    } catch {
      if (isSameTenantEpoch(activeScope, startEpoch) && opSeqRef.current === myOpSeq) {
        setFeedback({ tone: 'danger', text: t('meetings.detail.links.loadError') });
      }
    } finally {
      if (opSeqRef.current === myOpSeq) {
        actingRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setRemovingLinkId(null);
        }
      }
    }
  }

  function handleConfirmRemoveLink(link: ResolvedMeetingLink) {
    if (!canManage || actionsDisabled || anyBusy || actingRef.current || alertOpenRef.current) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const kindLabel = t(meetingLinkKindLabelKey(link.kind));
    const name = safeMeetingLinkText(link.displayName, unnamed);
    const myAlertSeq = alertSeqRef.current + 1;
    alertSeqRef.current = myAlertSeq;
    alertOpenRef.current = true;
    let handled = false;
    const releaseAlertLock = () => {
      if (alertSeqRef.current === myAlertSeq) {
        alertOpenRef.current = false;
      }
    };
    try {
      Alert.alert(
        t('meetings.detail.links.removeConfirmTitle'),
        t('meetings.detail.links.removeConfirmBody', { kind: kindLabel, name }),
        [
          {
            text: t('meetings.detail.links.removeCancel'),
            style: 'cancel',
            onPress: () => {
              if (handled) return;
              handled = true;
              releaseAlertLock();
            },
          },
          {
            text: t('meetings.detail.links.removeConfirmAction'),
            style: 'destructive',
            onPress: () => {
              if (handled) return;
              handled = true;
              const stillCurrentAlert = alertSeqRef.current === myAlertSeq;
              releaseAlertLock();
              if (
                !stillCurrentAlert ||
                !mountedRef.current ||
                !canManageRef.current ||
                isReadOnlyRef.current ||
                scopeRef.current !== activeScope ||
                !isSameTenantSessionEpoch(startEpoch)
              ) {
                return;
              }
              void handleExecuteRemoveLink(link, activeScope, startEpoch);
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            if (handled) return;
            handled = true;
            releaseAlertLock();
          },
        },
      );
    } catch {
      handled = true;
      releaseAlertLock();
    }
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
    if (
      vyAvailability !== 'available' ||
      actionsDisabled ||
      anyBusy ||
      actingRef.current ||
      alertOpenRef.current ||
      suggestionsQuery.isFetching ||
      vyRefetchingRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    setFeedback(null);
    if (!suggestionsRequested) {
      if (suggestionsRequestedRef.current) return;
      suggestionsRequestedRef.current = true;
      setSuggestionsRequested(true);
      return;
    }
    const myRefetchSeq = vyRefetchSeqRef.current + 1;
    vyRefetchSeqRef.current = myRefetchSeq;
    vyRefetchingRef.current = true;
    setDismissedKeys(new Set());
    void (async () => {
      try {
        await suggestionsQuery.refetch();
      } catch {
        // TanStack Query tracks error state on suggestionsQuery.error.
      } finally {
        if (vyRefetchSeqRef.current === myRefetchSeq) {
          vyRefetchingRef.current = false;
        }
      }
    })();
  }

  function handleRetryLinks() {
    if (isReadOnly || !hasLiveDetail || linksQuery.isFetching || linksRefetchingRef.current) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const mySeq = linksRefetchSeqRef.current + 1;
    linksRefetchSeqRef.current = mySeq;
    linksRefetchingRef.current = true;
    void (async () => {
      try {
        await linksQuery.refetch();
      } catch {
        // Query error state is surfaced via linksQuery.error.
      } finally {
        if (linksRefetchSeqRef.current === mySeq) {
          linksRefetchingRef.current = false;
        }
      }
    })();
  }

  function handleRetryProjects() {
    if (
      isReadOnly ||
      !hasLiveDetail ||
      projectsQuery.isFetching ||
      projectsRefetchingRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const mySeq = projectsRefetchSeqRef.current + 1;
    projectsRefetchSeqRef.current = mySeq;
    projectsRefetchingRef.current = true;
    void (async () => {
      try {
        await projectsQuery.refetch();
      } catch {
        // Query error state is surfaced via projectsQuery.error.
      } finally {
        if (projectsRefetchSeqRef.current === mySeq) {
          projectsRefetchingRef.current = false;
        }
      }
    })();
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
          !isStaleSessionQueryError(linksQuery.error) &&
          linksQuery.error?.reason !== 'module-disabled' &&
          linksQuery.error?.reason !== 'auth' &&
          linksQuery.error?.reason !== 'not-found' ? (
            <View style={{ gap: 8 }}>
              <Banner tone="danger" {...ALERT_A11Y}>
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
                busy={linksQuery.isFetching}
                disabled={isReadOnly || !hasLiveDetail || linksQuery.isFetching}
                onPress={handleRetryLinks}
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
                const name = safeMeetingLinkText(link.displayName, unnamed);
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
              !isStaleSessionQueryError(suggestionsQuery.error) &&
              suggestionsQuery.error?.reason !== 'module-disabled' &&
              suggestionsQuery.error?.reason !== 'not-found' ? (
                <Banner tone="warn" {...ALERT_A11Y}>
                  <Body tone="warning">{formatSuggestionError(suggestionsQuery.error)}</Body>
                </Banner>
              ) : null}

              {suggestionsRequested &&
              !suggestionsQuery.isPending &&
              !suggestionsQuery.isError &&
              visibleSuggestions ? (
                <>
                  {visibleSuggestions.ai === 'budget' ? (
                    <Banner tone="warn" {...ALERT_A11Y}>
                      <Body tone="warning">{t('meetings.detail.links.vy.budgetNotice')}</Body>
                    </Banner>
                  ) : visibleSuggestions.ai === 'busy' ? (
                    <Banner tone="warn" {...ALERT_A11Y}>
                      <Body tone="warning">{t('meetings.detail.links.vy.busyNotice')}</Body>
                    </Banner>
                  ) : visibleSuggestions.ai === 'failed' ? (
                    <Banner tone="warn" {...ALERT_A11Y}>
                      <Body tone="warning">{t('meetings.detail.links.vy.failedNotice')}</Body>
                    </Banner>
                  ) : null}

                  {suggestionItemsCount === 0 ? (
                    <Body tone="muted">{t('meetings.detail.links.vy.empty')}</Body>
                  ) : (
                    <View style={{ gap: 10 }}>
                      {visibleSuggestions.parties.map((party) => {
                        const partyKindLabel = t('meetings.detail.links.kind.party');
                        const partyName = safeMeetingLinkText(party.name, unnamed);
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
                                {partyName}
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
                                  name: partyName,
                                })}
                                busy={busyThis}
                                disabled={actionsDisabled || anyBusy}
                                onPress={() => void handleAddLink('party', party.partyId, partyName)}
                              />
                              <SecondaryButton
                                label={t('meetings.detail.links.vy.dismissAction')}
                                accessibilityLabel={t('meetings.detail.links.vy.dismissA11y', {
                                  kind: partyKindLabel,
                                  name: partyName,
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
                        const dealTitle = safeMeetingLinkText(deal.title, unnamed);
                        const dealPartyName = sanitizeHermesDisplayLine(deal.partyName);
                        const displayName = safeMeetingDealName(deal.title, deal.partyName, unnamed);
                        const opKey = `deal:${deal.dealId}`;
                        const busyThis = addingKey === opKey;
                        const subtitle = [
                          dealPartyName,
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
                                {dealTitle}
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
                    <Banner tone="warn" {...ALERT_A11Y}>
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
                      isStaleSessionQueryError(partySearchQuery.error) ? null : (
                        <Banner tone="danger" {...ALERT_A11Y}>
                          <Body tone="danger">
                            {partySearchQuery.error?.reason
                              ? formatOutcomeError({
                                  reason: partySearchQuery.error.reason,
                                  retryAfterSeconds: partySearchQuery.error.retryAfterSeconds,
                                })
                              : t('meetings.detail.links.loadError')}
                          </Body>
                        </Banner>
                      )
                    ) : searchedPartyChoices.length === 0 ? (
                      <Body tone="muted">{t('meetings.detail.links.partyNoMatches')}</Body>
                    ) : (
                      <View style={{ gap: 6 }}>
                        {searchedPartyChoices.map((party) => {
                          const opKey = `party:${party.id}`;
                          const busyThis = addingKey === opKey;
                          const partyKindLabel = t('meetings.detail.links.kind.party');
                          const partyName = safeMeetingLinkText(party.name, unnamed);
                          const taxCode = sanitizeHermesDisplayLine(party.taxCode);
                          return (
                            <Pressable
                              key={party.id}
                              accessibilityRole="button"
                              accessibilityLabel={t('meetings.detail.links.linkItemA11y', {
                                kind: partyKindLabel,
                                name: partyName,
                              })}
                              accessibilityState={{
                                disabled: actionsDisabled || anyBusy,
                                busy: busyThis,
                              }}
                              disabled={actionsDisabled || anyBusy}
                              onPress={() => void handleAddLink('party', party.id, partyName)}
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
                                  {partyName}
                                </Text>
                                {taxCode ? (
                                  <Text style={[styles.meta, { color: palette.muted }]}>
                                    {taxCode}
                                  </Text>
                                ) : null}
                              </View>
                              {busyThis ? (
                                <ActivityIndicator
                                  color={palette.primary}
                                  accessibilityLabel={t('meetings.detail.links.linking')}
                                />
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
                        const partyName = safeMeetingLinkText(party.name, unnamed);
                        return (
                          <Pressable
                            key={party.id}
                            accessibilityRole="button"
                            accessibilityLabel={t('meetings.detail.links.linkItemA11y', {
                              kind: partyKindLabel,
                              name: partyName,
                            })}
                            accessibilityState={{
                              disabled: actionsDisabled || anyBusy,
                              busy: busyThis,
                            }}
                            disabled={actionsDisabled || anyBusy}
                            onPress={() => void handleAddLink('party', party.id, partyName)}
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
                              {partyName}
                            </Text>
                            {busyThis ? (
                              <ActivityIndicator
                                color={palette.primary}
                                accessibilityLabel={t('meetings.detail.links.linking')}
                              />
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
                    <Banner tone="warn" {...ALERT_A11Y}>
                      <Body tone="warning">{t('meetings.detail.links.dealCrmDisabled')}</Body>
                    </Banner>
                  ) : partyDealsQuery.isPending ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <ActivityIndicator accessibilityLabel={t('meetings.detail.links.dealLoading')} />
                      <Body tone="muted">{t('meetings.detail.links.dealLoading')}</Body>
                    </View>
                  ) : partyDealsQuery.isError ? (
                    isStaleSessionQueryError(partyDealsQuery.error) ? null : (
                      <Banner tone="danger" {...ALERT_A11Y}>
                        <Body tone="danger">
                          {partyDealsQuery.error?.reason
                            ? formatOutcomeError({
                                reason: partyDealsQuery.error.reason,
                                retryAfterSeconds: partyDealsQuery.error.retryAfterSeconds,
                              })
                            : t('meetings.detail.links.loadError')}
                        </Body>
                      </Banner>
                    )
                  ) : (partyDealsQuery.data?.length ?? 0) === 0 ? (
                    <Body tone="muted">{t('meetings.detail.links.dealEmpty')}</Body>
                  ) : (
                    <View style={{ gap: 6 }}>
                      {(partyDealsQuery.data ?? []).map((deal) => {
                        const opKey = `deal:${deal.id}`;
                        const busyThis = addingKey === opKey;
                        const dealKindLabel = t('meetings.detail.links.kind.deal');
                        const dealTitle = safeMeetingLinkText(deal.title, unnamed);
                        const dealPartyName = sanitizeHermesDisplayLine(deal.partyName);
                        const displayName = safeMeetingDealName(deal.title, deal.partyName, unnamed);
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
                                {dealTitle}
                              </Text>
                              {dealPartyName ? (
                                <Text style={[styles.meta, { color: palette.muted }]}>
                                  {dealPartyName}
                                </Text>
                              ) : null}
                            </View>
                            {busyThis ? (
                              <ActivityIndicator
                                color={palette.primary}
                                accessibilityLabel={t('meetings.detail.links.linking')}
                              />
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
                    <Banner tone="warn" {...ALERT_A11Y}>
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
                    isStaleSessionQueryError(projectsQuery.error) ? null : (
                      <View style={{ gap: 8 }}>
                        <Banner tone="danger" {...ALERT_A11Y}>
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
                          busy={projectsQuery.isFetching}
                          disabled={isReadOnly || !hasLiveDetail || projectsQuery.isFetching}
                          onPress={handleRetryProjects}
                        />
                      </View>
                    )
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
                            const projectName = safeMeetingLinkText(project.name, unnamed);
                            return (
                              <Pressable
                                key={project.id}
                                accessibilityRole="button"
                                accessibilityLabel={t('meetings.detail.links.linkItemA11y', {
                                  kind: projectKindLabel,
                                  name: projectName,
                                })}
                                accessibilityState={{
                                  disabled: actionsDisabled || anyBusy,
                                  busy: busyThis,
                                }}
                                disabled={actionsDisabled || anyBusy}
                                onPress={() => void handleAddLink('project', project.id, projectName)}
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
                                  {projectName}
                                </Text>
                                {busyThis ? (
                                  <ActivityIndicator
                                    color={palette.primary}
                                    accessibilityLabel={t('meetings.detail.links.linking')}
                                  />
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
            <Banner
              tone={feedback.tone}
              {...(feedback.tone === 'info'
                ? { accessibilityLiveRegion: 'polite' as const }
                : ALERT_A11Y)}
            >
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
