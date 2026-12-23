// SPDX-License-Identifier: AGPL-3.0-only
// The links of one meeting to contacts, a deal, a project and the calendar event it came from (L1, #2587, #5887). Every reader sees them; only the recorder adds or removes one.
// A contact is found by a search and linked with a click; a deal is chosen among the deals of the linked contacts and a meeting has at most one. Nothing here
// is set by the AI: Vy's suggestion (suggested-links.tsx) only proposes, and the recorder's click links.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Link, useParams, useRouter } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import type { MeetingLink } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  copyOrganizationText,
  filterUnlinkedDeals,
  filterUnlinkedSuggestions,
  formatLinkedContextSummary,
  markLinkedParties,
} from '../lib/meeting-organization-workbench.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { resolveLinkedMeetingsSlug } from '../lib/linked-meetings-utils.ts';
import { resolveMeetingLinkTarget } from '../lib/project-meetings-workbench.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { ErrorText } from './ui.tsx';

/** Contract ceiling for CRM party search query length (matches `zPartySearchQuery`). */
export const PARTY_SEARCH_MAX_CHARS = 100;

// Strips C0/C1 controls, BiDi overrides/isolates, zero-width and invisible format marks,
// Hangul/Braille invisible fillers, rogue tag chars, and lone surrogates; normalizes NFC
// and collapses whitespace while preserving valid emoji ZWJ and subdivision flag sequences.
const LINE_BREAK_OR_SPACE_CTRL_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/gu;
const UNSAFE_DISPLAY_RE =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,6}\u{E007F})|((?!\u200D)\p{Cf}|(?<!\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)\u200D|\u200D(?!\p{Extended_Pictographic})|\p{Cc}|\p{Cs}|[\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]|\u034F)/gu;
const VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F]/gu;
const WHITESPACE_RUN_RE = /\s+/gu;

/** Strips unsafe Unicode controls, BiDi marks, and invisible fillers for safe plain-text display, ARIA, toasts, and copy. */
export function sanitizeLinkText(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(LINE_BREAK_OR_SPACE_CTRL_RE, ' ')
    .replace(UNSAFE_DISPLAY_RE, (_match, emojiTagSeq: string | undefined) => emojiTagSeq ?? '')
    .normalize('NFC')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim();
  return cleaned.replace(VARIATION_SELECTORS_RE, '').trim() === '' ? '' : cleaned;
}

/** Sanitizes and caps a contact search query to `PARTY_SEARCH_MAX_CHARS` UTF-16 code units without splitting surrogate pairs. */
export function sanitizePartySearchQuery(raw: string): string {
  const cleaned = sanitizeLinkText(raw);
  if (cleaned === '') return '';
  if (cleaned.length <= PARTY_SEARCH_MAX_CHARS) return cleaned;
  let out = '';
  for (const ch of cleaned) {
    if (out.length + ch.length > PARTY_SEARCH_MAX_CHARS) break;
    out += ch;
  }
  return out.trim();
}

function displayOrFallback(raw: string | null | undefined, fallback: string): string {
  const clean = sanitizeLinkText(raw);
  return clean !== '' ? clean : fallback;
}

function formatDealDisplay(title: string | null | undefined, partyName: string | null | undefined, fallback: string): string {
  const cleanTitle = sanitizeLinkText(title);
  const cleanParty = sanitizeLinkText(partyName);
  if (cleanTitle !== '' && cleanParty !== '') return `${cleanTitle} (${cleanParty})`;
  if (cleanTitle !== '') return cleanTitle;
  if (cleanParty !== '') return cleanParty;
  return fallback;
}

const LINK_KIND_LABEL_KEYS = {
  party: 'links.kindParty',
  deal: 'links.kindDeal',
  calendar_event: 'links.kindCalendar_event',
  project: 'links.kindProject',
} as const;

interface OrgSnapshot {
  orgSlug: string;
  orgId: string;
  cacheEpoch: number;
}

