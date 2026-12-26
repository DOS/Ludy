// SPDX-License-Identifier: AGPL-3.0-only
// Compact Linked Ludy Context Bridge & Deterministic 1-Click Smart Entity Auto-Suggest (#12633).
// Mounted below status badges on Meeting Detail (Summary tab). 100% AI-off safe, zero LLM calls,
// module- and RBAC-gated fail-closed queries, decimal-string money via formatMoney, and ADR-0047 human-click linking.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocale } from 'use-intl';
import type {
  Deal,
  MeetingLink,
  MeetingLinkSuggested,
  MeetingResults,
  PartyChoice,
  ProjectDetail,
  ProjectSummary,
  QuoteSummary,
  SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { formatMoney } from '../lib/format.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { resolveLinkedMeetingsSlug } from '../lib/linked-meetings-utils.ts';
import {
  analyzeLinkedEntities,
  buildSmartLinkCandidates,
  canSuggestSmartLinks,
  countOpenActionItems,
  countUnlinkedSuggestEntities,
  displaySmartLinkLabel,
  extractMeetingTitleSearchQuery,
  getSmartLinkBridgeCopy,
  hasPublishedMeetingMinutes,
  isWritableOrgRole,
  pickLatestQuoteSummary,
  pickMeetingMinutesEnvelope,
  resolveSmartLinkLocale,
  sanitizeSmartLinkText,
  type SmartLinkBridgeCopy,
  type SmartLinkCandidate,
  type SmartLinkCandidateKind,
} from '../lib/meeting-smart-link-bridge.ts';
import * as orgModules from '../lib/org-modules.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ErrorText } from './ui.tsx';

export interface MeetingContextBridgeProps {
  slug: string;
  meetingId: string;
  meetingTitle: string;
  isRecorder: boolean;
  orgRole: string | null | undefined;
  orgId?: string | undefined;
  results: MeetingResults | undefined;
  /** Optional parent-controlled dismissal state so dismissing suggestions persists across tab switches. */
  suggestDismissed?: boolean | undefined;
  onDismissSuggest?: (() => void) | undefined;
}

interface BridgeModules {
  crmOn: boolean;
  projectsOn: boolean;
  signOn: boolean;
}

interface OrgSnapshot {
  orgSlug: string;
  orgId: string;
  cacheEpoch: number;
}

interface AddSmartLinkVars {
  meetingId: string;
  candidate: SmartLinkCandidate;
  scopeKey: string;
  scopeEpoch: number;
  origin: OrgSnapshot;
}

const EMPTY_LINKS: readonly MeetingLink[] = [];
const EMPTY_PROJECTS: readonly ProjectSummary[] = [];
const EMPTY_PARTIES: readonly PartyChoice[] = [];
const EMPTY_DEALS: readonly Deal[] = [];
const EMPTY_CANDIDATES: readonly SmartLinkCandidate[] = [];
const MAX_VISIBLE_PARTY_PILLS = 3;

const PILL_LINK_CLASS = `inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${PHONE_TARGET}`;
const PILL_STATIC_CLASS =
  'inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/40 px-3 py-1 text-xs font-medium text-foreground';

function subscribeSafeOrgModules(listener: () => void): () => void {
  try {
    if (typeof orgModules.subscribeOrgModules === 'function') {
      return orgModules.subscribeOrgModules(listener);
    }
  } catch {
    // Ignore missing subscribeOrgModules in minimal unit test mocks.
  }
  return () => undefined;
}

function readSafeBridgeModulesKey(): string {
  try {
    const list = typeof orgModules.installedModules === 'function' ? orgModules.installedModules() : [];
    const set = new Set(Array.isArray(list) ? list : []);
    return `${set.has('crm') ? '1' : '0'}${set.has('projects') ? '1' : '0'}${set.has('sign') ? '1' : '0'}`;
  } catch {
    return '000';
  }
}

function useSafeBridgeModules(): BridgeModules {
  const key = useSyncExternalStore(subscribeSafeOrgModules, readSafeBridgeModulesKey, readSafeBridgeModulesKey);
  return useMemo<BridgeModules>(
    () => ({
      crmOn: key[0] === '1',
      projectsOn: key[1] === '1',
      signOn: key[2] === '1',
    }),
    [key],
  );
}

function readActiveOrgSlug(): string {
  try {
    const slug = getCurrentOrg();
    return typeof slug === 'string' ? slug.trim() : '';
  } catch {
    return '';
  }
}

function readCachedOrgId(): string {
  if (typeof queryClient.getQueryData !== 'function') return '';
  try {
    const data = queryClient.getQueryData<{ orgId?: unknown }>(orpc.org.get.queryOptions().queryKey);
    return typeof data?.orgId === 'string' ? data.orgId.trim() : '';
  } catch {
    return '';
  }
}

function readEffectiveOrgId(fallbackOrgId: string): string {
  const cached = readCachedOrgId();
  return cached !== '' ? cached : fallbackOrgId.trim();
}

function captureOrgSnapshot(fallbackOrgId: string): OrgSnapshot {
  return {
    orgSlug: readActiveOrgSlug(),
    orgId: readEffectiveOrgId(fallbackOrgId),
    cacheEpoch: getCacheEpoch(queryClient),
  };
}

function isSameOrgSnapshot(origin: OrgSnapshot, currentFallbackOrgId: string): boolean {
  if (getCacheEpoch(queryClient) !== origin.cacheEpoch) return false;
  if (readActiveOrgSlug() !== origin.orgSlug) return false;
  if (origin.orgId !== '' && readEffectiveOrgId(currentFallbackOrgId) !== origin.orgId) return false;
  return true;
}

function isDealRecord(value: unknown): value is Deal {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { title?: unknown }).title === 'string'
  );
}

