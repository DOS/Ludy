// SPDX-License-Identifier: AGPL-3.0-only
// @Vy Monday Portfolio Executive Brief Dialog (Wave 17E Slice 3, Refs #8341).
// Displays deterministic or Vy AI 5-bullet executive brief in an editable textarea so a human reviews/edits
// before copying, saving as a Note (notes.note.create), or sharing into Project Comms (projects.comms.thread.create).
// Never auto-saves or auto-posts without explicit human action.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_COMMS_MESSAGE_BODY_MAX,
  PROJECT_COMMS_THREAD_TITLE_MAX,
  type ProjectPortfolioExecutiveBriefResult,
  type ProjectPortfolioItem,
} from '@ludy/kernel-contract';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { notesInstalled } from '../notes-panel.tsx';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface ProjectPortfolioBriefDialogProps {
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  includeArchived: boolean;
  projects: readonly ProjectPortfolioItem[];
  initialBrief?: ProjectPortfolioExecutiveBriefResult | null;
}

type BriefStateNoticeKey =
  | 'brief.stateOff'
  | 'brief.statePaused'
  | 'brief.stateForbidden'
  | 'brief.stateBudget'
  | 'brief.stateBusy'
  | 'brief.stateUnavailable'
  | 'brief.stateEmpty';

function briefStateNoticeKey(
  state: ProjectPortfolioExecutiveBriefResult['aiState'],
): BriefStateNoticeKey | null {
  switch (state) {
    case 'off':
      return 'brief.stateOff';
    case 'paused':
      return 'brief.statePaused';
    case 'forbidden':
      return 'brief.stateForbidden';
    case 'budget':
      return 'brief.stateBudget';
    case 'busy':
      return 'brief.stateBusy';
    case 'unavailable':
      return 'brief.stateUnavailable';
    case 'empty':
      return 'brief.stateEmpty';
    default:
      return null;
  }
}

