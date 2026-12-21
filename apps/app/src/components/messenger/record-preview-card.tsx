// SPDX-License-Identifier: AGPL-3.0-only
// Compact live Project/Task embed card for Ludy Messenger (Wave 33C Slice 2, #10427).
// Fail-closed: renders an identical neutral fallback link chip whenever card === null or loading,
// revealing zero information about whether a private record exists.
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type {
  ProjectHealthStatus,
  ProjectMessengerCardPreviewCard,
  ProjectMessengerCardPreviewKind,
  ProjectStatus,
  ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import type { TaskStatus } from '../../lib/agents.ts';

export interface MessengerRecordPreviewCardProps {
  slug: string;
  kind: ProjectMessengerCardPreviewKind;
  id: string;
  card: ProjectMessengerCardPreviewCard | null | undefined;
}

function projectStatusTone(status: ProjectStatus): string {
  switch (status) {
    case 'active':
      return 'border-primary/30 bg-primary/10 text-primary';
    case 'done':
      return 'border-success/30 bg-success/10 text-success';
    case 'on_hold':
      return 'border-warning/30 bg-warning/10 text-warning';
    case 'archived':
      return 'border-border bg-muted text-muted-foreground';
  }
}

function healthStatusTone(health: ProjectHealthStatus): string {
  switch (health) {
    case 'on_track':
      return 'border-success/30 bg-success/10 text-success';
    case 'at_risk':
      return 'border-warning/30 bg-warning/10 text-warning';
    case 'off_track':
      return 'border-destructive/30 bg-destructive/10 text-destructive';
  }
}

function taskStatusTone(status: TaskStatus): string {
  switch (status) {
    case 'done':
      return 'border-success/30 bg-success/10 text-success';
    case 'in_progress':
    case 'in_review':
      return 'border-primary/30 bg-primary/10 text-primary';
    case 'waiting':
      return 'border-warning/30 bg-warning/10 text-warning';
    case 'todo':
    case 'cancelled':
      return 'border-border bg-muted text-muted-foreground';
  }
}

function priorityTone(priority: ProjectTaskPriority): string {
  switch (priority) {
    case 'urgent':
      return 'border-destructive/30 bg-destructive/10 text-destructive';
    case 'high':
      return 'border-warning/30 bg-warning/10 text-warning';
    case 'medium':
      return 'border-primary/30 bg-primary/10 text-primary';
    case 'low':
    case 'none':
      return 'border-border bg-muted text-muted-foreground';
  }
}

export function MessengerRecordPreviewCard({
  slug,
  kind,
  id,
  card,
}: MessengerRecordPreviewCardProps) {
  const t = useTranslations('messenger.recordCard');
  const tObj = useTranslations('messenger.objectTypes');
  const f = useFormat();

  const linkTo = kind === 'project' ? '/$slug/projects/$id' : '/$slug/tasks/$id';

  if (card === null || card === undefined || card.kind !== kind) {
    return (
      <Link
        to={linkTo}
        params={{ slug, id }}
        className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md border border-border/70 bg-background px-2.5 py-1 text-xs font-medium text-link transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none md:min-h-8"
        data-testid={`messenger-record-card-fallback-${kind}-${id}`}
      >
        <NavIcon name={kind === 'project' ? 'projects' : 'tasks'} className="size-3.5 shrink-0 text-muted-foreground" />
        <Badge variant="outline" className="px-1.5 py-0 text-xs">
          {tObj(kind)}
        </Badge>
        <span className="truncate">{t('openRecord')}</span>
      </Link>
    );
  }

  if (card.kind === 'project') {
    return (
      <Link
        to="/$slug/projects/$id"
        params={{ slug, id: card.id }}
        className="flex min-h-11 w-full max-w-md flex-col gap-1.5 rounded-lg border border-border/80 bg-card px-3 py-2 text-left transition-colors hover:border-primary/40 hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
        data-testid={`messenger-record-card-project-${card.id}`}
      >
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <NavIcon name="projects" className="size-4 shrink-0 text-primary" />
            <span className="truncate text-sm font-medium text-foreground">{card.name}</span>
          </div>
          <Badge variant="outline" className={cn('shrink-0 px-1.5 py-0 text-xs', projectStatusTone(card.status))}>
            {t(`projectStatus.${card.status}`)}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span className="rounded bg-muted/70 px-1.5 py-0.5 tabular-nums text-foreground">
            {t('progressLabel', {
              done: String(card.doneTaskCount),
              total: String(card.totalTaskCount),
            })}
          </span>
          {card.healthStatus ? (
            <Badge
              variant="outline"
              className={cn('px-1.5 py-0 text-xs', healthStatusTone(card.healthStatus))}
            >
              {t(`healthStatus.${card.healthStatus}`)}
            </Badge>
          ) : null}
          {card.targetOn ? (
            <span className="tabular-nums">
              {t('targetLabel', { date: f.date(`${card.targetOn}T00:00:00`) })}
            </span>
          ) : null}
          {card.ownerDisplayName ? (
            <span className="truncate">{card.ownerDisplayName}</span>
          ) : null}
        </div>
      </Link>
    );
  }

  return (
    <Link
      to="/$slug/tasks/$id"
      params={{ slug, id: card.id }}
      className="flex min-h-11 w-full max-w-md flex-col gap-1.5 rounded-lg border border-border/80 bg-card px-3 py-2 text-left transition-colors hover:border-primary/40 hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
      data-testid={`messenger-record-card-task-${card.id}`}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <NavIcon name="tasks" className="size-4 shrink-0 text-primary" />
          {card.taskKey ? (
            <span className="shrink-0 rounded border border-border bg-muted/50 px-1.5 py-0 font-mono text-xs tabular-nums text-foreground">
              {card.taskKey}
            </span>
          ) : null}
          <span className="truncate text-sm font-medium text-foreground">{card.title}</span>
        </div>
        <Badge variant="outline" className={cn('shrink-0 px-1.5 py-0 text-xs', taskStatusTone(card.status))}>
          {t(`taskStatus.${card.status}`)}
        </Badge>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        <span className="truncate">{card.projectName}</span>
        {card.priority !== 'none' ? (
          <Badge variant="outline" className={cn('px-1.5 py-0 text-xs', priorityTone(card.priority))}>
            {t(`priority.${card.priority}`)}
          </Badge>
        ) : null}
        {card.due ? (
          <span className="tabular-nums">
            {t('dueLabel', { date: f.date(card.due) })}
          </span>
        ) : null}
        {card.assigneeDisplayName ? (
          <span className="truncate">{card.assigneeDisplayName}</span>
        ) : null}
      </div>
    </Link>
  );
}
