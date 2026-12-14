// SPDX-License-Identifier: AGPL-3.0-only
// The links of one meeting to contacts, a deal, a project and the calendar event it came from (L1, #2587, #5887). Every reader sees them; only the recorder adds or removes one.
// A contact is found by a search and linked with a click; a deal is chosen among the deals of the linked contacts and a meeting has at most one. Nothing here
// is set by the AI: Vy's suggestion (suggested-links.tsx) only proposes, and the recorder's click links.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { MeetingLink } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { ErrorText } from './ui.tsx';
import { installedModules } from '../lib/org-modules.ts';

const crmInstalled = (): boolean => installedModules().includes('crm');
const projectsInstalled = (): boolean => installedModules().includes('projects');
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
function AddProject({ meetingId, onError }: { meetingId: string; onError: (message: string | null) => void }) {
  const t = useTranslations('meetings');
  const [projectId, setProjectId] = useState('');
  const projects = useQuery({ ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'] } }), enabled: projectsInstalled() });
  const list = projects.data?.projects ?? [];
  const add = useMutation({
    mutationFn: (targetId: string) => orpc.meetings.links.add.call({ meetingId, kind: 'project', targetId }),
    onSuccess: () => {
      setProjectId('');
      onError(null);
      void refresh();
    },
    onError: (e) => onError(errorMessage(e)),
  });
  if (!projectsInstalled() || list.length === 0) return null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (projectId) add.mutate(projectId);
  };
  return (
    <form onSubmit={submit} className="space-y-1">
      <Label htmlFor="link-project">{t('links.projectLabel')}</Label>
      <div className="flex gap-2">
        <NativeSelect id="link-project" value={projectId} onChange={(e) => setProjectId(e.target.value)} className="text-xs">
          <option value="">{t('links.projectPlaceholder')}</option>
          {list.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </NativeSelect>
        <Button type="submit" size="sm" disabled={!projectId} loading={add.isPending}>
          {t('links.addProject')}
        </Button>
      </div>
    </form>
  );
}

function AddParty({ meetingId, onError }: { meetingId: string; onError: (message: string | null) => void }) {
  const t = useTranslations('meetings');
  const [q, setQ] = useState('');
  const query = useDebounced(q.trim(), 300);
  const found = useQuery({ ...orpc.crm.parties.search.queryOptions({ input: { q: query, limit: 5 } }), enabled: crmInstalled() && query.length >= 2 });
  const add = useMutation({
    mutationFn: (targetId: string) => orpc.meetings.links.add.call({ meetingId, kind: 'party', targetId }),
    onSuccess: () => {
      setQ('');
      onError(null);
      void refresh();
    },
    onError: (e) => onError(errorMessage(e)),
  });
  if (!crmInstalled()) return null;
  return (
    <div className="space-y-1">
      <Label htmlFor="link-party-search">{t('links.searchLabel')}</Label>
      <Input id="link-party-search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('links.searchPlaceholder')} className="text-xs" />
      {query.length >= 2 && (found.data?.length ?? 0) > 0 && (
        <ul className="divide-y rounded border border-border text-xs">
          {found.data?.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-2 px-2 py-1">
              <span>{p.name}</span>
              <Button size="sm" variant="outline" loading={add.isPending && add.variables === p.id} disabled={add.isPending} onClick={() => add.mutate(p.id)}>
                {t('links.addParty')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AddDeal({ meetingId, partyIds, onError }: { meetingId: string; partyIds: readonly string[]; onError: (message: string | null) => void }) {
  const t = useTranslations('meetings');
  const [dealId, setDealId] = useState('');
  const results = useQueries({ queries: partyIds.map((partyId) => ({ ...orpc.crm.deals.byParty.queryOptions({ input: { partyId } }), enabled: crmInstalled() })) });
  const deals = results.flatMap((r) => r.data ?? []);
  const add = useMutation({
    mutationFn: (targetId: string) => orpc.meetings.links.add.call({ meetingId, kind: 'deal', targetId }),
    onSuccess: () => {
      setDealId('');
      onError(null);
      void refresh();
    },
    onError: (e) => onError(errorMessage(e)),
  });
  if (!crmInstalled() || deals.length === 0) return null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (dealId) add.mutate(dealId);
  };
  return (
    <form onSubmit={submit} className="space-y-1">
      <Label htmlFor="link-deal">{t('links.dealLabel')}</Label>
      <div className="flex gap-2">
        <NativeSelect id="link-deal" value={dealId} onChange={(e) => setDealId(e.target.value)} className="text-xs">
          <option value="">{t('links.dealPlaceholder')}</option>
          {deals.map((d) => (
            <option key={d.id} value={d.id}>
              {d.title} ({d.partyName})
            </option>
          ))}
        </NativeSelect>
        <Button type="submit" size="sm" disabled={!dealId} loading={add.isPending}>
          {t('links.addDeal')}
        </Button>
      </div>
    </form>
  );
}

// Vy's suggestion for the recorder (tainted, from the transcript): the contacts and deals it names. Nothing is linked until the recorder clicks, and the server checks
// the target again on that click.
function Suggested({ meetingId, onError }: { meetingId: string; onError: (message: string | null) => void }) {
  const t = useTranslations('meetings');
  const suggested = useQuery({ ...orpc.meetings.links.suggest.queryOptions({ input: { meetingId } }), enabled: crmInstalled(), retry: false });
  const add = useMutation({
    mutationFn: (target: { kind: 'party' | 'deal'; targetId: string }) => orpc.meetings.links.add.call({ meetingId, ...target }),
    onSuccess: () => {
      onError(null);
      void refresh();
    },
    onError: (e) => onError(errorMessage(e)),
  });
  const parties = suggested.data?.parties ?? [];
  const deals = suggested.data?.deals ?? [];
  if (parties.length + deals.length === 0) return null;
  return (
    <div className="space-y-2 rounded border border-dashed border-border p-3" data-testid="suggested-links">
      <p className="text-xs font-medium">{t('links.suggestTitle')}</p>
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
            <Button size="sm" variant="outline" disabled={add.isPending} onClick={() => add.mutate({ kind: 'party', targetId: p.partyId })}>
              {t('links.addParty')}
            </Button>
          </li>
        ))}
        {deals.map((d) => (
          <li key={d.dealId} className="flex items-center justify-between gap-2 py-1" data-testid="suggested-deal">
            <span>
              {d.title} <span className="text-muted-foreground">({d.invited ? `${d.partyName}, ${t('links.suggestInvited')}` : d.partyName})</span>
            </span>
            <Button size="sm" variant="outline" disabled={add.isPending} onClick={() => add.mutate({ kind: 'deal', targetId: d.dealId })}>
              {t('links.addDeal')}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function MeetingLinks({ meetingId, isRecorder }: { meetingId: string; isRecorder: boolean }) {
  const t = useTranslations('meetings');
  const [error, setError] = useState<string | null>(null);
  const links = useQuery(orpc.meetings.links.list.queryOptions({ input: { meetingId } }));
  const remove = useMutation({
    mutationFn: (linkId: string) => orpc.meetings.links.remove.call({ meetingId, linkId }),
    onSuccess: () => {
      setError(null);
      void refresh();
    },
    onError: (e) => setError(errorMessage(e)),
  });
  const data: readonly MeetingLink[] = links.data ?? [];
  const partyIds = data.filter((l) => l.kind === 'party').map((l) => l.targetId);
  const label = (l: MeetingLink) => l.label ?? t('links.unnamed');
  return (
    <Card data-testid="meeting-links">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-sm font-medium">{t('links.title')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {links.error && <ErrorText>{errorMessage(links.error)}</ErrorText>}
        {!links.isLoading && data.length === 0 && <p className="text-xs text-muted-foreground">{t('links.none')}</p>}
        <ul className="divide-y text-xs">
          {data.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-2 py-2" data-testid="meeting-link">
              <span>
                <span className="text-muted-foreground">{t(`links.kind${l.kind[0]!.toUpperCase()}${l.kind.slice(1)}` as 'links.kindParty')}: </span>
                {l.kind === 'deal' ? <DealName dealId={l.targetId} fallback={t('links.unnamed')} /> : l.kind === 'project' ? <ProjectName projectId={l.targetId} fallback={t('links.unnamed')} /> : label(l)}
              </span>
              {isRecorder && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:bg-destructive/10"
                  aria-label={t('links.removeOf', { name: l.kind === 'deal' ? t('links.kindDeal') : l.kind === 'project' ? t('links.kindProject') : label(l) })}
                  loading={remove.isPending && remove.variables === l.id}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(l.id)}
                >
                  {t('links.remove')}
                </Button>
              )}
            </li>
          ))}
        </ul>
        {isRecorder && (
          <>
            <Suggested meetingId={meetingId} onError={setError} />
            <AddParty meetingId={meetingId} onError={setError} />
            {!data.some((l) => l.kind === 'deal') && <AddDeal meetingId={meetingId} partyIds={partyIds} onError={setError} />}
            {!data.some((l) => l.kind === 'project') && <AddProject meetingId={meetingId} onError={setError} />}
          </>
        )}
        {error && <ErrorText>{error}</ErrorText>}
      </CardContent>
    </Card>
  );
}
