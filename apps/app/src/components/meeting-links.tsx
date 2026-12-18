// SPDX-License-Identifier: AGPL-3.0-only
// The links of one meeting to contacts, a deal, a project and the calendar event it came from (L1, #2587, #5887). Every reader sees them; only the recorder adds or removes one.
// A contact is found by a search and linked with a click; a deal is chosen among the deals of the linked contacts and a meeting has at most one. Nothing here
// is set by the AI: Vy's suggestion (suggested-links.tsx) only proposes, and the recorder's click links.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { MeetingLink } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  copyOrganizationText,
  filterUnlinkedDeals,
  filterUnlinkedSuggestions,
  formatLinkedContextSummary,
  markLinkedParties,
} from '../lib/meeting-organization-workbench.ts';
import { installedModules } from '../lib/org-modules.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { ErrorText } from './ui.tsx';

const crmInstalled = (): boolean => installedModules().includes('crm');
const projectsInstalled = (): boolean => installedModules().includes('projects');
const EMPTY_LINKS: readonly MeetingLink[] = [];
const refresh = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.links.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.salesInsight.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.series.contextHistory.key() });
};

function DealName({ dealId, fallback }: { dealId: string; fallback: string }) {
  const deal = useQuery({ ...orpc.crm.deals.get.queryOptions({ input: { dealId } }), enabled: crmInstalled(), retry: false });
  return <>{deal.data ? `${deal.data.title} (${deal.data.partyName})` : fallback}</>;
}

function ProjectName({ projectId, fallback }: { projectId: string; fallback: string }) {
  const project = useQuery({ ...orpc.projects.get.queryOptions({ input: { id: projectId } }), enabled: projectsInstalled(), retry: false });
  return <>{project.data ? project.data.name : fallback}</>;
}

