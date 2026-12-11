// SPDX-License-Identifier: AGPL-3.0-only
// 1-click and batch task creation controls for upcoming eSign contract obligations (#8022, Slice 49).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SignObligationRenewalListItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { OPEN_TASK_STATUSES } from '../../lib/agents.ts';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import {
  buildRenewalObligationTaskInput,
  isDuplicateOpenObligationTask,
  selectUpcomingRenewalEntries,
  type SignObligationTaskInput,
} from '../../lib/sign-obligation-tasks.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

interface SignObligationRowTaskButtonProps {
  slug: string;
  taskInput: SignObligationTaskInput;
  label?: string | undefined;
  className?: string | undefined;
  testId?: string | undefined;
}

export function SignObligationRowTaskButton({
  slug,
  taskInput,
  label,
  className,
  testId,
}: SignObligationRowTaskButtonProps) {
  const t = useTranslations('sign.obligationTasks');
  const [linkedTaskId, setLinkedTaskId] = useState<string | null>(null);
  const [wasDuplicate, setWasDuplicate] = useState(false);

  const createMutation = useMutation({
    mutationFn: async () => {
      const existing = await client.tasks.list({ status: [...OPEN_TASK_STATUSES] });
      if (isDuplicateOpenObligationTask(existing, taskInput.title)) {
        const normalizedTarget = taskInput.title.trim().replace(/\s+/g, ' ').toLowerCase();
        const match = existing.find(
          (item) => item.title.trim().replace(/\s+/g, ' ').toLowerCase() === normalizedTarget,
        );
        return { duplicate: true as const, taskId: match?.id ?? null };
      }
      const created = await client.tasks.create(taskInput);
      return { duplicate: false as const, taskId: created.taskId };
    },
    onSuccess: async (res) => {
      setWasDuplicate(res.duplicate);
      if (res.taskId) {
        setLinkedTaskId(res.taskId);
      }
      if (res.duplicate) {
        toast(t('duplicateToast'));
      } else {
        toast(t('createdToast'));
        await queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
      }
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  if (linkedTaskId && slug) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {wasDuplicate ? <Badge variant="outline">{t('alreadyTrackedBadge')}</Badge> : null}
        <Link
          to="/o/$slug/tasks/$id"
          params={{ slug, id: linkedTaskId }}
          onClick={(event) => event.stopPropagation()}
          className="inline-flex max-md:min-h-11 items-center text-xs font-medium text-link hover:underline"
          data-testid={testId ? `${testId}-link` : 'sign-obligation-task-link'}
        >
          {t('openTaskLink')}
        </Link>
      </span>
    );
  }

  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className={cn('max-md:min-h-11 min-h-11 sm:min-h-9', className)}
      loading={createMutation.isPending}
      onClick={(event) => {
        event.stopPropagation();
        createMutation.mutate();
      }}
      data-testid={testId ?? 'sign-obligation-task-btn'}
    >
      {createMutation.isPending ? t('creating') : (label ?? t('createButton'))}
    </Button>
  );
}

interface BatchItemResult {
  status: 'created' | 'skipped' | 'failed';
  taskId?: string | undefined;
  error?: string | undefined;
}

interface SignBatchObligationTasksDialogProps {
  slug: string;
  entries: readonly SignObligationRenewalListItem[];
  withinDays?: number | undefined;
  defaultOpen?: boolean | undefined;
}