export function ProjectPortfolioBriefDialog({
  slug,
  open,
  onOpenChange,
  includeArchived,
  projects,
  initialBrief = null,
}: ProjectPortfolioBriefDialogProps) {
  const tp = useTranslations('projects.portfolio');
  const tc = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const baseId = useId();

  const [brief, setBrief] = useState<ProjectPortfolioExecutiveBriefResult | null>(initialBrief);
  const [titleDraft, setTitleDraft] = useState(initialBrief?.title ?? '');
  const [bodyDraft, setBodyDraft] = useState(initialBrief?.markdown ?? '');
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [savedNoteId, setSavedNoteId] = useState<string | null>(null);
  const [shareCommsOpen, setShareCommsOpen] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [selectedChannelId, setSelectedChannelId] = useState('');
  const [postedComms, setPostedComms] = useState<{
    projectId: string;
    channelId: string;
    threadId: string;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const fetchedForOpenRef = useRef(false);

  const activeCommsProjects = useMemo(
    () => projects.filter((p) => p.status !== 'archived' && p.canWrite),
    [projects],
  );
  const hasPrivateProjects = useMemo(
    () => Boolean(brief?.includesPrivateProjects) || projects.some((p) => p.visibility === 'private'),
    [brief?.includesPrivateProjects, projects],
  );

  const targetProject = useMemo(
    () => activeCommsProjects.find((p) => p.id === selectedProjectId) ?? activeCommsProjects[0] ?? null,
    [activeCommsProjects, selectedProjectId],
  );
  const effectiveProjectId = targetProject?.id ?? '';
  const sharingPrivateToOrgProject =
    hasPrivateProjects && targetProject !== null && targetProject.visibility === 'org';

  const generateBrief = useMutation({
    ...orpc.projects.portfolioExecutiveBrief.mutationOptions(),
    onSuccess: (res) => {
      setBrief(res);
      setTitleDraft(res.title);
      setBodyDraft(res.markdown);
      setCopyStatus(null);
      setSavedNoteId(null);
      setPostedComms(null);
      setActionError(null);
    },
    onError: (err) => {
      setActionError(errorMessage(err));
    },
  });

  const generateMutate = generateBrief.mutate;
  const generateReset = generateBrief.reset;

  useEffect(() => {
    if (!open) {
      fetchedForOpenRef.current = false;
      if (!initialBrief) {
        setBrief(null);
        setTitleDraft('');
        setBodyDraft('');
      }
      setCopyStatus(null);
      setSavedNoteId(null);
      setPostedComms(null);
      setShareCommsOpen(false);
      setActionError(null);
      return;
    }
    if (initialBrief) {
      setBrief(initialBrief);
      setTitleDraft(initialBrief.title);
      setBodyDraft(initialBrief.markdown);
      return;
    }
    if (!fetchedForOpenRef.current) {
      fetchedForOpenRef.current = true;
      generateReset();
      generateMutate({
        language: locale,
        ...(includeArchived ? { includeArchived: true } : {}),
      });
    }
  }, [open, initialBrief, locale, includeArchived, generateMutate, generateReset]);

  const channelsQuery = useQuery({
    ...orpc.projects.comms.channels.list.queryOptions({
      input: { projectId: effectiveProjectId || '00000000-0000-4000-8000-000000000000' },
    }),
    enabled: open && shareCommsOpen && Boolean(effectiveProjectId),
  });

  const activeChannels = useMemo(
    () => (channelsQuery.data?.channels ?? []).filter((ch) => ch.archivedAt === null),
    [channelsQuery.data],
  );

  const effectiveChannelId = activeChannels.some((ch) => ch.id === selectedChannelId)
    ? selectedChannelId
    : (activeChannels.find((ch) => ch.isDefault)?.id ?? activeChannels[0]?.id ?? '');

  const saveNoteMutation = useMutation({
    ...orpc.notes.create.mutationOptions(),
    onSuccess: (created) => {
      setSavedNoteId(created.noteId);
      setActionError(null);
      const notesApi = (orpc as { notes?: { key?: () => unknown[] } } | undefined)?.notes;
      void queryClient.invalidateQueries({
        queryKey: typeof notesApi?.key === 'function' ? notesApi.key() : ['notes'],
      });
      toast(tp('brief.savedNoteToast'), 'success');
    },
    onError: (err) => {
      const msg = errorMessage(err);
      setActionError(msg);
      toast(msg, 'error');
    },
  });

  const shareCommsMutation = useMutation({
    ...orpc.projects.comms.threads.create.mutationOptions(),
    onSuccess: (created) => {
      setPostedComms({
        projectId: created.thread.projectId,
        channelId: created.thread.channelId,
        threadId: created.thread.id,
      });
      setShareCommsOpen(false);
      setActionError(null);
      const commsApi = (orpc.projects as { comms?: { key?: () => unknown[] } } | undefined)?.comms;
      void queryClient.invalidateQueries({
        queryKey: typeof commsApi?.key === 'function' ? commsApi.key() : ['projects', 'comms'],
      });
      toast(tp('brief.sharedCommsToast'), 'success');
    },
    onError: (err) => {
      const msg = errorMessage(err);
      setActionError(msg);
      toast(msg, 'error');
    },
  });

  const handleRegenerate = () => {
    setActionError(null);
    generateBrief.mutate({
      language: locale,
      ...(includeArchived ? { includeArchived: true } : {}),
    });
  };

  const handleCopy = async () => {
    const cleanBody = bodyDraft.trim();
    const cleanTitle = titleDraft.trim();
    const payload = cleanBody.startsWith('#') ? cleanBody : `${cleanTitle}\n\n${cleanBody}`;
    if (!navigator.clipboard?.writeText) {
      setCopyStatus(tp('brief.copyUnsupported'));
      return;
    }
    try {
      await navigator.clipboard.writeText(payload);
      setCopyStatus(tp('brief.copiedStatus'));
    } catch {
      setCopyStatus(tp('brief.copyUnsupported'));
    }
  };

  const handleSaveAsNote = () => {
    const cleanTitle = titleDraft.trim();
    const cleanBody = bodyDraft.trim();
    if (!cleanTitle || !cleanBody || !brief?.canWrite) return;
    setActionError(null);
    saveNoteMutation.mutate({
      title: cleanTitle.slice(0, 200),
      body: cleanBody,
      tags: ['portfolio-brief', 'monday-brief'],
      visibility: hasPrivateProjects ? 'private' : 'org',
      tainted: brief.tainted,
    });
  };

  const handleShareToComms = () => {
    const cleanTitle = titleDraft.trim();
    const cleanBody = bodyDraft.trim();
    if (!cleanTitle || !cleanBody || !effectiveProjectId || !brief?.canWrite) return;
    setActionError(null);
    shareCommsMutation.mutate({
      projectId: effectiveProjectId,
      ...(effectiveChannelId ? { channelId: effectiveChannelId } : {}),
      title: cleanTitle.slice(0, PROJECT_COMMS_THREAD_TITLE_MAX),
      body: cleanBody.slice(0, PROJECT_COMMS_MESSAGE_BODY_MAX),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  let notesOn = false;
  if (open) {
    try {
      notesOn = notesInstalled();
    } catch {
      notesOn = false;
    }
  }
  const canSubmitDraft = Boolean(titleDraft.trim() && bodyDraft.trim());
  const stateKey = brief ? briefStateNoticeKey(brief.aiState) : null;
  const counts = brief?.counts;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="sm:max-w-2xl"
        data-testid="portfolio-brief-dialog"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle className="flex items-center gap-2">
              <ProjectIcon name="sparkles" className="size-4 text-primary" />
              <span>{tp('brief.title')}</span>
            </DialogTitle>
            {brief && (
              <Badge
                variant={brief.source === 'ai' ? 'secondary' : 'outline'}
                data-testid="portfolio-brief-source-badge"
              >
                {brief.source === 'ai' ? tp('brief.badgeAi') : tp('brief.badgeDeterministic')}
              </Badge>
            )}
          </div>
          <DialogDescription>{tp('brief.subtitle')}</DialogDescription>
        </DialogHeader>

        {generateBrief.isPending && !brief ? (
          <ListSkeleton />
        ) : brief ? (
          <div className="space-y-4">
            {/* Deterministic or Vy AI provenance banner */}
            {brief.tainted ? (
              <p
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="portfolio-brief-tainted-notice"
              >
                {tp('brief.taintedNotice')}
              </p>
            ) : stateKey ? (
              <p
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="portfolio-brief-state-notice"
              >
                {tp(stateKey)}
              </p>
            ) : null}

            {/* Compact semantic KPI summary strip (div cards, never invalid dl) */}
            {counts && (
              <div
                className="grid grid-cols-2 gap-2.5 sm:grid-cols-4"
                data-testid="portfolio-brief-kpi-strip"
              >
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tp('brief.kpiProjects')}</p>
                  <p
                    className="mt-1 text-base font-semibold tabular-nums text-foreground"
                    data-testid="portfolio-brief-kpi-projects"
                  >
                    {counts.totalProjects}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tp('brief.kpiAttention')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.atRiskCount + counts.offTrackCount > 0 ? 'text-warning' : 'text-foreground',
                    )}
                    data-testid="portfolio-brief-kpi-attention"
                  >
                    {counts.atRiskCount + counts.offTrackCount}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tp('brief.kpiOverdue')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.totalOverdueTasks > 0 ? 'text-destructive' : 'text-foreground',
                    )}
                    data-testid="portfolio-brief-kpi-overdue"
                  >
                    {counts.totalOverdueTasks}
                  </p>
                </Card>
                <Card className="p-2.5">
                  <p className="text-xs text-muted-foreground">{tp('brief.kpiSlipping')}</p>
                  <p
                    className={cn(
                      'mt-1 text-base font-semibold tabular-nums',
                      counts.slippingMilestoneCount > 0 ? 'text-destructive' : 'text-foreground',
                    )}
                    data-testid="portfolio-brief-kpi-slipping"
                  >
                    {counts.slippingMilestoneCount}
                  </p>
                </Card>
              </div>
            )}

            {hasPrivateProjects && (
              <p className="text-xs text-muted-foreground" data-testid="portfolio-brief-private-notice">
                {tp('brief.privateBriefNotice')}
              </p>
            )}

            {/* Human-editable brief title + 5-bullet markdown draft */}
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor={`${baseId}-title`} className="text-xs">
                  {tp('brief.titleLabel')}
                </Label>
                <Input
                  id={`${baseId}-title`}
                  value={titleDraft}
                  maxLength={200}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  className="min-h-11 md:min-h-9"
                  data-testid="portfolio-brief-title-input"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${baseId}-body`} className="text-xs">
                  {tp('brief.bodyLabel')}
                </Label>
                <Textarea
                  id={`${baseId}-body`}
                  rows={8}
                  value={bodyDraft}
                  onChange={(e) => setBodyDraft(e.target.value)}
                  className="font-sans text-sm leading-relaxed"
                  data-testid="portfolio-brief-markdown-textarea"
                />
              </div>
            </div>

            {/* Inline Comms target selector (human selects project/channel and clicks Confirm) */}
            {shareCommsOpen && (
              <div
                className="space-y-3 rounded-lg border border-border bg-muted/25 p-3"
                data-testid="portfolio-brief-comms-panel"
              >
                <p className="text-xs font-medium text-foreground">{tp('brief.shareCommsTitle')}</p>
                {activeCommsProjects.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{tp('brief.shareCommsNoProjects')}</p>
                ) : (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor={`${baseId}-comms-project`} className="text-xs">
                        {tp('brief.shareCommsProjectLabel')}
                      </Label>
                      <NativeSelect
                        id={`${baseId}-comms-project`}
                        value={effectiveProjectId}
                        onChange={(e) => {
                          setSelectedProjectId(e.target.value);
                          setSelectedChannelId('');
                        }}
                        className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
                        data-testid="portfolio-brief-comms-project"
                      >
                        {activeCommsProjects.map((proj) => (
                          <NativeSelectOption key={proj.id} value={proj.id}>
                            {proj.visibility === 'private'
                              ? `${proj.name} (${tp('brief.privateTag')})`
                              : proj.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`${baseId}-comms-channel`} className="text-xs">
                        {tp('brief.shareCommsChannelLabel')}
                      </Label>
                      <NativeSelect
                        id={`${baseId}-comms-channel`}
                        value={effectiveChannelId}
                        onChange={(e) => setSelectedChannelId(e.target.value)}
                        disabled={channelsQuery.isPending}
                        className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
                        data-testid="portfolio-brief-comms-channel"
                      >
                        {activeChannels.length === 0 ? (
                          <NativeSelectOption value="">{tp('brief.shareCommsDefaultChannel')}</NativeSelectOption>
                        ) : (
                          activeChannels.map((ch) => (
                            <NativeSelectOption key={ch.id} value={ch.id}>
                              #{ch.name}
                            </NativeSelectOption>
                          ))
                        )}
                      </NativeSelect>
                    </div>
                  </div>
                )}
                {sharingPrivateToOrgProject && (
                  <p
                    className="rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-xs text-warning"
                    data-testid="portfolio-brief-comms-private-warning"
                  >
                    {tp('brief.shareCommsPrivateWarning')}
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 md:min-h-8"
                    onClick={() => setShareCommsOpen(false)}
                  >
                    {tc('cancel')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-11 md:min-h-8"
                    disabled={!canSubmitDraft || !effectiveProjectId || shareCommsMutation.isPending}
                    loading={shareCommsMutation.isPending}
                    onClick={handleShareToComms}
                    data-testid="portfolio-brief-share-comms-confirm"
                  >
                    {tp('brief.shareCommsConfirm')}
                  </Button>
                </div>
              </div>
            )}

            {/* Accessible status feedback */}
            <div className="space-y-1">
              {copyStatus && (
                <span
                  role="status"
                  className="block text-xs text-muted-foreground"
                  data-testid="portfolio-brief-copy-status"
                >
                  {copyStatus}
                </span>
              )}
              {savedNoteId && (
                <p
                  role="status"
                  className="text-xs text-success"
                  data-testid="portfolio-brief-saved-note-status"
                >
                  <Link
                    to="/o/$slug/notes"
                    params={{ slug }}
                    search={{ note: savedNoteId }}
                    className="inline-flex min-h-11 items-center font-medium underline md:min-h-0"
                    data-testid="portfolio-brief-saved-note-link"
                  >
                    {tp('brief.savedNoteLink')}
                  </Link>
                </p>
              )}
              {postedComms && (
                <p
                  role="status"
                  className="text-xs text-success"
                  data-testid="portfolio-brief-shared-comms-status"
                >
                  {tp('brief.sharedCommsDone')}{' '}
                  <Link
                    to="/o/$slug/projects/$id"
                    params={{ slug, id: postedComms.projectId }}
                    className="inline-flex min-h-11 items-center font-medium underline md:min-h-0"
                    data-testid="portfolio-brief-open-comms-link"
                  >
                    {tp('brief.openCommsLink')}
                  </Link>
                </p>
              )}
              {actionError && <ErrorText>{actionError}</ErrorText>}
            </div>
          </div>
        ) : actionError ? (
          <ErrorText>{actionError}</ErrorText>
        ) : null}

        <DialogFooter className="flex-wrap items-center justify-between gap-2 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 md:min-h-9"
            disabled={generateBrief.isPending}
            loading={generateBrief.isPending}
            onClick={handleRegenerate}
            data-testid="portfolio-brief-refresh-btn"
          >
            <ProjectIcon name="repeat" />
            {tp('brief.regenerate')}
          </Button>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-9"
              disabled={!canSubmitDraft}
              onClick={() => {
                void handleCopy();
              }}
              data-testid="portfolio-brief-copy-btn"
            >
              <ProjectIcon name="template" />
              {tp('brief.copyBtn')}
            </Button>

            {brief?.canWrite && notesOn && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 md:min-h-9"
                disabled={!canSubmitDraft || saveNoteMutation.isPending}
                loading={saveNoteMutation.isPending}
                onClick={handleSaveAsNote}
                data-testid="portfolio-brief-save-note-btn"
              >
                <ProjectIcon name="file" />
                {tp('brief.saveNoteBtn')}
              </Button>
            )}

            {brief?.canWrite && activeCommsProjects.length > 0 && (
              <Button
                type="button"
                size="sm"
                className="min-h-11 md:min-h-9"
                disabled={!canSubmitDraft || shareCommsMutation.isPending}
                onClick={() => setShareCommsOpen((prev) => !prev)}
                data-testid="portfolio-brief-share-comms-toggle"
              >
                <ProjectIcon name="cornerDownRight" />
                {tp('brief.shareCommsToggle')}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