// A meeting belongs to at most one project (#5887): the recorder picks one of the projects they can open; the server checks it again through the Projects module.
function AddProject({
  meetingId,
  onError,
  onStatus,
}: {
  meetingId: string;
  onError: (message: string | null) => void;
  onStatus: (message: string) => void;
}) {
  const t = useTranslations('meetings');
  const tw = useTranslations('meetings.links.workbench');
  const [projectId, setProjectId] = useState('');
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const projects = useQuery({ ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'] } }), enabled: projectsInstalled() });
  const list = projects.data?.projects ?? [];
  const add = useMutation({
    mutationFn: ({ targetMeetingId, targetId }: { targetMeetingId: string; targetId: string }) =>
      orpc.meetings.links.add.call({ meetingId: targetMeetingId, kind: 'project', targetId }),
    onSuccess: (_done, vars) => {
      void refresh();
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      setProjectId('');
      onError(null);
      onStatus(tw('projectLinked'));
    },
    onError: (e, vars) => {
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      onError(errorMessage(e));
    },
  });
  if (!projectsInstalled() || list.length === 0) return null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (projectId) add.mutate({ targetMeetingId: meetingId, targetId: projectId });
  };
  return (
    <form onSubmit={submit} className="space-y-1">
      <Label htmlFor="link-project">{t('links.projectLabel')}</Label>
      <div className="flex flex-wrap gap-2">
        <NativeSelect id="link-project" value={projectId} onChange={(e) => setProjectId(e.target.value)} className="text-xs max-md:min-h-11">
          <option value="">{t('links.projectPlaceholder')}</option>
          {list.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </NativeSelect>
        <Button type="submit" size="sm" className="max-md:min-h-11" disabled={!projectId || add.isPending} loading={add.isPending}>
          {t('links.addProject')}
        </Button>
      </div>
    </form>
  );
}

function AddParty({
  meetingId,
  linkedPartyIds,
  onError,
  onStatus,
}: {
  meetingId: string;
  linkedPartyIds: ReadonlySet<string>;
  onError: (message: string | null) => void;
  onStatus: (message: string) => void;
}) {
  const t = useTranslations('meetings');
  const tw = useTranslations('meetings.links.workbench');
  const [q, setQ] = useState('');
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const query = useDebounced(q.trim(), 300);
  const found = useQuery({ ...orpc.crm.parties.search.queryOptions({ input: { q: query, limit: 5 } }), enabled: crmInstalled() && query.length >= 2 });
  const add = useMutation({
    mutationFn: ({ targetMeetingId, targetId }: { targetMeetingId: string; targetId: string; name: string }) =>
      orpc.meetings.links.add.call({ meetingId: targetMeetingId, kind: 'party', targetId }),
    onSuccess: (_done, vars) => {
      void refresh();
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      setQ('');
      onError(null);
      onStatus(tw('partyLinked', { name: vars.name }));
    },
    onError: (e, vars) => {
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      onError(errorMessage(e));
    },
  });
  if (!crmInstalled()) return null;
  const hasActiveQuery = q.trim().length >= 2 && query.length >= 2;
  const markedParties = markLinkedParties(found.data ?? [], linkedPartyIds);
  return (
    <div className="space-y-1">
      <Label htmlFor="link-party-search">{t('links.searchLabel')}</Label>
      <Input
        id="link-party-search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !isImeComposing(e) && q !== '') {
            e.preventDefault();
            setQ('');
          }
        }}
        placeholder={t('links.searchPlaceholder')}
        className="text-xs max-md:min-h-11"
      />
      {hasActiveQuery && found.isFetching && (
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="link-party-loading">
          {tw('searching')}
        </p>
      )}
      {hasActiveQuery && !found.isFetching && !found.error && found.data !== undefined && markedParties.length === 0 && (
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="link-party-empty">
          {tw('noContactsFound')}
        </p>
      )}
      {hasActiveQuery && markedParties.length > 0 && (
        <ul className="divide-y rounded border border-border text-xs">
          {markedParties.map(({ party: p, alreadyLinked }) => (
            <li key={p.id} className="flex items-center justify-between gap-2 px-2 py-1" data-testid="link-party-hit">
              <span>{p.name}</span>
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
                  disabled={add.isPending}
                  onClick={() => add.mutate({ targetMeetingId: meetingId, targetId: p.id, name: p.name })}
                >
                  {t('links.addParty')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AddDeal({
  meetingId,
  partyIds,
  linkedDealIds,
  onError,
  onStatus,
}: {
  meetingId: string;
  partyIds: readonly string[];
  linkedDealIds: ReadonlySet<string>;
  onError: (message: string | null) => void;
  onStatus: (message: string) => void;
}) {
  const t = useTranslations('meetings');
  const tw = useTranslations('meetings.links.workbench');
  const [dealId, setDealId] = useState('');
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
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
      enabled: crmInstalled(),
    })),
  });
  const deals = filterUnlinkedDeals(
    results.flatMap((r) => r.data ?? []),
    linkedDealIds,
  );
  const add = useMutation({
    mutationFn: ({ targetMeetingId, targetId }: { targetMeetingId: string; targetId: string }) =>
      orpc.meetings.links.add.call({ meetingId: targetMeetingId, kind: 'deal', targetId }),
    onSuccess: (_done, vars) => {
      void refresh();
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      setDealId('');
      onError(null);
      onStatus(tw('dealLinked'));
    },
    onError: (e, vars) => {
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      onError(errorMessage(e));
    },
  });
  if (!crmInstalled() || deals.length === 0) return null;
  const selectedDealId = deals.some((d) => d.id === dealId) ? dealId : '';
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (selectedDealId) add.mutate({ targetMeetingId: meetingId, targetId: selectedDealId });
  };
  return (
    <form onSubmit={submit} className="space-y-1">
      <Label htmlFor="link-deal">{t('links.dealLabel')}</Label>
      <div className="flex flex-wrap gap-2">
        <NativeSelect id="link-deal" value={selectedDealId} onChange={(e) => setDealId(e.target.value)} className="text-xs max-md:min-h-11">
          <option value="">{t('links.dealPlaceholder')}</option>
          {deals.map((d) => (
            <option key={d.id} value={d.id}>
              {d.title} ({d.partyName})
            </option>
          ))}
        </NativeSelect>
        <Button type="submit" size="sm" className="max-md:min-h-11" disabled={!selectedDealId || add.isPending} loading={add.isPending}>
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
  links,
  onError,
  onStatus,
}: {
  meetingId: string;
  links: readonly MeetingLink[];
  onError: (message: string | null) => void;
  onStatus: (message: string) => void;
}) {
  const t = useTranslations('meetings');
  const tw = useTranslations('meetings.links.workbench');
  const [dismissed, setDismissed] = useState(false);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const suggested = useQuery({ ...orpc.meetings.links.suggest.queryOptions({ input: { meetingId } }), enabled: crmInstalled(), retry: false });
  const add = useMutation({
    mutationFn: ({ targetMeetingId, kind, targetId }: { targetMeetingId: string; kind: 'party' | 'deal'; targetId: string; name?: string }) =>
      orpc.meetings.links.add.call({ meetingId: targetMeetingId, kind, targetId }),
    onSuccess: (_done, vars) => {
      void refresh();
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      onError(null);
      onStatus(vars.kind === 'party' ? tw('partyLinked', { name: vars.name ?? t('links.unnamed') }) : tw('dealLinked'));
    },
    onError: (e, vars) => {
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      onError(errorMessage(e));
    },
  });
  const { parties, deals } = filterUnlinkedSuggestions(suggested.data, links);
  if (dismissed || parties.length + deals.length === 0) return null;
  return (
    <div className="space-y-2 rounded border border-dashed border-border p-3" data-testid="suggested-links">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium">{t('links.suggestTitle')}</p>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          disabled={add.isPending}
          onClick={() => {
            setDismissed(true);
            onStatus(tw('suggestionsDismissed'));
            requestAnimationFrame(() => {
              if (mountedRef.current) document.getElementById('link-party-search')?.focus();
            });
          }}
          data-testid="suggested-links-dismiss"
        >
          {tw('dismissSuggestions')}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t('links.suggestNote')}</p>
      <ul className="divide-y text-xs">
        {parties.map((p) => (
          <li key={p.partyId} className="flex items-center justify-between gap-2 py-1" data-testid="suggested-party">
            <span>
              {p.name}{' '}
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
              disabled={add.isPending}
              onClick={() => add.mutate({ targetMeetingId: meetingId, kind: 'party', targetId: p.partyId, name: p.name })}
            >
              {t('links.addParty')}
            </Button>
          </li>
        ))}
        {deals.map((d) => (
          <li key={d.dealId} className="flex items-center justify-between gap-2 py-1" data-testid="suggested-deal">
            <span>
              {d.title} <span className="text-muted-foreground">({d.invited ? `${d.partyName}, ${t('links.suggestInvited')}` : d.partyName})</span>
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={add.isPending && add.variables?.kind === 'deal' && add.variables?.targetId === d.dealId}
              disabled={add.isPending}
              onClick={() => add.mutate({ targetMeetingId: meetingId, kind: 'deal', targetId: d.dealId })}
            >
              {t('links.addDeal')}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function MeetingLinks({ meetingId, isRecorder }: { meetingId: string; isRecorder: boolean }) {
  return <MeetingLinksInner key={meetingId} meetingId={meetingId} isRecorder={isRecorder} />;
}

function MeetingLinksInner({ meetingId, isRecorder }: { meetingId: string; isRecorder: boolean }) {
  const t = useTranslations('meetings');
  const tw = useTranslations('meetings.links.workbench');
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const copy = useCopyFeedback(copyOrganizationText);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const links = useQuery(orpc.meetings.links.list.queryOptions({ input: { meetingId } }));
  const remove = useMutation({
    mutationFn: ({ targetMeetingId, linkId }: { targetMeetingId: string; linkId: string }) =>
      orpc.meetings.links.remove.call({ meetingId: targetMeetingId, linkId }),
    onSuccess: (_done, vars) => {
      void refresh();
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      setError(null);
      setStatusMessage(tw('removedStatus'));
    },
    onError: (e, vars) => {
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current) return;
      setError(errorMessage(e));
    },
  });
  const data: readonly MeetingLink[] = links.data ?? EMPTY_LINKS;
  const partyIds = useMemo(() => data.filter((l) => l.kind === 'party').map((l) => l.targetId), [data]);
  const linkedPartyIds = useMemo(() => new Set(partyIds), [partyIds]);
  const linkedDealIds = useMemo(() => new Set(data.filter((l) => l.kind === 'deal').map((l) => l.targetId)), [data]);
  const label = (l: MeetingLink) => l.label ?? t('links.unnamed');
  const kindLabelOf = (kind: MeetingLink['kind']) => t(`links.kind${kind[0]!.toUpperCase()}${kind.slice(1)}` as 'links.kindParty');

  const handleCopyContext = () => {
    const items = data.map((l) => {
      let displayName = label(l);
      if (l.kind === 'deal') {
        const dealData = queryClient.getQueryData<{ title: string; partyName: string }>(
          orpc.crm.deals.get.queryOptions({ input: { dealId: l.targetId } }).queryKey,
        );
        if (dealData) displayName = `${dealData.title} (${dealData.partyName})`;
      } else if (l.kind === 'project') {
        const projectData = queryClient.getQueryData<{ name: string }>(
          orpc.projects.get.queryOptions({ input: { id: l.targetId } }).queryKey,
        );
        if (projectData) displayName = projectData.name;
      }
      return { kindLabel: kindLabelOf(l.kind), displayName };
    });
    const text = formatLinkedContextSummary(t('links.title'), items);
    setStatusMessage(null);
    copy.run(text);
  };

  const liveStatus =
    statusMessage ??
    (copy.state === 'copied'
      ? tw('copiedStatus')
      : copy.state === 'failed'
        ? tw('copyFailed')
        : null);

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
            onClick={handleCopyContext}
            data-testid="meeting-links-copy"
          >
            {copy.state === 'copied' ? tw('copiedContext') : tw('copyContext')}
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {links.error && <ErrorText>{errorMessage(links.error)}</ErrorText>}
        {!links.isLoading && data.length === 0 && <p className="text-xs text-muted-foreground">{t('links.none')}</p>}
        <ul className="divide-y text-xs">
          {data.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-2 py-2" data-testid="meeting-link">
              <span>
                <span className="text-muted-foreground">{kindLabelOf(l.kind)}: </span>
                {l.kind === 'deal' ? <DealName dealId={l.targetId} fallback={t('links.unnamed')} /> : l.kind === 'project' ? <ProjectName projectId={l.targetId} fallback={t('links.unnamed')} /> : label(l)}
              </span>
              {isRecorder && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="max-md:min-h-11 text-destructive hover:bg-destructive/10"
                  aria-label={t('links.removeOf', { name: l.kind === 'deal' ? t('links.kindDeal') : l.kind === 'project' ? t('links.kindProject') : label(l) })}
                  loading={remove.isPending && remove.variables?.linkId === l.id}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate({ targetMeetingId: meetingId, linkId: l.id })}
                >
                  {t('links.remove')}
                </Button>
              )}
            </li>
          ))}
        </ul>
        <div role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="meeting-links-status">
          {liveStatus}
        </div>
        {isRecorder && (
          <>
            <Suggested meetingId={meetingId} links={data} onError={setError} onStatus={setStatusMessage} />
            <AddParty meetingId={meetingId} linkedPartyIds={linkedPartyIds} onError={setError} onStatus={setStatusMessage} />
            {!data.some((l) => l.kind === 'deal') && (
              <AddDeal meetingId={meetingId} partyIds={partyIds} linkedDealIds={linkedDealIds} onError={setError} onStatus={setStatusMessage} />
            )}
            {!data.some((l) => l.kind === 'project') && <AddProject meetingId={meetingId} onError={setError} onStatus={setStatusMessage} />}
          </>
        )}
        {error && <ErrorText>{error}</ErrorText>}
      </CardContent>
    </Card>
  );
}
