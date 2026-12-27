// SPDX-License-Identifier: AGPL-3.0-only
// The meetings of a project, on its page (#5887, upgraded #12116): the meetings the viewer may read that the recorder linked to this project, newest first, each with its day, how many decisions are published and how many
// published action items are still open. Counts and a title only. The server returns only the meetings the viewer reads (an attendees-only meeting is not a row for anyone else, and its title never reaches
// this screen). Without `showEmptyActions`, a project with no readable meeting renders null; a viewer always renders null regardless of `showEmptyActions`.
// With `showEmptyActions` enabled on a non-archived project, non-viewer members can lazily pick a recorder-owned meeting to link, launch Record New Meeting prefilled for the project, or extract tasks from a linked meeting.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { formatSafeDate, resolveLinkedMeetingsSlug } from '../lib/linked-meetings-utils.ts';
import { getMeetingReelCopy, resolveReelLocale } from '../lib/meeting-reel.ts';
import { useModulesVersion } from '../lib/org-modules.ts';
import {
  buildProjectMeetingRecordSearch,
  filterLinkableProjectMeetings,
} from '../lib/project-meetings-workbench.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { CrossMeetingRollup } from './cross-meeting-rollup.tsx';
import { meetingsInstalled } from './linked-meetings.tsx';
import { MeetingMemoryTimelineCard } from './meeting-memory-timeline-card.tsx';
import { MeetingProjectStatus } from './meeting-project-status.tsx';
import { ErrorText } from './ui.tsx';

type AddProjectLinkVariables = {
  meetingId: string;
  projectId: string;
  slug: string;
  orgId: string;
  scopeKey: string;
  epoch: number;
};

type AddProjectLinkContext = {
  startedOrg: string | null;
  slug: string;
  orgId: string;
  projectId: string;
  meetingId: string;
  scopeKey: string;
  epoch: number;
};

