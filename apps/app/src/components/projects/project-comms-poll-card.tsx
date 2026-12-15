// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18D Slice 3 (Refs #8657, #8654): Interactive Quick Poll voting card for Project Comms.
import { useMutation } from '@tanstack/react-query';
import type { ProjectCommsPoll } from '@ludy/kernel-contract';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

export interface PollOptionStat {
  id: string;
  label: string;
  votes: number;
  pct: number;
  votedByUser: boolean;
}

export interface PollTotals {
  totalVotes: number;
  uniqueVoters: number;
  optionStats: PollOptionStat[];
}

export function computePollTotals(
  poll: ProjectCommsPoll,
  currentUserId: string | null,
): PollTotals {
  const voterSet = new Set<string>();
  let totalVotes = 0;
  for (const option of poll.options) {
    totalVotes += option.voterIds.length;
    for (const uid of option.voterIds) {
      voterSet.add(uid);
    }
  }
  const uniqueVoters = voterSet.size;
  const optionStats: PollOptionStat[] = poll.options.map((option) => {
    const votes = option.voterIds.length;
    const pct = totalVotes > 0 ? Math.round((votes / totalVotes) * 100) : 0;
    const votedByUser = currentUserId !== null && option.voterIds.includes(currentUserId);
    return {
      id: option.id,
      label: option.label,
      votes,
      pct,
      votedByUser,
    };
  });
  return { totalVotes, uniqueVoters, optionStats };
}

export function computeNextPollVoteOptionIds(
  poll: ProjectCommsPoll,
  currentUserId: string | null,
  clickedOptionId: string,
): string[] {
  const validOption = poll.options.some((opt) => opt.id === clickedOptionId);
  if (!validOption) return [];

  const currentSelected = new Set<string>();
  if (currentUserId !== null) {
    for (const opt of poll.options) {
      if (opt.voterIds.includes(currentUserId)) {
        currentSelected.add(opt.id);
      }
    }
  }

  if (!poll.allowMultiple) {
    return currentSelected.has(clickedOptionId) ? [] : [clickedOptionId];
  }

  if (currentSelected.has(clickedOptionId)) {
    currentSelected.delete(clickedOptionId);
  } else {
    currentSelected.add(clickedOptionId);
  }
  return poll.options.filter((opt) => currentSelected.has(opt.id)).map((opt) => opt.id);
}

export function canTogglePollClosed(
  authorUserId: string | null,
  currentUserId: string | null,
  canManageProject: boolean,
): boolean {
  return Boolean(canManageProject || (currentUserId !== null && authorUserId === currentUserId));
}

function invalidateCommsQueries(): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: orpc.projects.comms.key() });
}