function readActiveOrgSlug(): string {
  const slug = getCurrentOrg();
  return typeof slug === 'string' ? slug.trim() : '';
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

function captureOrgSnapshot(fallbackOrgId: string): OrgSnapshot {
  return {
    orgSlug: readActiveOrgSlug(),
    orgId: readCachedOrgId() || fallbackOrgId,
    cacheEpoch: getCacheEpoch(queryClient),
  };
}

function isSameOrgSnapshot(origin: OrgSnapshot): boolean {
  if (getCacheEpoch(queryClient) !== origin.cacheEpoch) return false;
  if (readActiveOrgSlug() !== origin.orgSlug) return false;
  if (origin.orgId !== '' && readCachedOrgId() !== origin.orgId) return false;
  return true;
}

function useModuleFlags(): { crmOn: boolean; projectsOn: boolean } {
  useModulesVersion();
  const modules = installedModules();
  return {
    crmOn: modules.includes('crm'),
    projectsOn: modules.includes('projects'),
  };
}

interface RefreshTarget {
  kind: MeetingLink['kind'];
  targetId: string;
}

const EMPTY_LINKS: readonly MeetingLink[] = [];
const refresh = (targetMeetingId: string, target: RefreshTarget, origin: OrgSnapshot) => {
  if (!isSameOrgSnapshot(origin)) return;
  const input = { meetingId: targetMeetingId };
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.links.list.queryKey({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.links.suggest.queryKey({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.salesInsight.status.queryKey({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.series.contextHistory.queryKey({ input }) });
  void queryClient.invalidateQueries({
    queryKey: orpc.meetings.links.byTarget.queryKey({ input: { kind: target.kind, targetId: target.targetId } }),
  });
  if (target.kind === 'project') {
    void queryClient.invalidateQueries({
      queryKey: orpc.meetings.links.projectCard.queryKey({ input: { projectId: target.targetId } }),
    });
  }
};

function DealName({ dealId, fallback }: { dealId: string; fallback: string }) {
  const { crmOn } = useModuleFlags();
  const deal = useQuery({ ...orpc.crm.deals.get.queryOptions({ input: { dealId } }), enabled: crmOn, retry: false });
  return <>{crmOn && deal.data ? formatDealDisplay(deal.data.title, deal.data.partyName, fallback) : fallback}</>;
}

function ProjectName({ projectId, fallback }: { projectId: string; fallback: string }) {
  const { projectsOn } = useModuleFlags();
  const project = useQuery({ ...orpc.projects.get.queryOptions({ input: { id: projectId } }), enabled: projectsOn, retry: false });
  return <>{projectsOn && project.data ? displayOrFallback(project.data.name, fallback) : fallback}</>;
}

const LINK_TARGET_CLASS = `font-medium text-link underline-offset-4 hover:underline focus-visible:rounded focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${PHONE_TARGET}`;

function RouterMeetingLinkTarget({
  link,
  fallbackSlug,
  crmOn,
  projectsOn,
  children,
}: {
  link: MeetingLink;
  fallbackSlug: string;
  crmOn: boolean;
  projectsOn: boolean;
  children: ReactNode;
}) {
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const slug = resolveLinkedMeetingsSlug(params?.slug) ?? resolveLinkedMeetingsSlug(fallbackSlug);
  const target = resolveMeetingLinkTarget(link, slug, { crmOn, projectsOn });
  if (target === null) return <>{children}</>;
  if (target.kind === 'party') {
    return (
      <Link
        to="/$slug/contacts"
        params={target.params}
        search={target.search}
        className={LINK_TARGET_CLASS}
        data-testid="meeting-link-target"
      >
        {children}
      </Link>
    );
  }
  if (target.kind === 'deal') {
    return (
      <Link
        to="/$slug/deals"
        params={target.params}
        search={target.search}
        className={LINK_TARGET_CLASS}
        data-testid="meeting-link-target"
      >
        {children}
      </Link>
    );
  }
  return (
    <Link
      to="/$slug/projects/$id"
      params={target.params}
      className={LINK_TARGET_CLASS}
      data-testid="meeting-link-target"
    >
      {children}
    </Link>
  );
}

// A meeting belongs to at most one project (#5887): the recorder picks one of the projects they can open; the server checks it again through the Projects module.
function AddProject({
  meetingId,
  isRecorder,
  orgId,
  busy,
  beginMutation,
  onError,
  onStatus,
}: {
  meetingId: string;
  isRecorder: boolean;
  orgId: string;
  busy: boolean;
  beginMutation: () => (() => void) | null;
  onError: (message: string | null) => void;
  onStatus: (message: string | null) => void;
}) {
  const t = useTranslations('meetings');
  const tw = useTranslations('meetings.links.workbench');
  const projectSelectId = useId();
  const { projectsOn } = useModuleFlags();
  const [projectId, setProjectId] = useState('');
  const submittingRef = useRef(false);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const isRecorderRef = useRef(isRecorder);
  isRecorderRef.current = isRecorder;
  const orgIdRef = useRef(orgId);
  orgIdRef.current = orgId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isActiveForUi = (vars: { targetMeetingId: string; org: OrgSnapshot }) =>
    mountedRef.current &&
    isRecorderRef.current &&
    vars.targetMeetingId === meetingIdRef.current &&
    isSameOrgSnapshot(vars.org);

  const projects = useQuery({ ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'] } }), enabled: projectsOn });
  const list = projects.data?.projects ?? [];
  const add = useMutation({
    mutationFn: ({ targetMeetingId, targetId }: { targetMeetingId: string; targetId: string; org: OrgSnapshot; release: () => void }) =>
      orpc.meetings.links.add.call({ meetingId: targetMeetingId, kind: 'project', targetId }),
    onMutate: (vars) => {
      if (!isActiveForUi(vars)) return;
      onError(null);
      onStatus(null);
    },
    onSuccess: (_done, vars) => {
      refresh(vars.targetMeetingId, { kind: 'project', targetId: vars.targetId }, vars.org);
      if (!isActiveForUi(vars)) return;
      setProjectId('');
      onError(null);
      onStatus(tw('projectLinked'));
    },
    onError: (e, vars) => {
      if (!isActiveForUi(vars)) return;
      onError(errorMessage(e));
    },
    onSettled: (_done, _err, vars) => {
      submittingRef.current = false;
      vars.release();
    },
  });
  if (!projectsOn || list.length === 0) return null;
  const selectedProjectId = list.some((p) => p.id === projectId) ? projectId : '';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!projectsOn || !isRecorderRef.current || !selectedProjectId || submittingRef.current || add.isPending) return;
    const release = beginMutation();
    if (!release) return;
    submittingRef.current = true;
    add.mutate({
      targetMeetingId: meetingId,
      targetId: selectedProjectId,
      org: captureOrgSnapshot(orgIdRef.current),
      release,
    });
  };
  const locked = busy || add.isPending;
  return (
    <form onSubmit={submit} className="space-y-1">
      <Label htmlFor={projectSelectId}>{t('links.projectLabel')}</Label>
      <div className="flex flex-wrap gap-2">
        <NativeSelect
          id={projectSelectId}
          data-testid="link-project"
          value={selectedProjectId}
          onChange={(e) => setProjectId(e.target.value)}
          disabled={locked}
          className="text-xs max-md:min-h-11"
        >
          <option value="">{t('links.projectPlaceholder')}</option>
          {list.map((p) => (
            <option key={p.id} value={p.id}>
              {displayOrFallback(p.name, t('links.unnamed'))}
            </option>
          ))}
        </NativeSelect>
        <Button type="submit" size="sm" className="max-md:min-h-11" disabled={!selectedProjectId || locked} loading={add.isPending}>
          {t('links.addProject')}
        </Button>
      </div>
    </form>
  );
}

function AddParty({
  meetingId,
  isRecorder,
  orgId,
  searchInputId,
  linkedPartyIds,
  busy,
  beginMutation,
  onError,
  onStatus,
}: {
  meetingId: string;
  isRecorder: boolean;
  orgId: string;
  searchInputId: string;
  linkedPartyIds: ReadonlySet<string>;
  busy: boolean;
  beginMutation: () => (() => void) | null;
  onError: (message: string | null) => void;
  onStatus: (message: string | null) => void;
}) {
  const t = useTranslations('meetings');
  const tw = useTranslations('meetings.links.workbench');
  const tc = useTranslations('common');
  const searchErrorId = useId();
  const { crmOn } = useModuleFlags();
  const [q, setQ] = useState('');
  const [retryingSearch, setRetryingSearch] = useState(false);
  const submittingRef = useRef(false);
  const retryingRef = useRef(false);
  const retryReqRef = useRef(0);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const isRecorderRef = useRef(isRecorder);
  isRecorderRef.current = isRecorder;
  const orgIdRef = useRef(orgId);
  orgIdRef.current = orgId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      retryReqRef.current += 1;
      retryingRef.current = false;
    };
  }, []);
  const isActiveForUi = (vars: { targetMeetingId: string; org: OrgSnapshot }) =>
    mountedRef.current &&
    isRecorderRef.current &&
    vars.targetMeetingId === meetingIdRef.current &&
    isSameOrgSnapshot(vars.org);

  const sanitized = sanitizePartySearchQuery(q);
  const query = useDebounced(sanitized, 300);
  useEffect(() => {
    retryReqRef.current += 1;
    retryingRef.current = false;
    setRetryingSearch(false);
  }, [query]);
  const found = useQuery({
    ...orpc.crm.parties.search.queryOptions({ input: { q: query, limit: 5 } }),
    enabled: crmOn && query.length >= 2,
    retry: false,
  });
  const add = useMutation({
    mutationFn: ({ targetMeetingId, targetId }: { targetMeetingId: string; targetId: string; name: string; org: OrgSnapshot; release: () => void }) =>
      orpc.meetings.links.add.call({ meetingId: targetMeetingId, kind: 'party', targetId }),
    onMutate: (vars) => {
      if (!isActiveForUi(vars)) return;
      onError(null);
      onStatus(null);
    },
    onSuccess: (_done, vars) => {
      refresh(vars.targetMeetingId, { kind: 'party', targetId: vars.targetId }, vars.org);
      if (!isActiveForUi(vars)) return;
      setQ('');
      onError(null);
      onStatus(tw('partyLinked', { name: displayOrFallback(vars.name, t('links.unnamed')) }));
    },
    onError: (e, vars) => {
      if (!isActiveForUi(vars)) return;
      onError(errorMessage(e));
    },
    onSettled: (_done, _err, vars) => {
      submittingRef.current = false;
      vars.release();
    },
  });
  if (!crmOn) return null;
  const isDebouncing = sanitized.length >= 2 && sanitized !== query;
  const hasSettledQuery = sanitized.length >= 2 && query === sanitized;
  const showSearchError = hasSettledQuery && found.isError;
  const markedParties = hasSettledQuery && !found.isError ? markLinkedParties(found.data ?? [], linkedPartyIds) : [];
  const locked = busy || add.isPending;
  const handleAddParty = (targetId: string, name: string) => {
    if (!crmOn || !isRecorderRef.current || submittingRef.current || add.isPending) return;
    const release = beginMutation();
    if (!release) return;
    submittingRef.current = true;
    add.mutate({
      targetMeetingId: meetingId,
      targetId,
      name: displayOrFallback(name, t('links.unnamed')),
      org: captureOrgSnapshot(orgIdRef.current),
      release,
    });
  };
  const handleRetrySearch = () => {
    if (retryingRef.current || found.isFetching) return;
    const origin = captureOrgSnapshot(orgIdRef.current);
    const targetMeetingId = meetingIdRef.current;
    const reqId = ++retryReqRef.current;
    retryingRef.current = true;
    setRetryingSearch(true);
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(found.refetch({ cancelRefetch: false }));
    } catch {
      pending = Promise.resolve();
    }
    void pending.finally(() => {
      if (retryReqRef.current === reqId) {
        retryingRef.current = false;
      }
      if (
        mountedRef.current &&
        isRecorderRef.current &&
        meetingIdRef.current === targetMeetingId &&
        isSameOrgSnapshot(origin) &&
        retryReqRef.current === reqId
      ) {
        setRetryingSearch(false);
      }
    });
  };
  return (
    <div className="space-y-1">
      <Label htmlFor={searchInputId}>{t('links.searchLabel')}</Label>
      <Input
        id={searchInputId}
        data-testid="link-party-search"
        value={q}
        maxLength={PARTY_SEARCH_MAX_CHARS}
        readOnly={add.isPending}
        aria-invalid={showSearchError || undefined}
        aria-describedby={showSearchError ? searchErrorId : undefined}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !isImeComposing(e) && !add.isPending && q !== '') {
            e.preventDefault();
            setQ('');
          }
        }}
        placeholder={t('links.searchPlaceholder')}
        className="text-xs max-md:min-h-11"
      />
      {(isDebouncing || (hasSettledQuery && found.isFetching && !found.isError)) && (
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="link-party-loading">
          {tw('searching')}
        </p>
      )}
      {showSearchError && (
        <div className="space-y-2" data-testid="link-party-error">
          <ErrorText id={searchErrorId}>{errorMessage(found.error)}</ErrorText>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            loading={retryingSearch || found.isFetching}
            disabled={retryingSearch || found.isFetching}
            onClick={handleRetrySearch}
            data-testid="link-party-retry"
          >
            {tc('retry')}
          </Button>
        </div>
      )}
      {hasSettledQuery && !found.isFetching && !found.isError && found.data !== undefined && markedParties.length === 0 && (
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="link-party-empty">
          {tw('noContactsFound')}
        </p>
      )}
      {hasSettledQuery && !found.isError && markedParties.length > 0 && (
        <ul className="divide-y rounded border border-border text-xs">
          {markedParties.map(({ party: p, alreadyLinked }) => {
            const safeName = displayOrFallback(p.name, t('links.unnamed'));
            return (
              <li key={p.id} className="flex items-center justify-between gap-2 px-2 py-1" data-testid="link-party-hit">
                <span>{safeName}</span>
                {alreadyLinked ? (
                  <Badge variant="secondary" data-testid="link-party-already-linked">
                    {tw('alreadyLinked')}
                  </Badge>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11"
                    loading={add.isPending && add.variables?.targetId === p.id}
                    disabled={locked}
                    onClick={() => handleAddParty(p.id, safeName)}
                  >
                    {t('links.addParty')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function AddDeal({
  meetingId,
  isRecorder,
  orgId,
  partyIds,
  linkedDealIds,
  busy,
  beginMutation,
  onError,
  onStatus,
}: {
  meetingId: string;
  isRecorder: boolean;
  orgId: string;
  partyIds: readonly string[];
  linkedDealIds: ReadonlySet<string>;
  busy: boolean;
  beginMutation: () => (() => void) | null;
  onError: (message: string | null) => void;
  onStatus: (message: string | null) => void;
}) {
  const t = useTranslations('meetings');
  const tw = useTranslations('meetings.links.workbench');
  const dealSelectId = useId();
  const { crmOn } = useModuleFlags();
  const [dealId, setDealId] = useState('');
  const submittingRef = useRef(false);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const isRecorderRef = useRef(isRecorder);
  isRecorderRef.current = isRecorder;
  const orgIdRef = useRef(orgId);
  orgIdRef.current = orgId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isActiveForUi = (vars: { targetMeetingId: string; org: OrgSnapshot }) =>
    mountedRef.current &&
    isRecorderRef.current &&
    vars.targetMeetingId === meetingIdRef.current &&
    isSameOrgSnapshot(vars.org);

  const uniquePartyIds = useMemo(() => [...new Set(partyIds)], [partyIds]);
  const partyIdsKey = uniquePartyIds.join(',');
  const prevPartyIdsKeyRef = useRef(partyIdsKey);
  useEffect(() => {
    if (prevPartyIdsKeyRef.current === partyIdsKey) return;
    prevPartyIdsKeyRef.current = partyIdsKey;
    setDealId('');
  }, [partyIdsKey]);

  const results = useQueries({
    queries: uniquePartyIds.map((partyId) => ({
      ...orpc.crm.deals.byParty.queryOptions({ input: { partyId } }),
      enabled: crmOn,
    })),
  });
  const deals = filterUnlinkedDeals(
    results.flatMap((r) => r.data ?? []),
    linkedDealIds,
  );
  const add = useMutation({
    mutationFn: ({ targetMeetingId, targetId }: { targetMeetingId: string; targetId: string; org: OrgSnapshot; release: () => void }) =>
      orpc.meetings.links.add.call({ meetingId: targetMeetingId, kind: 'deal', targetId }),
    onMutate: (vars) => {
      if (!isActiveForUi(vars)) return;
      onError(null);
      onStatus(null);
    },
    onSuccess: (_done, vars) => {
      refresh(vars.targetMeetingId, { kind: 'deal', targetId: vars.targetId }, vars.org);
      if (!isActiveForUi(vars)) return;
      setDealId('');
      onError(null);
      onStatus(tw('dealLinked'));
    },
    onError: (e, vars) => {
      if (!isActiveForUi(vars)) return;
      onError(errorMessage(e));
    },
    onSettled: (_done, _err, vars) => {
      submittingRef.current = false;
      vars.release();
    },
  });
  if (!crmOn || deals.length === 0) return null;
  const selectedDealId = deals.some((d) => d.id === dealId) ? dealId : '';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!crmOn || !isRecorderRef.current || !selectedDealId || submittingRef.current || add.isPending) return;
    const release = beginMutation();
    if (!release) return;
    submittingRef.current = true;
    add.mutate({
      targetMeetingId: meetingId,
      targetId: selectedDealId,
      org: captureOrgSnapshot(orgIdRef.current),
      release,
    });
  };
  const locked = busy || add.isPending;
  return (
    <form onSubmit={submit} className="space-y-1">
      <Label htmlFor={dealSelectId}>{t('links.dealLabel')}</Label>
      <div className="flex flex-wrap gap-2">
        <NativeSelect
          id={dealSelectId}
          data-testid="link-deal"
          value={selectedDealId}
          onChange={(e) => setDealId(e.target.value)}
          disabled={locked}
          className="text-xs max-md:min-h-11"
        >
          <option value="">{t('links.dealPlaceholder')}</option>
          {deals.map((d) => (
            <option key={d.id} value={d.id}>
              {formatDealDisplay(d.title, d.partyName, t('links.unnamed'))}
            </option>
          ))}
        </NativeSelect>
        <Button type="submit" size="sm" className="max-md:min-h-11" disabled={!selectedDealId || locked} loading={add.isPending}>
          {t('links.addDeal')}
        </Button>
      </div>
    </form>
  );
}

// Vy's suggestion for the recorder (tainted, from the transcript): the contacts and deals it names. Nothing is linked until the recorder clicks, and the server checks
// the target again on that click.
function Suggested({
  meetingId,
  isRecorder,
  orgId,
  searchInputId,
  links,
  busy,
  beginMutation,
  onError,
  onStatus,
}: {
  meetingId: string;
  isRecorder: boolean;
  orgId: string;
  searchInputId: string;
  links: readonly MeetingLink[];
  busy: boolean;
  beginMutation: () => (() => void) | null;
  onError: (message: string | null) => void;
  onStatus: (message: string | null) => void;
}) {
  const t = useTranslations('meetings');
  const tw = useTranslations('meetings.links.workbench');
  const { crmOn } = useModuleFlags();
  const [dismissed, setDismissed] = useState(false);
  const submittingRef = useRef(false);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const isRecorderRef = useRef(isRecorder);
  isRecorderRef.current = isRecorder;
  const orgIdRef = useRef(orgId);
  orgIdRef.current = orgId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isActiveForUi = (vars: { targetMeetingId: string; org: OrgSnapshot }) =>
    mountedRef.current &&
    isRecorderRef.current &&
    vars.targetMeetingId === meetingIdRef.current &&
    isSameOrgSnapshot(vars.org);

  const suggested = useQuery({ ...orpc.meetings.links.suggest.queryOptions({ input: { meetingId } }), enabled: crmOn, retry: false });
  const add = useMutation({
    mutationFn: ({ targetMeetingId, kind, targetId }: { targetMeetingId: string; kind: 'party' | 'deal'; targetId: string; name?: string; org: OrgSnapshot; release: () => void }) =>
      orpc.meetings.links.add.call({ meetingId: targetMeetingId, kind, targetId }),
    onMutate: (vars) => {
      if (!isActiveForUi(vars)) return;
      onError(null);
      onStatus(null);
    },
    onSuccess: (_done, vars) => {
      refresh(vars.targetMeetingId, { kind: vars.kind, targetId: vars.targetId }, vars.org);
      if (!isActiveForUi(vars)) return;
      onError(null);
      onStatus(vars.kind === 'party' ? tw('partyLinked', { name: displayOrFallback(vars.name, t('links.unnamed')) }) : tw('dealLinked'));
    },
    onError: (e, vars) => {
      if (!isActiveForUi(vars)) return;
      onError(errorMessage(e));
    },
    onSettled: (_done, _err, vars) => {
      submittingRef.current = false;
      vars.release();
    },
  });
  const { parties, deals } = filterUnlinkedSuggestions(suggested.data, links);
  if (!crmOn || dismissed || parties.length + deals.length === 0) return null;
  const locked = busy || add.isPending;
  const handleAddSuggested = (kind: 'party' | 'deal', targetId: string, name?: string) => {
    if (!crmOn || !isRecorderRef.current || submittingRef.current || add.isPending) return;
    const release = beginMutation();
    if (!release) return;
    submittingRef.current = true;
    const cleanName = name !== undefined ? displayOrFallback(name, t('links.unnamed')) : undefined;
    add.mutate({
      targetMeetingId: meetingId,
      kind,
      targetId,
      ...(cleanName !== undefined ? { name: cleanName } : {}),
      org: captureOrgSnapshot(orgIdRef.current),
      release,
    });
  };
  return (
    <div className="space-y-2 rounded border border-dashed border-border p-3" data-testid="suggested-links">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium">{t('links.suggestTitle')}</p>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          disabled={locked}
          onClick={() => {
            if (locked || !isRecorderRef.current) return;
            setDismissed(true);
            onError(null);
            onStatus(tw('suggestionsDismissed'));
            requestAnimationFrame(() => {
              if (mountedRef.current && isRecorderRef.current) {
                document.getElementById(searchInputId)?.focus();
              }
            });
          }}
          data-testid="suggested-links-dismiss"
        >
          {tw('dismissSuggestions')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t('links.suggestNote')}</p>
      <ul className="divide-y text-xs">
        {parties.map((p) => {
          const safeName = displayOrFallback(p.name, t('links.unnamed'));
          return (
            <li key={p.partyId} className="flex items-center justify-between gap-2 py-1" data-testid="suggested-party">
              <span>
                {safeName}{' '}
                <span className="text-muted-foreground">
                  ({[p.invited ? t('links.suggestInvited') : null, p.mentions > 0 ? t('links.suggestMentions', { count: String(p.mentions) }) : null].filter(Boolean).join(', ')})
                </span>
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                loading={add.isPending && add.variables?.kind === 'party' && add.variables?.targetId === p.partyId}
                disabled={locked}
                onClick={() => handleAddSuggested('party', p.partyId, safeName)}
              >
                {t('links.addParty')}
              </Button>
            </li>
          );
        })}
        {deals.map((d) => {
          const safeTitle = displayOrFallback(d.title, t('links.unnamed'));
          const safeParty = sanitizeLinkText(d.partyName);
          const meta = [safeParty || null, d.invited ? t('links.suggestInvited') : null].filter(Boolean).join(', ');
          return (
            <li key={d.dealId} className="flex items-center justify-between gap-2 py-1" data-testid="suggested-deal">
              <span>
                {safeTitle} {meta !== '' && <span className="text-muted-foreground">({meta})</span>}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                loading={add.isPending && add.variables?.kind === 'deal' && add.variables?.targetId === d.dealId}
                disabled={locked}
                onClick={() => handleAddSuggested('deal', d.dealId)}
              >
                {t('links.addDeal')}
              </Button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function MeetingLinks({ meetingId, isRecorder }: { meetingId: string; isRecorder: boolean }) {
  useModulesVersion();
  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), enabled: false });
  const liveOrgSlug = readActiveOrgSlug();
  const liveOrgId = typeof orgQuery.data?.orgId === 'string' ? orgQuery.data.orgId.trim() : '';
  const cacheEpoch = getCacheEpoch(queryClient);

  const [orgFence, setOrgFence] = useState(() => ({
    slug: liveOrgSlug,
    orgId: liveOrgId,
    cacheEpoch,
    generation: 0,
  }));
  let generation = orgFence.generation;
  const orgSwitched =
    orgFence.slug !== liveOrgSlug ||
    orgFence.cacheEpoch !== cacheEpoch ||
    (orgFence.orgId !== '' && liveOrgId !== '' && orgFence.orgId !== liveOrgId);
  if (orgSwitched) {
    generation = orgFence.generation + 1;
    setOrgFence({ slug: liveOrgSlug, orgId: liveOrgId, cacheEpoch, generation });
  } else if (orgFence.orgId === '' && liveOrgId !== '') {
    setOrgFence({ ...orgFence, orgId: liveOrgId });
  }
  const effectiveOrgId = orgSwitched ? liveOrgId : liveOrgId || orgFence.orgId;

  return (
    <MeetingLinksInner
      key={`${generation}:${meetingId}`}
      meetingId={meetingId}
      isRecorder={isRecorder}
      orgId={effectiveOrgId}
    />
  );
}

function MeetingLinksInner({
  meetingId,
  isRecorder,
  orgId,
}: {
  meetingId: string;
  isRecorder: boolean;
  orgId: string;
}) {
  const t = useTranslations('meetings');
  const tw = useTranslations('meetings.links.workbench');
  const tc = useTranslations('common');
  const router = useRouter({ warn: false }) as unknown;
  const hasRouter = router !== null && router !== undefined;
  const partySearchId = useId();
  const { crmOn, projectsOn } = useModuleFlags();
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [retryingLinks, setRetryingLinks] = useState(false);
  const [lastLinksError, setLastLinksError] = useState<unknown>(null);
  const [copying, setCopying] = useState(false);
  const busyRef = useRef(false);
  const removingRef = useRef(false);
  const retryingLinksRef = useRef(false);
  const retryLinksReqRef = useRef(0);
  const copyingRef = useRef(false);
  const copyReqRef = useRef(0);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const isRecorderRef = useRef(isRecorder);
  isRecorderRef.current = isRecorder;
  const orgIdRef = useRef(orgId);
  orgIdRef.current = orgId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      retryLinksReqRef.current += 1;
      retryingLinksRef.current = false;
      copyReqRef.current += 1;
      copyingRef.current = false;
    };
  }, []);

  const prevIsRecorderRef = useRef(isRecorder);
  useEffect(() => {
    if (prevIsRecorderRef.current && !isRecorder) {
      setError(null);
      setStatusMessage(null);
    }
    prevIsRecorderRef.current = isRecorder;
  }, [isRecorder]);

  const runLockedCopy = useCallback(async (text: string): Promise<boolean> => {
    const reqId = ++copyReqRef.current;
    const origin = captureOrgSnapshot(orgIdRef.current);
    const targetMeetingId = meetingIdRef.current;
    try {
      return await copyOrganizationText(text);
    } finally {
      if (copyReqRef.current === reqId) {
        copyingRef.current = false;
      }
      if (
        mountedRef.current &&
        meetingIdRef.current === targetMeetingId &&
        isSameOrgSnapshot(origin) &&
        copyReqRef.current === reqId
      ) {
        setCopying(false);
      }
    }
  }, []);
  const copy = useCopyFeedback(runLockedCopy);

  const isActiveForUi = (vars: { targetMeetingId: string; org: OrgSnapshot }) =>
    mountedRef.current &&
    isRecorderRef.current &&
    vars.targetMeetingId === meetingIdRef.current &&
    isSameOrgSnapshot(vars.org);

  const beginMutation = (): (() => void) | null => {
    if (!isRecorderRef.current || busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    };
  };

  const links = useQuery(orpc.meetings.links.list.queryOptions({ input: { meetingId } }));
  const remove = useMutation({
    mutationFn: ({
      targetMeetingId,
      linkId,
    }: {
      targetMeetingId: string;
      linkId: string;
      kind: MeetingLink['kind'];
      targetId: string;
      org: OrgSnapshot;
      release: () => void;
    }) => orpc.meetings.links.remove.call({ meetingId: targetMeetingId, linkId }),
    onMutate: (vars) => {
      if (!isActiveForUi(vars)) return;
      setError(null);
      setStatusMessage(null);
    },
    onSuccess: (_done, vars) => {
      refresh(vars.targetMeetingId, { kind: vars.kind, targetId: vars.targetId }, vars.org);
      if (!isActiveForUi(vars)) return;
      setError(null);
      setStatusMessage(tw('removedStatus'));
    },
    onError: (e, vars) => {
      if (!isActiveForUi(vars)) return;
      setError(errorMessage(e));
    },
    onSettled: (_done, _err, vars) => {
      removingRef.current = false;
      vars.release();
    },
  });
  const handleRemove = (link: MeetingLink) => {
    if (!isRecorderRef.current || removingRef.current || remove.isPending) return;
    const release = beginMutation();
    if (!release) return;
    removingRef.current = true;
    remove.mutate({
      targetMeetingId: meetingId,
      linkId: link.id,
      kind: link.kind,
      targetId: link.targetId,
      org: captureOrgSnapshot(orgIdRef.current),
      release,
    });
  };
  const handleRetryLinks = () => {
    if (retryingLinksRef.current || links.isFetching) return;
    const origin = captureOrgSnapshot(orgIdRef.current);
    const targetMeetingId = meetingIdRef.current;
    const reqId = ++retryLinksReqRef.current;
    retryingLinksRef.current = true;
    setLastLinksError((prev: unknown) => links.error ?? prev);
    setRetryingLinks(true);
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(links.refetch({ cancelRefetch: false }));
    } catch {
      pending = Promise.resolve();
    }
    void pending.finally(() => {
      if (retryLinksReqRef.current === reqId) {
        retryingLinksRef.current = false;
      }
      if (
        mountedRef.current &&
        meetingIdRef.current === targetMeetingId &&
        isSameOrgSnapshot(origin) &&
        retryLinksReqRef.current === reqId
      ) {
        setRetryingLinks(false);
      }
    });
  };
  useEffect(() => {
    if (links.isError) {
      setLastLinksError(links.error);
    } else if (links.data !== undefined && !links.isFetching) {
      setLastLinksError(null);
    }
  }, [links.isError, links.error, links.data, links.isFetching]);
  // Keep the error box and locked Retry button mounted while a retry refetch is in flight.
  const activeLinksError = links.isError ? links.error : retryingLinks ? lastLinksError : null;
  const showLinksError = activeLinksError !== null;
  const data: readonly MeetingLink[] = links.data ?? EMPTY_LINKS;
  const partyIds = useMemo(() => data.filter((l) => l.kind === 'party').map((l) => l.targetId), [data]);
  const linkedPartyIds = useMemo(() => new Set(partyIds), [partyIds]);
  const linkedDealIds = useMemo(() => new Set(data.filter((l) => l.kind === 'deal').map((l) => l.targetId)), [data]);
  const label = (l: MeetingLink) => displayOrFallback(l.label, t('links.unnamed'));
  const kindLabelOf = (kind: string): string => {
    if (Object.prototype.hasOwnProperty.call(LINK_KIND_LABEL_KEYS, kind)) {
      return t(LINK_KIND_LABEL_KEYS[kind as keyof typeof LINK_KIND_LABEL_KEYS]);
    }
    return t('links.unnamed');
  };

  const handleCopyContext = () => {
    if (!mountedRef.current || copyingRef.current) return;
    const items = data.map((l) => {
      let displayName = label(l);
      if (l.kind === 'deal' && crmOn) {
        const dealData = queryClient.getQueryData<{ title: string; partyName: string }>(
          orpc.crm.deals.get.queryOptions({ input: { dealId: l.targetId } }).queryKey,
        );
        if (dealData) displayName = formatDealDisplay(dealData.title, dealData.partyName, displayName);
      } else if (l.kind === 'project' && projectsOn) {
        const projectData = queryClient.getQueryData<{ name: string }>(
          orpc.projects.get.queryOptions({ input: { id: l.targetId } }).queryKey,
        );
        if (projectData) displayName = displayOrFallback(projectData.name, displayName);
      }
      return { kindLabel: sanitizeLinkText(kindLabelOf(l.kind)), displayName };
    });
    const text = formatLinkedContextSummary(sanitizeLinkText(t('links.title')), items);
    copyingRef.current = true;
    setCopying(true);
    setStatusMessage(null);
    if (text === '') {
      copyingRef.current = false;
      setCopying(false);
      copy.run('');
      return;
    }
    copy.run(text);
  };

  const liveStatus =
    statusMessage ??
    (copy.state === 'copied'
      ? tw('copiedStatus')
      : copy.state === 'failed'
        ? tw('copyFailed')
        : null);
  const removeLocked = busy || remove.isPending;

  return (
    <Card data-testid="meeting-links">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle role="heading" aria-level={2} className="text-sm font-medium">{t('links.title')}</CardTitle>
        {data.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            loading={copying}
            disabled={copying}
            onClick={handleCopyContext}
            data-testid="meeting-links-copy"
          >
            {copy.state === 'copied' ? tw('copiedContext') : tw('copyContext')}
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {showLinksError && (
          <div className="space-y-2" data-testid="meeting-links-error">
            <ErrorText>{errorMessage(activeLinksError)}</ErrorText>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={retryingLinks || links.isFetching}
              disabled={retryingLinks || links.isFetching}
              onClick={handleRetryLinks}
              data-testid="meeting-links-retry"
            >
              {tc('retry')}
            </Button>
          </div>
        )}
        {!links.isLoading && !showLinksError && data.length === 0 && (
          <p className="text-xs text-muted-foreground">{t('links.none')}</p>
        )}
        <ul className="divide-y text-xs">
          {data.map((l) => {
            const targetContent =
              l.kind === 'deal' ? (
                <DealName dealId={l.targetId} fallback={t('links.unnamed')} />
              ) : l.kind === 'project' ? (
                <ProjectName projectId={l.targetId} fallback={t('links.unnamed')} />
              ) : (
                label(l)
              );
            return (
              <li key={l.id} className="flex items-center justify-between gap-2 py-2" data-testid="meeting-link">
                <span className="flex min-w-0 flex-wrap items-center gap-x-1">
                  <span className="text-muted-foreground">{kindLabelOf(l.kind)}: </span>
                  {hasRouter ? (
                    <RouterMeetingLinkTarget
                      link={l}
                      fallbackSlug={readActiveOrgSlug()}
                      crmOn={crmOn}
                      projectsOn={projectsOn}
                    >
                      {targetContent}
                    </RouterMeetingLinkTarget>
                  ) : (
                    targetContent
                  )}
                </span>
                {isRecorder && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="max-md:min-h-11 text-destructive hover:bg-destructive/10"
                    aria-label={t('links.removeOf', { name: l.kind === 'deal' ? t('links.kindDeal') : l.kind === 'project' ? t('links.kindProject') : label(l) })}
                    loading={remove.isPending && remove.variables?.linkId === l.id}
                    disabled={removeLocked}
                    onClick={() => handleRemove(l)}
                  >
                    {t('links.remove')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
        <div role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="meeting-links-status">
          {liveStatus}
        </div>
        {isRecorder && (
          <>
            <Suggested
              meetingId={meetingId}
              isRecorder={isRecorder}
              orgId={orgId}
              searchInputId={partySearchId}
              links={data}
              busy={busy}
              beginMutation={beginMutation}
              onError={setError}
              onStatus={setStatusMessage}
            />
            <AddParty
              meetingId={meetingId}
              isRecorder={isRecorder}
              orgId={orgId}
              searchInputId={partySearchId}
              linkedPartyIds={linkedPartyIds}
              busy={busy}
              beginMutation={beginMutation}
              onError={setError}
              onStatus={setStatusMessage}
            />
            {!data.some((l) => l.kind === 'deal') && (
              <AddDeal
                meetingId={meetingId}
                isRecorder={isRecorder}
                orgId={orgId}
                partyIds={partyIds}
                linkedDealIds={linkedDealIds}
                busy={busy}
                beginMutation={beginMutation}
                onError={setError}
                onStatus={setStatusMessage}
              />
            )}
            {!data.some((l) => l.kind === 'project') && (
              <AddProject
                meetingId={meetingId}
                isRecorder={isRecorder}
                orgId={orgId}
                busy={busy}
                beginMutation={beginMutation}
                onError={setError}
                onStatus={setStatusMessage}
              />
            )}
          </>
        )}
        {isRecorder && error && <ErrorText>{error}</ErrorText>}
      </CardContent>
    </Card>
  );
}