export function ProjectMeetingsCard({
  projectId,
  projectName,
  showEmptyActions = false,
  onExtractTasksFromMeeting,
}: {
  projectId: string;
  projectName?: string | undefined;
  showEmptyActions?: boolean | undefined;
  onExtractTasksFromMeeting?: ((meetingId: string, meetingTitle?: string) => void) | undefined;
}) {
  useModulesVersion();
  const t = useTranslations('meetings');
  const tp = useTranslations('projects.meetingsCard');
  const tc = useTranslations('common');
  const reelCopy = getMeetingReelCopy(resolveReelLocale(useLocale()));
  const f = useFormat();
  const baseId = useId();
  const pickerId = `${baseId}-picker`;
  const selectId = `${baseId}-select`;

  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const slug = resolveLinkedMeetingsSlug(params?.slug);
  const normalizedProjectId = typeof projectId === 'string' ? projectId.trim() : '';
  const hasScope = meetingsInstalled() && slug !== null && normalizedProjectId !== '';

  const [linkOpen, setLinkOpen] = useState(false);
  const [selectedMeetingId, setSelectedMeetingId] = useState('');
  const [linkError, setLinkError] = useState<unknown>(null);

  // The server answers owners, admins and members only: a viewer gets no card (and no refusal shown on every project).
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled: hasScope });
  const allowed = hasScope && org.data !== undefined && org.data.role !== 'viewer';
  const orgId = typeof org.data?.orgId === 'string' && org.data.orgId.trim() !== '' ? org.data.orgId.trim() : '';
  const scopeKey = `${slug ?? ''}\u0000${orgId}\u0000${normalizedProjectId}`;

  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setLinkOpen(false);
    setSelectedMeetingId('');
    setLinkError(null);
  }
  const [prevShowEmptyActions, setPrevShowEmptyActions] = useState(showEmptyActions);
  if (prevShowEmptyActions !== showEmptyActions) {
    setPrevShowEmptyActions(showEmptyActions);
    if (!showEmptyActions) {
      setLinkOpen(false);
      setSelectedMeetingId('');
      setLinkError(null);
    }
  }

  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  const activeSlugRef = useRef<string | null>(slug);
  const activeOrgIdRef = useRef(orgId);
  const lastScopeRef = useRef(scopeKey);
  const submittingRef = useRef(false);
  const submitEpochRef = useRef(0);

  const meetings = useQuery({
    ...orpc.meetings.links.projectCard.queryOptions({ input: { projectId: normalizedProjectId } }),
    enabled: allowed,
  });

  // ADR-0047: load meetings.list + me.get lazily only when the link-existing picker is opened.
  const pickerEnabled = allowed && showEmptyActions && linkOpen;
  const me = useQuery({ ...orpc.me.get.queryOptions(), enabled: pickerEnabled });
  const listMeetings = useQuery({
    ...orpc.meetings.list.queryOptions({ input: { limit: 100 } }),
    enabled: pickerEnabled,
  });

  const addLink = useMutation<unknown, unknown, AddProjectLinkVariables, AddProjectLinkContext>({
    mutationFn: ({ meetingId, projectId: reqProjectId }) =>
      client.meetings.links.add({ meetingId, kind: 'project', targetId: reqProjectId }),
    onMutate: (vars) => ({
      startedOrg: getCurrentOrg(),
      slug: vars.slug,
      orgId: vars.orgId,
      projectId: vars.projectId,
      meetingId: vars.meetingId,
      scopeKey: vars.scopeKey,
      epoch: vars.epoch,
    }),
    onSuccess: (_data, _vars, ctx) => {
      if (!ctx) return;
      const orgChanged =
        getCurrentOrg() !== ctx.startedOrg ||
        activeSlugRef.current !== ctx.slug ||
        (ctx.orgId !== '' && activeOrgIdRef.current !== ctx.orgId);
      if (orgChanged) return;

      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.links.projectCard.key({ input: { projectId: ctx.projectId } }),
      });
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.links.byTarget.key({ input: { kind: 'project', targetId: ctx.projectId } }),
      });
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.links.list.key({ input: { meetingId: ctx.meetingId } }),
      });
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.links.suggest.key({ input: { meetingId: ctx.meetingId } }),
      });
      void queryClient.invalidateQueries({
        queryKey: orpc.meetings.series.contextHistory.key({ input: { meetingId: ctx.meetingId } }),
      });

      if (!mountedRef.current || activeScopeRef.current !== ctx.scopeKey || submitEpochRef.current !== ctx.epoch) return;
      setSelectedMeetingId('');
      setLinkError(null);
      setLinkOpen(false);
    },
    onError: (err, _vars, ctx) => {
      if (!ctx || !mountedRef.current) return;
      const orgChanged =
        getCurrentOrg() !== ctx.startedOrg ||
        activeSlugRef.current !== ctx.slug ||
        (ctx.orgId !== '' && activeOrgIdRef.current !== ctx.orgId);
      if (orgChanged || activeScopeRef.current !== ctx.scopeKey || submitEpochRef.current !== ctx.epoch) return;
      setLinkError(err ?? new Error('Failed to link meeting'));
    },
    onSettled: (_data, _err, _vars, ctx) => {
      if (!ctx || submitEpochRef.current === ctx.epoch) {
        submittingRef.current = false;
      }
    },
  });

  const addLinkResetRef = useRef(addLink.reset);
  useEffect(() => {
    addLinkResetRef.current = addLink.reset;
  }, [addLink.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitEpochRef.current += 1;
      submittingRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeScopeRef.current = scopeKey;
    activeSlugRef.current = slug;
    activeOrgIdRef.current = orgId;
    if (lastScopeRef.current === scopeKey) return;
    lastScopeRef.current = scopeKey;
    submitEpochRef.current += 1;
    submittingRef.current = false;
    setLinkOpen(false);
    setSelectedMeetingId('');
    setLinkError(null);
    addLinkResetRef.current();
  }, [scopeKey, slug, orgId]);

  const availableToLink = useMemo(() => {
    const linkedIds = new Set((meetings.data ?? []).map((m) => m.meetingId));
    return filterLinkableProjectMeetings(listMeetings.data ?? [], linkedIds, me.data?.userId);
  }, [meetings.data, listMeetings.data, me.data?.userId]);

  const pickerLoading = listMeetings.isLoading || me.isLoading || meetings.isLoading;
  const pickerError = listMeetings.error ?? me.error;

  useEffect(() => {
    if (!selectedMeetingId || pickerLoading) return;
    if (!availableToLink.some((m) => m.id === selectedMeetingId)) {
      setSelectedMeetingId('');
    }
  }, [selectedMeetingId, availableToLink, pickerLoading]);

  if (!allowed || slug === null || meetings.isLoading) return null;
  if (meetings.error) return <ErrorText>{errorMessage(meetings.error)}</ErrorText>;
  const rows = meetings.data ?? [];
  if (rows.length === 0 && !showEmptyActions) return null;

  const statusScopeKey = `${slug}\u0000${orgId}\u0000${normalizedProjectId}`;
  const recordSearch = buildProjectMeetingRecordSearch(normalizedProjectId, projectName);
  const isSubmitting = addLink.isPending && addLink.variables?.scopeKey === scopeKey;

  const handleLinkSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || isSubmitting) return;
    if (!selectedMeetingId) return;
    if (!availableToLink.some((m) => m.id === selectedMeetingId)) {
      setSelectedMeetingId('');
      return;
    }
    submittingRef.current = true;
    const epoch = ++submitEpochRef.current;
    setLinkError(null);
    try {
      addLink.mutate({
        meetingId: selectedMeetingId,
        projectId: normalizedProjectId,
        slug,
        orgId,
        scopeKey,
        epoch,
      });
    } catch (err) {
      if (submitEpochRef.current === epoch) {
        submittingRef.current = false;
      }
      if (mountedRef.current && activeScopeRef.current === scopeKey) {
        setLinkError(err ?? new Error('Failed to link meeting'));
      }
    }
  };

  return (
    <Card data-testid={rows.length > 0 ? 'project-meetings' : 'project-meetings-empty-card'}>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle role="heading" aria-level={2} className="text-sm font-medium">
          {t('links.forProject')}
        </CardTitle>
        {(rows.length > 0 || showEmptyActions) && (
          <div className="flex flex-wrap items-center gap-2">
            {rows.length > 0 && (
              <Link
                to="/$slug/meetings/reel"
                params={{ slug }}
                search={{ targetKind: 'project', targetId: normalizedProjectId }}
                className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                data-testid="project-meetings-open-reel"
              >
                {reelCopy.entryButton}
              </Link>
            )}
            {showEmptyActions && (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  aria-expanded={linkOpen}
                  aria-controls={linkOpen ? pickerId : undefined}
                  onClick={() => {
                    setLinkError(null);
                    setLinkOpen((prev) => !prev);
                  }}
                  data-testid="project-meetings-toggle-picker"
                >
                  {linkOpen ? tp('cancelLink') : tp('linkExisting')}
                </Button>
                {recordSearch !== null && (
                  <Link
                    to="/$slug/meetings/record"
                    params={{ slug }}
                    search={recordSearch}
                    className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                    data-testid="project-meetings-record-new"
                  >
                    {tp('recordNew')}
                  </Link>
                )}
              </>
            )}
          </div>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {showEmptyActions && linkOpen && (
          <form
            id={pickerId}
            onSubmit={handleLinkSubmit}
            aria-busy={pickerLoading || isSubmitting ? true : undefined}
            className="space-y-2 rounded-md border border-border/70 p-3"
            data-testid="project-meetings-picker"
          >
            {!pickerLoading && !pickerError && availableToLink.length > 0 ? (
              <Label htmlFor={selectId}>{tp('linkSelectLabel')}</Label>
            ) : (
              <p className="text-sm font-medium leading-none">{tp('linkSelectLabel')}</p>
            )}
            <p className="text-xs text-muted-foreground">{tp('linkRecorderHint')}</p>
            {pickerLoading ? (
              <p
                role="status"
                aria-live="polite"
                aria-busy="true"
                className="text-xs text-muted-foreground"
                data-testid="project-meetings-picker-loading"
              >
                {tc('loading')}
              </p>
            ) : pickerError ? (
              <ErrorText>{errorMessage(pickerError)}</ErrorText>
            ) : availableToLink.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="project-meetings-picker-empty">
                {tp('linkNoAvailable')}
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                <NativeSelect
                  id={selectId}
                  value={selectedMeetingId}
                  onChange={(e) => {
                    setSelectedMeetingId(e.target.value);
                    setLinkError(null);
                  }}
                  className={`min-w-48 flex-1 ${PHONE_TARGET}`}
                  data-testid="project-meetings-select"
                >
                  <NativeSelectOption value="">{tp('linkSelectPlaceholder')}</NativeSelectOption>
                  {availableToLink.map((m) => {
                    const dateLabel = formatSafeDate(m.startedAt, f.date);
                    return (
                      <NativeSelectOption key={m.id} value={m.id}>
                        {dateLabel !== null ? `${m.title} (${dateLabel})` : m.title}
                      </NativeSelectOption>
                    );
                  })}
                </NativeSelect>
                <Button
                  type="submit"
                  size="sm"
                  className={PHONE_TARGET}
                  disabled={!selectedMeetingId || isSubmitting}
                  loading={isSubmitting}
                  data-testid="project-meetings-add-btn"
                >
                  {tp('linkAddBtn')}
                </Button>
              </div>
            )}
            {linkError !== null && <ErrorText>{errorMessage(linkError)}</ErrorText>}
          </form>
        )}

        {rows.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="project-meetings-empty">
            {tp('empty')}
          </p>
        ) : (
          <>
            <CrossMeetingRollup
              key={`${statusScopeKey}-rollup`}
              slug={slug}
              orgId={orgId || undefined}
              orgRole={org.data?.role}
              orgMembers={org.data?.members}
              kind="project"
              targetId={normalizedProjectId}
              projectName={projectName}
              canRecordNew={showEmptyActions}
              meetings={rows}
            />
            <MeetingMemoryTimelineCard
              key={`${statusScopeKey}-memory`}
              slug={slug}
              orgId={orgId || undefined}
              orgRole={org.data?.role}
              orgMembers={org.data?.members}
              kind="project"
              targetId={normalizedProjectId}
              meetings={rows}
              embedded
            />
            <ul className="space-y-1 text-sm">
              {rows.map((m) => {
                const dateLabel = formatSafeDate(m.startedAt, f.date);
                return (
                  <li key={m.meetingId} className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1" data-testid="project-meeting">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                      <Link
                        to="/$slug/meetings/$id"
                        params={{ slug, id: m.meetingId }}
                        className={`font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}
                      >
                        {m.title}
                      </Link>
                      {dateLabel !== null && <span className="text-xs text-muted-foreground">{dateLabel}</span>}
                      {m.decisions > 0 && <Badge variant="outline">{t('links.projectDecisions', { count: String(m.decisions) })}</Badge>}
                      {m.openItems > 0 && <Badge variant="outline">{t('links.projectOpen', { count: String(m.openItems) })}</Badge>}
                    </div>
                    {onExtractTasksFromMeeting && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={PHONE_TARGET}
                        aria-label={tp('extractTasksFor', { title: m.title })}
                        onClick={() => onExtractTasksFromMeeting(m.meetingId, m.title)}
                        data-testid="project-meeting-extract-tasks"
                      >
                        {tp('extractTasks')}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
            <MeetingProjectStatus key={statusScopeKey} projectId={normalizedProjectId} slug={slug} />
          </>
        )}
      </CardContent>
    </Card>
  );
}