function isProjectDetailRecord(value: unknown): value is ProjectDetail {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { name?: unknown }).name === 'string'
  );
}

function isSuggestPayload(value: unknown): value is MeetingLinkSuggested {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Array.isArray((value as { parties?: unknown }).parties) &&
    Array.isArray((value as { deals?: unknown }).deals)
  );
}

function dealStageLabel(stageKind: Deal['stageKind'], copy: SmartLinkBridgeCopy): string {
  if (stageKind === 'won') return copy.dealStageWon;
  if (stageKind === 'lost') return copy.dealStageLost;
  return copy.dealStageOpen;
}

function dealStageBadgeVariant(stageKind: Deal['stageKind']): 'default' | 'secondary' | 'destructive' {
  if (stageKind === 'won') return 'default';
  if (stageKind === 'lost') return 'destructive';
  return 'secondary';
}

function projectStatusLabel(status: ProjectDetail['status'], copy: SmartLinkBridgeCopy): string {
  if (status === 'on_hold') return copy.projectStatusOnHold;
  if (status === 'done') return copy.projectStatusDone;
  if (status === 'archived') return copy.projectStatusArchived;
  return copy.projectStatusActive;
}

function quoteStatusLabel(quote: QuoteSummary, copy: SmartLinkBridgeCopy): string {
  if (quote.expired && quote.status === 'sent') return copy.quoteExpired;
  if (quote.status === 'sent') return copy.quoteStatusSent;
  if (quote.status === 'accepted') return copy.quoteStatusAccepted;
  if (quote.status === 'declined') return copy.quoteStatusDeclined;
  if (quote.status === 'superseded') return copy.quoteStatusSuperseded;
  return copy.quoteStatusDraft;
}

function quoteStatusBadgeVariant(quote: QuoteSummary): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (quote.status === 'accepted') return 'default';
  if (quote.status === 'declined' || (quote.expired && quote.status === 'sent')) return 'destructive';
  if (quote.status === 'sent') return 'secondary';
  return 'outline';
}

function signStatusLabel(envelope: SignEnvelopeBySourceItem, copy: SmartLinkBridgeCopy): string {
  if (envelope.status === 'sent') return copy.signStatusSent;
  if (envelope.status === 'in_progress') return copy.signStatusInProgress;
  if (envelope.status === 'completed') return copy.signStatusCompleted;
  if (envelope.status === 'declined') return copy.signStatusDeclined;
  if (envelope.status === 'voided') return copy.signStatusVoided;
  if (envelope.status === 'expired') return copy.signStatusExpired;
  return copy.signStatusDraft;
}