export function ProjectCommsPollCard({
  projectId,
  threadId,
  messageId,
  authorUserId,
  poll,
  currentUserId,
  canWrite,
  canManageProject,
}: {
  projectId: string;
  threadId: string;
  messageId: string;
  authorUserId: string | null;
  poll: ProjectCommsPoll;
  currentUserId: string | null;
  canWrite: boolean;
  canManageProject: boolean;
}) {
  const t = useTranslations('projects');
  const isClosed = poll.closedAt !== null;
  const canClose = canWrite && canTogglePollClosed(authorUserId, currentUserId, canManageProject);
  const { uniqueVoters, optionStats } = computePollTotals(poll, currentUserId);

  const voteMutation = useMutation(
    orpc.projects.comms.polls.vote.mutationOptions({
      onSuccess: async () => {
        await invalidateCommsQueries();
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const closeMutation = useMutation(
    orpc.projects.comms.polls.close.mutationOptions({
      onSuccess: async (res) => {
        await invalidateCommsQueries();
        toast(res.poll.closedAt ? t('comms.pollClosedToast') : t('comms.pollReopenedToast'), 'success');
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const handleVote = (optionId: string) => {
    if (!canWrite || isClosed || voteMutation.isPending) return;
    const optionIds = computeNextPollVoteOptionIds(poll, currentUserId, optionId);
    voteMutation.mutate({
      projectId,
      threadId,
      messageId,
      optionIds,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleToggleClose = () => {
    if (!canClose || closeMutation.isPending) return;
    closeMutation.mutate({
      projectId,
      threadId,
      messageId,
      closed: !isClosed,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const mutationError = voteMutation.error ?? closeMutation.error;

  return (
    <div
      data-testid={`comms-poll-card-${messageId}`}
      className="space-y-2.5 rounded-lg bg-muted/25 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <ProjectIcon name="list" className="size-3.5 text-primary" />
          <span className="font-medium text-foreground">{t('comms.pollBadge')}</span>
          <span aria-hidden="true">·</span>
          <span>
            {poll.allowMultiple ? t('comms.pollMultiChoiceBadge') : t('comms.pollSingleChoiceBadge')}
          </span>
          {isClosed && (
            <Badge variant="secondary" data-testid={`comms-poll-closed-badge-${messageId}`}>
              {t('comms.pollClosedBadge')}
            </Badge>
          )}
        </div>
        {canClose && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={closeMutation.isPending}
            onClick={handleToggleClose}
            data-testid={`comms-poll-close-toggle-${messageId}`}
            className="min-h-11 px-2.5 text-xs md:min-h-7"
          >
            {isClosed ? t('comms.pollReopenButton') : t('comms.pollCloseButton')}
          </Button>
        )}
      </div>

      <p
        className="break-words text-sm font-semibold text-foreground"
        data-testid={`comms-poll-question-${messageId}`}
      >
        {poll.question}
      </p>

      <div
        role="group"
        aria-label={poll.question}
        className="space-y-1.5"
        data-testid={`comms-poll-options-${messageId}`}
      >
        {optionStats.map((stat) => (
          <button
            key={stat.id}
            type="button"
            aria-pressed={stat.votedByUser}
            disabled={!canWrite || isClosed || voteMutation.isPending}
            onClick={() => handleVote(stat.id)}
            data-testid={`comms-poll-option-${messageId}-${stat.id}`}
            className={cn(
              'relative flex min-h-11 w-full items-center justify-between gap-2 overflow-hidden rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-75',
              stat.votedByUser
                ? 'border-primary/50 bg-primary/10 font-medium text-foreground'
                : 'border-border bg-background text-foreground hover:bg-muted/40',
            )}
          >
            <span
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute inset-y-0 left-0 transition-all motion-reduce:transition-none',
                stat.votedByUser ? 'bg-primary/15' : 'bg-muted/60',
              )}
              style={{ width: `${stat.pct}%` }}
            />
            <span className="relative z-10 flex min-w-0 flex-1 items-center gap-2">
              <span
                aria-hidden="true"
                className={cn(
                  'inline-flex size-4 shrink-0 items-center justify-center border',
                  poll.allowMultiple ? 'rounded-[4px]' : 'rounded-full',
                  stat.votedByUser
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-muted-foreground/50 bg-background',
                )}
              >
                {stat.votedByUser && <ProjectIcon name="check" className="size-3" />}
              </span>
              <span className="min-w-0 break-words">{stat.label}</span>
            </span>
            <span
              className={cn(
                'relative z-10 shrink-0 text-xs tabular-nums',
                stat.votedByUser ? 'font-medium text-foreground' : 'text-muted-foreground',
              )}
              data-testid={`comms-poll-option-count-${messageId}-${stat.id}`}
            >
              {t('comms.pollOptionStats', { count: String(stat.votes), pct: String(stat.pct) })}
            </span>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="tabular-nums" data-testid={`comms-poll-total-${messageId}`}>
          {uniqueVoters === 0
            ? t('comms.pollZeroVoters')
            : t('comms.pollTotalVoters', { count: String(uniqueVoters) })}
        </span>
        {isClosed && <span>{t('comms.pollClosedNotice')}</span>}
      </div>

      {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}
    </div>
  );
}
