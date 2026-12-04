// SPDX-License-Identifier: AGPL-3.0-only
// Real 1-level sub-issues panel and connected container (#6340, ADR-0064).
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_TASK_SUB_ISSUES_MAX,
  PROJECT_TASK_TITLE_MAX,
  type ProjectSubIssue,
  type ProjectSubIssueParentRef,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';
import { Link } from '@tanstack/react-router';
import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { ISSUE_TYPE_ICON_NAME, PRIORITY_ICON_NAME, taskStatusVariant } from '../lib/projects.ts';
import { taskTitleText } from '../lib/task-title.ts';
import { ErrorText } from './ui.tsx';

export function filterLinkableSubIssueCandidates(
  projectTasks: readonly ProjectTaskCard[],
  taskId: string,
  subIssues: readonly ProjectSubIssue[],
): ProjectTaskCard[] {
  const linkedIds = new Set(subIssues.map((item) => item.taskId));
  return projectTasks.filter(
    (candidate) =>
      candidate.id !== taskId &&
      !linkedIds.has(candidate.id) &&
      candidate.parentTaskId === undefined &&
      candidate.parentProjectTaskId === undefined &&
      (candidate.subIssueCount ?? 0) === 0 &&
      candidate.status !== 'cancelled',
  );
}

export function ProjectSubIssuesPanel({
  slug,
  taskId,
  parent,
  subIssues,
  subIssueCount,
  subIssueDoneCount,
  projectTasks,
  canWrite,
  loading = false,
  busy = false,
  error = null,
  onCreateSubIssue,
  onSetParent,
  onToggleSubIssueStatus,
}: {
  slug: string;
  taskId: string;
  parent: ProjectSubIssueParentRef | null;
  subIssues: readonly ProjectSubIssue[];
  subIssueCount: number;
  subIssueDoneCount: number;
  projectTasks: readonly ProjectTaskCard[];
  canWrite: boolean;
  loading?: boolean;
  busy?: boolean;
  error?: unknown;
  onCreateSubIssue: (title: string, done: () => void) => void;
  onSetParent: (targetTaskId: string, parentTaskId: string | null) => void;
  onToggleSubIssueStatus: (subIssue: ProjectSubIssue) => void;
}) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const quickAddId = useId();
  const linkSelectId = useId();

  const [newTitle, setNewTitle] = useState('');
  const [selectedCandidateId, setSelectedCandidateId] = useState('');

  // Account for tasks whose `parentTaskId` field is explicitly null vs undefined cleanly.
  const candidates = useMemo(() => {
    const linkedIds = new Set(subIssues.map((item) => item.taskId));
    return projectTasks.filter(
      (candidate) =>
        candidate.id !== taskId &&
        !linkedIds.has(candidate.id) &&
        !candidate.parentTaskId &&
        !candidate.parentProjectTaskId &&
        (candidate.subIssueCount ?? 0) === 0 &&
        candidate.status !== 'cancelled',
    );
  }, [projectTasks, taskId, subIssues]);

  const effectiveCandidateId = candidates.some((c) => c.id === selectedCandidateId) ? selectedCandidateId : '';
  const atLimit = subIssues.length >= PROJECT_TASK_SUB_ISSUES_MAX;
  const pct = subIssueCount > 0 ? Math.round((subIssueDoneCount / subIssueCount) * 100) : 0;

  const handleQuickAdd = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = newTitle.trim();
    if (!canWrite || parent !== null || atLimit || !trimmed || busy) return;
    onCreateSubIssue(trimmed, () => setNewTitle(''));
  };

  const handleLinkExisting = (e: FormEvent) => {
    e.preventDefault();
    if (!canWrite || parent !== null || atLimit || !effectiveCandidateId || busy) return;
    onSetParent(effectiveCandidateId, taskId);
    setSelectedCandidateId('');
  };

  return (
    <section
      aria-label={t('softwareMeta.subIssues.heading')}
      className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
      data-testid="project-sub-issues-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <ProjectIcon name="folderTree" className="size-4 text-muted-foreground" />
          <span>{t('softwareMeta.subIssues.heading')}</span>
        </h3>
        {parent === null && subIssueCount > 0 && (
          <Badge variant="outline" className="h-5 px-2 text-[11px] tabular-nums" data-testid="sub-issues-progress-badge">
            {t('softwareMeta.subIssues.progress', { done: String(subIssueDoneCount), total: String(subIssueCount) })}
          </Badge>
        )}
      </div>

      {parent === null && subIssueCount > 0 && (
        <div
          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={t('softwareMeta.subIssues.heading')}
        >
          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
        </div>
      )}

      {error !== null && <ErrorText>{errorMessage(error)}</ErrorText>}

      {loading ? (
        <p className="text-xs text-muted-foreground">...</p>
      ) : parent !== null ? (
        <div className="space-y-2" data-testid="sub-issue-parent-banner">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2">
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t('softwareMeta.subIssues.parentBannerLabel')}
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                {parent.taskKey && (
                  <Badge variant="outline" className="h-5 font-mono text-[11px]">
                    {parent.taskKey}
                  </Badge>
                )}
                <Link
                  to="/o/$slug/tasks/$id"
                  params={{ slug, id: parent.taskId }}
                  className="truncate text-sm font-medium text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {parent.title}
                </Link>
                <Badge variant={taskStatusVariant(parent.status)} className="h-5 text-[11px]">
                  {tt(`status.${parent.status}`)}
                </Badge>
              </div>
            </div>
            {canWrite && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => onSetParent(taskId, null)}
                data-testid="detach-from-parent-button"
                className="min-h-11 md:min-h-8"
              >
                <ProjectIcon name="unlink" />
                <span>{t('softwareMeta.subIssues.detachParent')}</span>
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground" data-testid="sub-issue-depth-hint">
            {t('softwareMeta.subIssues.depthBlockedHint')}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {subIssues.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('softwareMeta.subIssues.empty')}</p>
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-md border border-border bg-card" data-testid="sub-issues-list">
              {subIssues.map((sub) => {
                const isDone = sub.status === 'done';
                const displayTitle = taskTitleText({ title: sub.title, tainted: sub.tainted });
                return (
                  <li
                    key={sub.taskId}
                    data-testid={`sub-issue-row-${sub.taskId}`}
                    className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={isDone}
                        aria-label={
                          isDone
                            ? t('softwareMeta.subIssues.reopenOf', { title: displayTitle })
                            : t('softwareMeta.subIssues.toggleDoneOf', { title: displayTitle })
                        }
                        disabled={!canWrite || sub.checkedOut || busy}
                        onClick={() => onToggleSubIssueStatus(sub)}
                        data-testid={`sub-issue-toggle-${sub.taskId}`}
                        className={`inline-flex size-11 shrink-0 items-center justify-center rounded-md border transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7 ${
                          isDone
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'border-border bg-background text-muted-foreground hover:border-foreground'
                        } disabled:cursor-not-allowed disabled:opacity-50`}
                      >
                        {isDone && <ProjectIcon name="check" className="size-3.5" />}
                      </button>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {sub.taskKey && (
                            <Badge variant="outline" className="h-5 font-mono text-[11px]">
                              {sub.taskKey}
                            </Badge>
                          )}
                          {sub.issueType !== 'task' && (
                            <ProjectIcon name={ISSUE_TYPE_ICON_NAME[sub.issueType]} className="size-3.5 text-muted-foreground" />
                          )}
                          {sub.priority !== 'none' && (
                            <ProjectIcon name={PRIORITY_ICON_NAME[sub.priority]} className="size-3.5 text-muted-foreground" />
                          )}
                          <Link
                            to="/o/$slug/tasks/$id"
                            params={{ slug, id: sub.taskId }}
                            className={`truncate text-sm font-medium hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                              isDone ? 'text-muted-foreground line-through' : 'text-foreground'
                            }`}
                          >
                            {displayTitle}
                          </Link>
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Badge variant={taskStatusVariant(sub.status)} className="h-5 text-[11px]">
                        {tt(`status.${sub.status}`)}
                      </Badge>
                      {canWrite && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          aria-label={`${t('softwareMeta.subIssues.unlinkAction')}: ${displayTitle}`}
                          title={t('softwareMeta.subIssues.unlinkAction')}
                          onClick={() => onSetParent(sub.taskId, null)}
                          data-testid={`sub-issue-unlink-${sub.taskId}`}
                          className="min-h-11 md:min-h-8"
                        >
                          <ProjectIcon name="unlink" />
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {canWrite && (
            <div className="space-y-2.5">
              {atLimit ? (
                <p className="text-xs text-muted-foreground">{t('softwareMeta.subIssues.capHint')}</p>
              ) : (
                <>
                  <form onSubmit={handleQuickAdd} className="flex flex-wrap items-center gap-2" data-testid="sub-issue-quick-add-form">
                    <Label htmlFor={quickAddId} className="sr-only">
                      {t('softwareMeta.subIssues.quickAddPlaceholder')}
                    </Label>
                    <Input
                      id={quickAddId}
                      maxLength={PROJECT_TASK_TITLE_MAX}
                      placeholder={t('softwareMeta.subIssues.quickAddPlaceholder')}
                      value={newTitle}
                      onChange={(e) => setNewTitle(e.target.value)}
                      className="min-h-11 min-w-44 flex-1 bg-background md:min-h-9"
                    />
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      disabled={!newTitle.trim() || busy}
                      data-testid="sub-issue-quick-add-submit"
                      className="min-h-11 md:min-h-9"
                    >
                      <ProjectIcon name="plus" />
                      <span>{t('softwareMeta.subIssues.quickAddBtn')}</span>
                    </Button>
                  </form>

                  {candidates.length > 0 && (
                    <form onSubmit={handleLinkExisting} className="flex flex-wrap items-center gap-2" data-testid="sub-issue-link-form">
                      <Label htmlFor={linkSelectId} className="sr-only">
                        {t('softwareMeta.subIssues.linkExistingLabel')}
                      </Label>
                      <NativeSelect
                        id={linkSelectId}
                        aria-label={t('softwareMeta.subIssues.linkExistingLabel')}
                        value={effectiveCandidateId}
                        onChange={(e) => setSelectedCandidateId(e.target.value)}
                        className="min-w-44 flex-1 text-xs [&>select]:min-h-11 md:[&>select]:min-h-9"
                      >
                        <NativeSelectOption value="">{t('softwareMeta.subIssues.linkExistingPlaceholder')}</NativeSelectOption>
                        {candidates.map((candidate) => (
                          <NativeSelectOption key={candidate.id} value={candidate.id}>
                            {candidate.taskKey ? `${candidate.taskKey} · ${taskTitleText(candidate)}` : taskTitleText(candidate)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <Button
                        type="submit"
                        size="sm"
                        variant="ghost"
                        disabled={!effectiveCandidateId || busy}
                        data-testid="sub-issue-link-submit"
                        className="min-h-11 md:min-h-9"
                      >
                        <ProjectIcon name="link" />
                        <span>{t('softwareMeta.subIssues.linkExistingBtn')}</span>
                      </Button>
                    </form>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function ProjectSubIssuesSection({
  slug,
  projectId,
  taskId,
  canWrite,
  projectTasks,
  onChanged,
}: {
  slug: string;
  projectId: string;
  taskId: string;
  canWrite: boolean;
  projectTasks?: readonly ProjectTaskCard[] | undefined;
  onChanged?: () => void;
}) {
  const createKeyRef = useRef<{ title: string; key: string } | null>(null);
  const parentKeyRef = useRef<{ sig: string; key: string } | null>(null);

  const subIssuesQuery = useQuery({
    ...orpc.projects.task.listSubIssues.queryOptions({ input: { projectId, taskId } }),
    retry: false,
  });

  const boardQuery = useQuery({
    ...orpc.projects.board.queryOptions({ input: { projectId } }),
    enabled: canWrite && projectTasks === undefined,
    retry: false,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
    onChanged?.();
  };

  const createMutation = useMutation(
    orpc.projects.task.createSubIssue.mutationOptions({
      onSuccess: () => {
        createKeyRef.current = null;
        invalidate();
      },
    }),
  );

  const setParentMutation = useMutation(
    orpc.projects.task.setParent.mutationOptions({
      onSuccess: () => {
        parentKeyRef.current = null;
        invalidate();
      },
    }),
  );

  const toggleStatusMutation = useMutation(
    orpc.tasks.setStatus.mutationOptions({
      onSuccess: invalidate,
    }),
  );

  const tasks = projectTasks ?? boardQuery.data?.tasks ?? [];

  return (
    <ProjectSubIssuesPanel
      slug={slug}
      taskId={taskId}
      parent={subIssuesQuery.data?.parent ?? null}
      subIssues={subIssuesQuery.data?.subIssues ?? []}
      subIssueCount={subIssuesQuery.data?.subIssueCount ?? 0}
      subIssueDoneCount={subIssuesQuery.data?.subIssueDoneCount ?? 0}
      projectTasks={tasks}
      canWrite={canWrite}
      loading={subIssuesQuery.isPending}
      busy={createMutation.isPending || setParentMutation.isPending || toggleStatusMutation.isPending}
      error={subIssuesQuery.error ?? createMutation.error ?? setParentMutation.error ?? toggleStatusMutation.error}
      onCreateSubIssue={(title, done) => {
        setParentMutation.reset();
        const key = createKeyRef.current?.title === title ? createKeyRef.current.key : crypto.randomUUID();
        createKeyRef.current = { title, key };
        createMutation.mutate(
          {
            projectId,
            parentTaskId: taskId,
            title,
            idempotencyKey: key,
          },
          { onSuccess: done },
        );
      }}
      onSetParent={(targetTaskId, parentTaskId) => {
        createMutation.reset();
        const sig = `${targetTaskId}:${parentTaskId ?? 'null'}`;
        const key = parentKeyRef.current?.sig === sig ? parentKeyRef.current.key : crypto.randomUUID();
        parentKeyRef.current = { sig, key };
        setParentMutation.mutate({
          projectId,
          taskId: targetTaskId,
          parentTaskId,
          idempotencyKey: key,
        });
      }}
      onToggleSubIssueStatus={(sub) => {
        const nextStatus = sub.status === 'done' ? 'todo' : 'done';
        toggleStatusMutation.mutate({
          id: sub.taskId,
          status: nextStatus,
          idempotencyKey: crypto.randomUUID(),
        });
      }}
    />
  );
}