function signStatusBadgeVariant(
  envelope: SignEnvelopeBySourceItem,
): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (envelope.status === 'completed') return 'default';
  if (envelope.status === 'declined' || envelope.status === 'voided' || envelope.status === 'expired') {
    return 'destructive';
  }
  if (envelope.status === 'sent' || envelope.status === 'in_progress') return 'secondary';
  return 'outline';
}

function candidateKindLabel(kind: SmartLinkCandidateKind, copy: SmartLinkBridgeCopy): string {
  if (kind === 'party') return copy.kindParty;
  if (kind === 'deal') return copy.kindDeal;
  return copy.kindProject;
}

function candidateReasonLabel(candidate: SmartLinkCandidate, copy: SmartLinkBridgeCopy): string {
  if (candidate.reason === 'calendar_invitee') return copy.suggestReasonInvitee;
  if (candidate.reason === 'transcript_mention') return copy.suggestReasonMention(candidate.mentions);
  if (candidate.reason === 'linked_party_open_deal' || candidate.reason === 'linked_party_title_match') {
    return copy.suggestReasonLinkedPartyDeal;
  }
  return copy.suggestReasonTitleMatch;
}

function invalidateAfterLinkAdded(meetingId: string, candidate: SmartLinkCandidate): void {
  const input = { meetingId };
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.links.list.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.links.suggest.key({ input }) });
  void queryClient.invalidateQueries({
    queryKey: orpc.meetings.links.byTarget.key({ input: { kind: candidate.kind, targetId: candidate.targetId } }),
  });
  if (candidate.kind === 'project') {
    void queryClient.invalidateQueries({
      queryKey: orpc.meetings.links.projectCard.key({ input: { projectId: candidate.targetId } }),
    });
  }
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.salesInsight.status.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.series.contextHistory.key({ input }) });
}