export function SignBatchObligationTasksDialog({
  slug,
  entries,
  withinDays = 30,
  defaultOpen = false,
}: SignBatchObligationTasksDialogProps) {
  const t = useTranslations('sign.obligationTasks');
  const locale = useLocale();
  const f = useFormat();
  const activeLocale: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';

  const [open, setOpen] = useState(defaultOpen);
  const [resultsByEnvelopeId, setResultsByEnvelopeId] = useState<Record<string, BatchItemResult>>({});
  const [runError, setRunError] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);

  const upcomingEntries = useMemo(
    () => selectUpcomingRenewalEntries(entries, { withinDays }),
    [entries, withinDays],
  );

  const openTasksQuery = useQuery({
    ...orpc.tasks.list.queryOptions({ input: { status: [...OPEN_TASK_STATUSES] } }),
    enabled: open && upcomingEntries.length > 0,
  });

  const existingOpenTasks = openTasksQuery.data ?? [];
  const timeZone = browserTimeZone();

  const candidates = useMemo(() => {
    return upcomingEntries.map((entry) => {
      const taskInput = buildRenewalObligationTaskInput(entry, {
        slug,
        timeZone,
        locale: activeLocale,
      });
      const duplicate = isDuplicateOpenObligationTask(existingOpenTasks, taskInput.title);
      return { entry, taskInput, duplicate };
    });
  }, [upcomingEntries, slug, timeZone, activeLocale, existingOpenTasks]);

  const creatableCount = candidates.filter((item) => !item.duplicate).length;
  const hasRunResults = Object.keys(resultsByEnvelopeId).length > 0;

  const summary = useMemo(() => {
    let created = 0;
    let skipped = 0;
    let failed = 0;
    for (const res of Object.values(resultsByEnvelopeId)) {
      if (res.status === 'created') created += 1;
      else if (res.status === 'skipped') skipped += 1;
      else failed += 1;
    }
    return { created, skipped, failed };
  }, [resultsByEnvelopeId]);

  if (upcomingEntries.length === 0) return null;

  const handleOpenChange = (nextOpen: boolean) => {
    if (isRunning) return;
    setOpen(nextOpen);
    if (nextOpen) {
      setResultsByEnvelopeId({});
      setRunError(null);
    }
  };

  const handleConfirmBatch = async () => {
    if (isRunning) return;
    setIsRunning(true);
    setRunError(null);
    const nextResults: Record<string, BatchItemResult> = {};
    const trackedOpenTasks: Array<{ title: string; status?: string }> = [...existingOpenTasks];

    try {
      for (const item of candidates) {
        if (isDuplicateOpenObligationTask(trackedOpenTasks, item.taskInput.title)) {
          nextResults[item.entry.envelope.id] = { status: 'skipped' };
          continue;
        }
        try {
          const created = await client.tasks.create(item.taskInput);
          nextResults[item.entry.envelope.id] = { status: 'created', taskId: created.taskId };
          trackedOpenTasks.push({ title: item.taskInput.title, status: 'todo' });
        } catch (err) {
          nextResults[item.entry.envelope.id] = { status: 'failed', error: errorMessage(err) };
        }
      }
      setResultsByEnvelopeId(nextResults);
      let createdCount = 0;
      let skippedCount = 0;
      let failedCount = 0;
      for (const res of Object.values(nextResults)) {
        if (res.status === 'created') createdCount += 1;
        else if (res.status === 'skipped') skippedCount += 1;
        else failedCount += 1;
      }
      if (createdCount > 0) {
        await queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
      }
      toast(
        t('batchResultSummary', {
          created: String(createdCount),
          skipped: String(skippedCount),
          failed: String(failedCount),
        }),
      );
    } catch (err) {
      setRunError(errorMessage(err));
    } finally {
      setIsRunning(false);
    }
  };

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0 max-md:min-h-11 min-h-11 sm:min-h-9"
        onClick={() => handleOpenChange(true)}
        data-testid="sign-batch-obligation-tasks-trigger"
      >
        {t('batchTrigger', { count: String(upcomingEntries.length) })}
      </Button>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="max-w-lg" closeLabel={t('batchClose')} data-testid="sign-batch-obligation-tasks-dialog">
          <DialogHeader>
            <DialogTitle>{t('batchTitle')}</DialogTitle>
            <DialogDescription>{t('batchSubtitle')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-3 text-xs">
            {openTasksQuery.isLoading ? (
              <p className="text-muted-foreground">{t('batchLoading')}</p>
            ) : null}
            {openTasksQuery.isError ? <ErrorText>{errorMessage(openTasksQuery.error)}</ErrorText> : null}
            {runError ? <ErrorText>{runError}</ErrorText> : null}

            {hasRunResults ? (
              <p
                className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-foreground"
                data-testid="sign-batch-obligation-tasks-summary"
              >
                {t('batchResultSummary', {
                  created: String(summary.created),
                  skipped: String(summary.skipped),
                  failed: String(summary.failed),
                })}
              </p>
            ) : null}

            {!openTasksQuery.isLoading && !hasRunResults && creatableCount === 0 ? (
              <p className="rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {t('batchAllTracked')}
              </p>
            ) : null}

            <ul
              className="max-h-72 space-y-2 overflow-y-auto pr-1"
              data-testid="sign-batch-obligation-tasks-preview-list"
            >
              {candidates.map(({ entry, taskInput, duplicate }) => {
                const result = resultsByEnvelopeId[entry.envelope.id];
                return (
                  <li
                    key={entry.envelope.id}
                    className="flex flex-wrap items-start justify-between gap-2 rounded-md border bg-card px-3 py-2"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="font-medium text-foreground">{taskInput.title}</p>
                      <p className="text-xs text-muted-foreground">
                        {taskInput.due ? t('batchDueLabel', { date: f.date(taskInput.due) }) : t('batchNoDue')}
                      </p>
                      {result?.error ? <p className="text-xs text-destructive">{result.error}</p> : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {result ? (
                        <>
                          <Badge
                            variant={
                              result.status === 'created'
                                ? 'success'
                                : result.status === 'failed'
                                  ? 'destructive'
                                  : 'outline'
                            }
                          >
                            {result.status === 'created'
                              ? t('batchStatusCreated')
                              : result.status === 'failed'
                                ? t('batchStatusFailed')
                                : t('batchStatusSkipped')}
                          </Badge>
                          {result.taskId && slug ? (
                            <Link
                              to="/o/$slug/tasks/$id"
                              params={{ slug, id: result.taskId }}
                              className="inline-flex max-md:min-h-11 items-center text-xs font-medium text-link hover:underline"
                            >
                              {t('openTaskLink')}
                            </Link>
                          ) : null}
                        </>
                      ) : (
                        <Badge variant={duplicate ? 'outline' : 'secondary'}>
                          {duplicate ? t('batchWillSkipBadge') : t('batchWillCreateBadge')}
                        </Badge>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>

          <DialogFooter className="gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11 min-h-11 sm:min-h-9"
              disabled={isRunning}
              onClick={() => handleOpenChange(false)}
            >
              {hasRunResults ? t('batchClose') : t('batchCancel')}
            </Button>
            {!hasRunResults ? (
              <Button
                type="button"
                size="sm"
                className="max-md:min-h-11 min-h-11 sm:min-h-9"
                loading={isRunning}
                disabled={isRunning || openTasksQuery.isLoading || creatableCount === 0}
                onClick={() => void handleConfirmBatch()}
                data-testid="sign-batch-obligation-tasks-confirm"
              >
                {isRunning
                  ? t('batchCreating')
                  : t('batchConfirm', { count: String(creatableCount) })}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