export function MeetingContextBridge({
  slug,
  meetingId,
  meetingTitle,
  isRecorder,
  orgRole,
  orgId = '',
  results,
  suggestDismissed,
  onDismissSuggest,
}: MeetingContextBridgeProps) {
  const locale = resolveSmartLinkLocale(useLocale());
  const copy = getSmartLinkBridgeCopy(locale);
  const { crmOn, projectsOn, signOn } = useSafeBridgeModules();
  const safeSlug = resolveLinkedMeetingsSlug(slug);
  const canWrite = isWritableOrgRole(orgRole);
  const canSuggest = canSuggestSmartLinks(isRecorder, orgRole);
  const regionHeadingId = useId();
  const suggestHeadingId = useId();

  const scopeKey = `${slug}\u0000${orgId}\u0000${meetingId}`;
  const mountedRef = useRef(true);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const orgIdRef = useRef(orgId);
  orgIdRef.current = orgId;
  const scopeEpochRef = useRef(0);
  const addInFlightRef = useRef(false);

  const [dismissedScopeKey, setDismissedScopeKey] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<{ scopeKey: string; message: string } | null>(null);
  const [announcementState, setAnnouncementState] = useState<{ scopeKey: string; message: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      addInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeEpochRef.current += 1;
    addInFlightRef.current = false;
    setPendingKey(null);
  }, [scopeKey]);

  const dismissed = suggestDismissed !== undefined ? suggestDismissed : dismissedScopeKey === scopeKey;
  const handleDismissSuggest = () => {
    setDismissedScopeKey(scopeKey);
    onDismissSuggest?.();
  };
  const visibleError = errorState?.scopeKey === scopeKey ? errorState.message : null;
  const visibleAnnouncement = announcementState?.scopeKey === scopeKey ? announcementState.message : '';

  // 1. Linked records (shared cache key with MeetingLinks; fail-closed on error)
  const linksQuery = useQuery({
    ...orpc.meetings.links.list.queryOptions({ input: { meetingId } }),
    retry: false,
  });
  const links = linksQuery.isSuccess && !linksQuery.isError && Array.isArray(linksQuery.data) ? linksQuery.data : EMPTY_LINKS;
  const linked = useMemo(() => analyzeLinkedEntities(links), [links]);

  // 2. Linked Deal detail (shared cache with MeetingLinks, gated by crmOn)
  const linkedDealId = linked.deal?.targetId ?? '';
  const dealQuery = useQuery({
    ...orpc.crm.deals.get.queryOptions({ input: { dealId: linkedDealId } }),
    enabled: crmOn && linkedDealId !== '',
    retry: false,
  });
  const dealData =
    crmOn && linkedDealId !== '' && !dealQuery.isError && isDealRecord(dealQuery.data) ? dealQuery.data : null;

  // 3. Linked Quote status (gated by crmOn + linked deal + writable role allowlist)
  const quoteQueryEnabled = crmOn && linkedDealId !== '' && canWrite;
  const quotesQuery = useQuery({
    ...orpc.crm.quotes.byDeal.queryOptions({ input: { dealId: linkedDealId } }),
    enabled: quoteQueryEnabled,
    retry: false,
  });
  const latestQuote = useMemo<QuoteSummary | null>(
    () =>
      quoteQueryEnabled && !quotesQuery.isError && Array.isArray(quotesQuery.data)
        ? pickLatestQuoteSummary(quotesQuery.data)
        : null,
    [quoteQueryEnabled, quotesQuery.isError, quotesQuery.data],
  );

  // 4. Linked Project detail (shared cache with MeetingLinks, gated by projectsOn)
  const linkedProjectId = linked.project?.targetId ?? '';
  const projectQuery = useQuery({
    ...orpc.projects.get.queryOptions({ input: { id: linkedProjectId } }),
    enabled: projectsOn && linkedProjectId !== '',
    retry: false,
  });
  const projectData =
    projectsOn && linkedProjectId !== '' && !projectQuery.isError && isProjectDetailRecord(projectQuery.data)
      ? projectQuery.data
      : null;

  // 5. Minutes eSign status (gated by signOn + published minutes + writable role allowlist)
  const publishedMinutes = hasPublishedMeetingMinutes(results);
  const signQueryEnabled = signOn && publishedMinutes && canWrite;
  const signQuery = useQuery({
    ...orpc.sign.envelope.by_source.queryOptions({
      input: { sourceKind: 'meeting_minutes', sourceIds: [meetingId] },
    }),
    enabled: signQueryEnabled,
    retry: false,
  });
  const minutesEnvelope = useMemo<SignEnvelopeBySourceItem | null>(() => {
    if (!signQueryEnabled || signQuery.isError || !signQuery.data || Array.isArray(signQuery.data)) return null;
    const items = (signQuery.data as { items?: unknown }).items;
    return Array.isArray(items) ? pickMeetingMinutesEnvelope(items as SignEnvelopeBySourceItem[], meetingId) : null;
  }, [signQueryEnabled, signQuery.isError, signQuery.data, meetingId]);

  // 6. Open Action Items count (0 extra RPCs, ADR-0047 draft/published gated)
  const openActionCount = useMemo(() => countOpenActionItems(results, isRecorder), [results, isRecorder]);

  // 7. Deterministic 1-Click Smart Entity Auto-Suggest (recorder + writable role + missing core link)
  const suggestActive =
    canSuggest && linksQuery.isSuccess && !linksQuery.isError && linked.hasMissingCoreLink && !dismissed;

  const suggestRpcEnabled = suggestActive && crmOn && (linked.missingParty || linked.missingDeal);
  const suggestQuery = useQuery({
    ...orpc.meetings.links.suggest.queryOptions({ input: { meetingId } }),
    enabled: suggestRpcEnabled,
    retry: false,
  });
  const suggestData =
    suggestRpcEnabled && suggestQuery.isSuccess && !suggestQuery.isError && isSuggestPayload(suggestQuery.data)
      ? suggestQuery.data
      : null;
  const unlinkedSuggestCounts = useMemo(
    () => countUnlinkedSuggestEntities(suggestData, linked),
    [suggestData, linked],
  );

  const projectsListEnabled = suggestActive && projectsOn && linked.missingProject;
  const projectsListQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'] } }),
    enabled: projectsListEnabled,
    retry: false,
  });
  const projectsList = useMemo<readonly ProjectSummary[]>(() => {
    if (!projectsListEnabled || projectsListQuery.isError || !projectsListQuery.data || Array.isArray(projectsListQuery.data)) {
      return EMPTY_PROJECTS;
    }
    const list = (projectsListQuery.data as { projects?: unknown }).projects;
    return Array.isArray(list) ? (list as ProjectSummary[]) : EMPTY_PROJECTS;
  }, [projectsListEnabled, projectsListQuery.isError, projectsListQuery.data]);

  const titleSearchQuery = useMemo(() => extractMeetingTitleSearchQuery(meetingTitle), [meetingTitle]);
  const partySearchEnabled =
    suggestActive &&
    crmOn &&
    linked.missingParty &&
    suggestQuery.isSuccess &&
    !suggestQuery.isError &&
    unlinkedSuggestCounts.parties === 0 &&
    titleSearchQuery !== null;
  const partySearchQuery = useQuery({
    ...orpc.crm.parties.search.queryOptions({ input: { q: titleSearchQuery ?? '', limit: 5 } }),
    enabled: partySearchEnabled,
    retry: false,
  });
  const partySearchResults =
    partySearchEnabled && !partySearchQuery.isError && Array.isArray(partySearchQuery.data)
      ? partySearchQuery.data
      : EMPTY_PARTIES;

  const linkedPartyIdsForDealFallback = useMemo(
    () =>
      linked.parties
        .slice(0, MAX_VISIBLE_PARTY_PILLS)
        .map((p) => p.targetId)
        .filter((id) => id !== ''),
    [linked.parties],
  );
  const dealsByPartyEnabled =
    suggestActive &&
    crmOn &&
    !linked.missingParty &&
    linked.missingDeal &&
    linkedPartyIdsForDealFallback.length > 0 &&
    suggestQuery.isSuccess &&
    !suggestQuery.isError &&
    unlinkedSuggestCounts.deals === 0;
  const dealsByPartyQueries = useQueries({
    queries: dealsByPartyEnabled
      ? linkedPartyIdsForDealFallback.map((partyId) => ({
          ...orpc.crm.deals.byParty.queryOptions({ input: { partyId } }),
          enabled: true,
          retry: false,
        }))
      : [],
  });
  const dealsByLinkedParty = useMemo<readonly Deal[]>(() => {
    if (!dealsByPartyEnabled || dealsByPartyQueries.length === 0) return EMPTY_DEALS;
    const merged: Deal[] = [];
    for (const q of dealsByPartyQueries) {
      if (!q.isError && Array.isArray(q.data)) {
        for (const deal of q.data) merged.push(deal);
      }
    }
    return merged.length > 0 ? merged : EMPTY_DEALS;
  }, [dealsByPartyEnabled, dealsByPartyQueries]);

  const candidates = useMemo<readonly SmartLinkCandidate[]>(() => {
    if (!suggestActive) return EMPTY_CANDIDATES;
    return buildSmartLinkCandidates({
      meetingTitle,
      links,
      suggest: suggestData,
      projects: projectsList,
      partySearchResults,
      partySearchQuery: titleSearchQuery,
      dealsByLinkedParty,
      modules: { crm: crmOn, projects: projectsOn },
    });
  }, [
    suggestActive,
    meetingTitle,
    links,
    suggestData,
    projectsList,
    partySearchResults,
    titleSearchQuery,
    dealsByLinkedParty,
    crmOn,
    projectsOn,
  ]);

  const isUiActive = (vars: AddSmartLinkVars): boolean =>
    mountedRef.current &&
    meetingIdRef.current === vars.meetingId &&
    scopeEpochRef.current === vars.scopeEpoch &&
    isSameOrgSnapshot(vars.origin, orgIdRef.current);

  const addMutation = useMutation<MeetingLink, unknown, AddSmartLinkVars>({
    mutationFn: (vars) =>
      orpc.meetings.links.add.call({
        meetingId: vars.meetingId,
        kind: vars.candidate.kind,
        targetId: vars.candidate.targetId,
      }),
    onMutate: (vars) => {
      if (!isUiActive(vars)) return;
      setErrorState(null);
    },
    onSuccess: (addedLink, vars) => {
      if (!isSameOrgSnapshot(vars.origin, orgIdRef.current)) return;

      // Optimistically update links.list cache so the newly linked pill appears immediately.
      if (typeof queryClient.setQueryData === 'function' && addedLink && typeof addedLink.id === 'string') {
        const listKey = orpc.meetings.links.list.queryOptions({ input: { meetingId: vars.meetingId } }).queryKey;
        queryClient.setQueryData<MeetingLink[]>(listKey, (prev) => {
          const existing = Array.isArray(prev) ? prev : [];
          if (
            existing.some(
              (item) =>
                item.kind === addedLink.kind &&
                item.targetId.trim().toLowerCase() === addedLink.targetId.trim().toLowerCase(),
            )
          ) {
            return existing;
          }
          const enriched: MeetingLink =
            addedLink.label !== null && addedLink.label !== ''
              ? addedLink
              : { ...addedLink, label: vars.candidate.label };
          return [...existing, enriched];
        });
      }

      invalidateAfterLinkAdded(vars.meetingId, vars.candidate);

      if (!isUiActive(vars)) return;
      const kindLabel = candidateKindLabel(vars.candidate.kind, copy);
      const safeName = displaySmartLinkLabel(vars.candidate.label, kindLabel);
      setErrorState(null);
      setAnnouncementState({
        scopeKey: vars.scopeKey,
        message: copy.suggestLinkedAnnouncement(kindLabel, safeName),
      });
      toast(copy.suggestLinkedToast(kindLabel, safeName), 'success');
    },
    onError: (err, vars) => {
      if (!isUiActive(vars)) return;
      setErrorState({ scopeKey: vars.scopeKey, message: errorMessage(err) });
    },
    onSettled: (_data, _err, vars) => {
      if (!mountedRef.current || scopeEpochRef.current !== vars.scopeEpoch) return;
      addInFlightRef.current = false;
      const key = `${vars.candidate.kind}:${vars.candidate.targetId}`;
      setPendingKey((curr) => (curr === key ? null : curr));
    },
  });

  const handleLinkCandidate = (candidate: SmartLinkCandidate) => {
    if (!canSuggest || addInFlightRef.current || addMutation.isPending) return;
    if ((candidate.kind === 'party' || candidate.kind === 'deal') && !crmOn) return;
    if (candidate.kind === 'project' && !projectsOn) return;
    addInFlightRef.current = true;
    const key = `${candidate.kind}:${candidate.targetId}`;
    setPendingKey(key);
    addMutation.mutate({
      meetingId,
      candidate,
      scopeKey,
      scopeEpoch: scopeEpochRef.current,
      origin: captureOrgSnapshot(orgIdRef.current),
    });
  };

  const visibleParties = linked.parties.slice(0, MAX_VISIBLE_PARTY_PILLS);
  const hiddenPartyCount = Math.max(0, linked.parties.length - visibleParties.length);
  const showDealPill = crmOn && linked.deal !== null;
  const showQuotePill = showDealPill && canWrite && latestQuote !== null;
  const showProjectPill = projectsOn && linked.project !== null;
  const showSignPill = signOn && publishedMinutes && canWrite && minutesEnvelope !== null;
  const showOpenActionsPill = openActionCount > 0;
  const hasAnyContextPill =
    visibleParties.length > 0 || showDealPill || showQuotePill || showProjectPill || showSignPill || showOpenActionsPill;
  const showSuggestStrip = suggestActive && candidates.length > 0;

  if (!hasAnyContextPill && !showSuggestStrip && visibleAnnouncement === '') {
    return null;
  }

  const dealTitleText = displaySmartLinkLabel(dealData?.title ?? linked.deal?.label, copy.unnamedDeal);
  const dealAmountText =
    dealData && typeof dealData.amount === 'string' && dealData.amount.trim() !== ''
      ? formatMoney(dealData.amount.trim(), locale, dealData.currency || 'VND')
      : '';
  const projectNameText = displaySmartLinkLabel(projectData?.name ?? linked.project?.label, copy.unnamedProject);
  const quoteLabelText = latestQuote ? displaySmartLinkLabel(latestQuote.number, copy.unnamedQuote) : '';

  return (
    <div className="space-y-3" data-testid="meeting-context-bridge">
      <div role="status" aria-live="polite" className="sr-only" data-testid="meeting-context-bridge-live">
        {visibleAnnouncement}
      </div>

      {hasAnyContextPill && (
        <section
          aria-labelledby={regionHeadingId}
          className="rounded-xl border border-border bg-card/60 px-3.5 py-2.5"
          data-testid="meeting-context-bridge-strip"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span id={regionHeadingId} className="text-xs font-semibold text-muted-foreground">
              {copy.bridgeTitle}
            </span>

            {visibleParties.map((party) => {
              const partyName = displaySmartLinkLabel(party.label, copy.unnamedParty);
              if (crmOn && safeSlug) {
                return (
                  <Link
                    key={party.id}
                    to="/$slug/contacts"
                    params={{ slug: safeSlug }}
                    search={{ c: party.targetId }}
                    className={PILL_LINK_CLASS}
                    data-testid="meeting-context-pill-party"
                  >
                    <Badge variant="outline" className="px-1.5 py-0 text-xs">
                      {copy.kindParty}
                    </Badge>
                    <span className="max-w-44 truncate">{partyName}</span>
                  </Link>
                );
              }
              return (
                <span key={party.id} className={PILL_STATIC_CLASS} data-testid="meeting-context-pill-party">
                  <Badge variant="outline" className="px-1.5 py-0 text-xs">
                    {copy.kindParty}
                  </Badge>
                  <span className="max-w-44 truncate">{partyName}</span>
                </span>
              );
            })}

            {hiddenPartyCount > 0 && (
              <Badge variant="outline" className="text-xs" data-testid="meeting-context-pill-more-parties">
                {copy.moreParties(hiddenPartyCount)}
              </Badge>
            )}

            {showDealPill && linked.deal && (
              safeSlug ? (
                <Link
                  to="/$slug/deals"
                  params={{ slug: safeSlug }}
                  search={{ deal: linked.deal.targetId }}
                  className={PILL_LINK_CLASS}
                  data-testid="meeting-context-pill-deal"
                >
                  <Badge variant="outline" className="px-1.5 py-0 text-xs">
                    {copy.kindDeal}
                  </Badge>
                  <span className="max-w-48 truncate">{dealTitleText}</span>
                  {dealData && (
                    <Badge variant={dealStageBadgeVariant(dealData.stageKind)} className="px-1.5 py-0 text-xs">
                      {dealStageLabel(dealData.stageKind, copy)}
                    </Badge>
                  )}
                  {dealAmountText !== '' && (
                    <span className="font-semibold tabular-nums text-foreground" data-testid="meeting-context-pill-deal-amount">
                      {dealAmountText}
                    </span>
                  )}
                </Link>
              ) : (
                <span className={PILL_STATIC_CLASS} data-testid="meeting-context-pill-deal">
                  <Badge variant="outline" className="px-1.5 py-0 text-xs">
                    {copy.kindDeal}
                  </Badge>
                  <span className="max-w-48 truncate">{dealTitleText}</span>
                </span>
              )
            )}

            {showQuotePill && linked.deal && latestQuote && (
              safeSlug ? (
                <Link
                  to="/$slug/deals"
                  params={{ slug: safeSlug }}
                  search={{ deal: linked.deal.targetId, quote: latestQuote.id }}
                  className={PILL_LINK_CLASS}
                  data-testid="meeting-context-pill-quote"
                >
                  <Badge variant="outline" className="px-1.5 py-0 text-xs">
                    {copy.kindQuote}
                  </Badge>
                  <span className="max-w-36 truncate">{quoteLabelText}</span>
                  <Badge variant={quoteStatusBadgeVariant(latestQuote)} className="px-1.5 py-0 text-xs">
                    {quoteStatusLabel(latestQuote, copy)}
                  </Badge>
                </Link>
              ) : (
                <span className={PILL_STATIC_CLASS} data-testid="meeting-context-pill-quote">
                  <Badge variant="outline" className="px-1.5 py-0 text-xs">
                    {copy.kindQuote}
                  </Badge>
                  <span>{quoteLabelText}</span>
                </span>
              )
            )}

            {showProjectPill && linked.project && (
              safeSlug ? (
                <Link
                  to="/$slug/projects/$id"
                  params={{ slug: safeSlug, id: linked.project.targetId }}
                  className={PILL_LINK_CLASS}
                  data-testid="meeting-context-pill-project"
                >
                  <Badge variant="outline" className="px-1.5 py-0 text-xs">
                    {copy.kindProject}
                  </Badge>
                  <span className="max-w-48 truncate">{projectNameText}</span>
                  {projectData && (
                    <Badge variant="secondary" className="px-1.5 py-0 text-xs">
                      {projectStatusLabel(projectData.status, copy)}
                    </Badge>
                  )}
                </Link>
              ) : (
                <span className={PILL_STATIC_CLASS} data-testid="meeting-context-pill-project">
                  <Badge variant="outline" className="px-1.5 py-0 text-xs">
                    {copy.kindProject}
                  </Badge>
                  <span className="max-w-48 truncate">{projectNameText}</span>
                </span>
              )
            )}

            {showSignPill && minutesEnvelope && (
              safeSlug ? (
                <Link
                  to="/$slug/sign/envelopes/$id"
                  params={{ slug: safeSlug, id: minutesEnvelope.envelopeId }}
                  className={PILL_LINK_CLASS}
                  data-testid="meeting-context-pill-sign"
                >
                  <Badge variant="outline" className="px-1.5 py-0 text-xs">
                    {copy.kindSign}
                  </Badge>
                  <Badge variant={signStatusBadgeVariant(minutesEnvelope)} className="px-1.5 py-0 text-xs">
                    {signStatusLabel(minutesEnvelope, copy)}
                  </Badge>
                  {minutesEnvelope.signerCount > 0 && (
                    <span className="tabular-nums text-muted-foreground">
                      {minutesEnvelope.signedCount}/{minutesEnvelope.signerCount}
                    </span>
                  )}
                  {minutesEnvelope.stale === true && (
                    <Badge variant="destructive" className="px-1.5 py-0 text-xs">
                      {copy.signStale}
                    </Badge>
                  )}
                </Link>
              ) : (
                <span className={PILL_STATIC_CLASS} data-testid="meeting-context-pill-sign">
                  <Badge variant="outline" className="px-1.5 py-0 text-xs">
                    {copy.kindSign}
                  </Badge>
                  <span>{signStatusLabel(minutesEnvelope, copy)}</span>
                </span>
              )
            )}

            {showOpenActionsPill && (
              <Badge variant="secondary" className="text-xs tabular-nums" data-testid="meeting-context-pill-open-actions">
                {copy.openActionsLabel(openActionCount)}
              </Badge>
            )}
          </div>
        </section>
      )}

      {showSuggestStrip && (
        <section
          aria-labelledby={suggestHeadingId}
          className="rounded-xl border border-primary/20 bg-primary/5 px-3.5 py-3"
          data-testid="meeting-smart-suggest-strip"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <h2 id={suggestHeadingId} className="text-xs font-semibold text-foreground">
                {copy.suggestTitle}
              </h2>
              <p className="text-xs text-muted-foreground">{copy.suggestHint}</p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-md:min-h-11 shrink-0 text-xs"
              onClick={handleDismissSuggest}
              data-testid="meeting-smart-suggest-dismiss"
            >
              {copy.suggestDismiss}
            </Button>
          </div>

          {visibleError && (
            <div className="mt-2">
              <ErrorText>{visibleError}</ErrorText>
            </div>
          )}

          <ul className="mt-2.5 flex flex-wrap gap-2" data-testid="meeting-smart-suggest-list">
            {candidates.map((candidate) => {
              const itemKey = `${candidate.kind}:${candidate.targetId}`;
              const kindLabel = candidateKindLabel(candidate.kind, copy);
              const primaryLabel = displaySmartLinkLabel(candidate.label, kindLabel);
              const secondary = sanitizeSmartLinkText(candidate.secondaryLabel);
              const displayLabel = secondary !== '' ? `${primaryLabel} (${secondary})` : primaryLabel;
              const isThisPending = pendingKey === itemKey && addMutation.isPending;
              const locked = addMutation.isPending;

              return (
                <li
                  key={itemKey}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs"
                  data-testid="meeting-smart-suggest-item"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="secondary" className="px-1.5 py-0 text-xs">
                        {kindLabel}
                      </Badge>
                      <span className="max-w-52 truncate font-medium text-foreground">{displayLabel}</span>
                    </div>
                    <p className="text-xs text-muted-foreground">{candidateReasonLabel(candidate, copy)}</p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11 shrink-0"
                    disabled={locked}
                    aria-label={`${copy.suggestLinkNow}: ${kindLabel} ${displayLabel}`}
                    onClick={() => handleLinkCandidate(candidate)}
                    data-testid="meeting-smart-suggest-link-btn"
                    data-candidate-kind={candidate.kind}
                    data-candidate-id={candidate.targetId}
                  >
                    {isThisPending ? copy.suggestLinking : copy.suggestLinkNow}
                  </Button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
