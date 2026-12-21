// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33A Slice 2 (#10441): Read-only Customer 360 Projects Strip for CS Inbox and CRM Contact/Company sheets.
// Gated behind useProjectsAppEnabled so zero projects.* RPC calls fire when Projects is disabled.
// Displays strictly client-safe delivery data (no budget, rates, margin, notes, or contact PII),
// fences stale cross-org responses via slug + cache epoch + captureCurrentOrg, hides silently on
// MODULE_OFF / FORBIDDEN, and exposes an optional vySlot for Wave 33A Slice 3.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import type {
  ProjectByPartyItem,
  ProjectByPartyResult,
  ProjectPartyHandoverStatus,
  ProjectStatus,
} from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { useProjectsAppEnabled } from '../../lib/cross-app-modules.ts';
import { isModuleOff } from '../../lib/errors.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { ErrorText } from '../ui.tsx';
import { ContactProjectsVyBriefCard } from './contact-projects-vy-brief-card.tsx';

export interface ContactProjectsStripVySlotContext {
  partyId: string;
  slug: string;
  summary: ProjectByPartyResult | null;
  compact: boolean;
}

export type ContactProjectsStripVySlot =
  | ReactNode
  | ((ctx: ContactProjectsStripVySlotContext) => ReactNode);

export interface ContactProjectsStripProps {
  partyId: string;
  slug?: string | undefined;
  compact?: boolean | undefined;
  paused?: boolean | undefined;
  /** Caller write permission; gates mounting the default @Vy Client Delivery Brief surface (fail-closed for viewers). */
  canWrite?: boolean | undefined;
  /** Optional extension slot override for Wave 33A Slice 3 (@Vy Client Delivery & Renewal Brief). */
  vySlot?: ContactProjectsStripVySlot | undefined;
  /** Optional wrapper classes applied only when the strip renders visible content. */
  className?: string | undefined;
}

class StaleProjectsOrgContextError extends Error {
  constructor() {
    super('STALE_PROJECTS_ORG_CONTEXT');
    this.name = 'StaleProjectsOrgContextError';
  }
}

const PROJECT_STATUS_BADGE_VARIANT: Record<ProjectStatus, 'default' | 'secondary' | 'warning' | 'success'> = {
  active: 'default',
  on_hold: 'warning',
  done: 'success',
  archived: 'secondary',
};

const HANDOVER_STATUS_BADGE_VARIANT: Record<
  Exclude<ProjectPartyHandoverStatus, 'none'>,
  'secondary' | 'warning' | 'success'
> = {
  draft: 'secondary',
  approved: 'warning',
  published_to_portal: 'success',
};

export function isSilentProjectsStripError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof StaleProjectsOrgContextError) return true;
  if (isModuleOff(error)) return true;
  if (typeof error !== 'object') return false;
  const rec = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return (
    rec.status === 403 ||
    rec.code === 'FORBIDDEN' ||
    rec.data?.code === 'FORBIDDEN' ||
    rec.data?.code === 'MODULE_OFF'
  );
}

function renderVySlot(
  slot: ContactProjectsStripVySlot | undefined,
  ctx: ContactProjectsStripVySlotContext,
): ReactNode {
  if (!slot) return null;
  return typeof slot === 'function' ? slot(ctx) : slot;
}

function ProjectStripItemRow({
  project,
  slug,
  compact,
}: {
  project: ProjectByPartyItem;
  slug: string;
  compact: boolean;
}) {
  const t = useTranslations('projects.partyStrip');
  const f = useFormat();

  const dueDate = project.nextDueOn ?? project.targetOn;
  const portalDocsBadge =
    project.overduePortalDocCount > 0
      ? {
          variant: 'destructive' as const,
          label: t('portalDocsOverdue', { count: project.overduePortalDocCount }),
        }
      : project.pendingPortalDocCount > 0
        ? {
            variant: 'warning' as const,
            label: t('portalDocsPending', { count: project.pendingPortalDocCount }),
          }
        : project.awaitingReviewPortalDocCount > 0
          ? {
              variant: 'outline' as const,
              label: t('portalDocsReview', { count: project.awaitingReviewPortalDocCount }),
            }
          : null;

  const deliverablesBadge =
    project.changesRequestedDeliverableCount > 0
      ? {
          variant: 'destructive' as const,
          label: t('deliverablesChanges', { count: project.changesRequestedDeliverableCount }),
        }
      : project.pendingDeliverableApprovalCount > 0
        ? {
            variant: 'warning' as const,
            label: t('deliverablesPending', { count: project.pendingDeliverableApprovalCount }),
          }
        : null;

  return (
    <li
      className={cn(
        'rounded-md border border-border/70 bg-card/60',
        compact ? 'space-y-1.5 p-2' : 'space-y-2 p-2.5',
      )}
      data-testid="contact-project-item"
      data-project-id={project.id}
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        {slug ? (
          <Link
            to="/$slug/projects/$id"
            params={{ slug, id: project.id }}
            data-testid="contact-project-link"
            className={cn(
              'min-w-0 max-w-full rounded-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring',
              compact ? 'text-xs' : 'text-sm',
              PHONE_TARGET,
            )}
          >
            <span className="truncate">{project.name}</span>
          </Link>
        ) : (
          <span
            data-testid="contact-project-link"
            className={cn(
              'min-w-0 max-w-full truncate font-medium text-foreground',
              compact ? 'text-xs' : 'text-sm',
            )}
          >
            {project.name}
          </span>
        )}
        <Badge
          variant={PROJECT_STATUS_BADGE_VARIANT[project.status]}
          data-testid="contact-project-status-badge"
        >
          {t(`status.${project.status}`)}
        </Badge>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2">
          <div
            className="h-1.5 w-16 overflow-hidden rounded-full bg-muted"
            aria-hidden="true"
          >
            <div
              className="h-full rounded-full bg-primary"
              style={{ width: `${Math.min(100, Math.max(0, project.progressPct))}%` }}
            />
          </div>
          <span
            className="font-medium text-foreground tabular-nums"
            data-testid="contact-project-progress"
          >
            {t('progressLabel', { pct: project.progressPct })}
          </span>
        </div>

        {dueDate && (
          <span
            className={cn(
              'tabular-nums',
              project.isOverdue ? 'font-medium text-destructive' : 'text-muted-foreground',
            )}
            data-testid="contact-project-due"
          >
            {project.isOverdue
              ? t('overdueOn', { date: f.date(dueDate) })
              : t('dueOn', { date: f.date(dueDate) })}
          </span>
        )}
      </div>

      {(portalDocsBadge !== null ||
        deliverablesBadge !== null ||
        project.handoverStatus !== 'none' ||
        project.overdueTaskCount > 0) && (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="contact-project-badges">
          {project.overdueTaskCount > 0 && (
            <Badge
              variant="destructive"
              className="tabular-nums"
              data-testid="contact-project-overdue-tasks-badge"
            >
              {t('overdueTasks', { count: project.overdueTaskCount })}
            </Badge>
          )}
          {portalDocsBadge && (
            <Badge
              variant={portalDocsBadge.variant}
              className="tabular-nums"
              data-testid="contact-project-portal-docs-badge"
            >
              {portalDocsBadge.label}
            </Badge>
          )}
          {deliverablesBadge && (
            <Badge
              variant={deliverablesBadge.variant}
              className="tabular-nums"
              data-testid="contact-project-deliverables-badge"
            >
              {deliverablesBadge.label}
            </Badge>
          )}
          {project.handoverStatus !== 'none' && (
            <Badge
              variant={HANDOVER_STATUS_BADGE_VARIANT[project.handoverStatus]}
              data-testid="contact-project-handover-badge"
            >
              {t(`handover.${project.handoverStatus}`)}
            </Badge>
          )}
        </div>
      )}
    </li>
  );
}

export function ContactProjectsStrip({
  partyId,
  slug,
  compact = false,
  paused = false,
  canWrite = false,
  vySlot,
  className,
}: ContactProjectsStripProps) {
  const t = useTranslations('projects.partyStrip');
  const qc = useQueryClient();
  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const liveOrg = captureCurrentOrg();
  const resolvedSlug = slug ?? params?.slug ?? liveOrg ?? '';
  const orgMatches = !resolvedSlug || liveOrg === null || liveOrg === resolvedSlug;
  const projectsEnabled = useProjectsAppEnabled(!paused && partyId.length > 0 && orgMatches);
  const limit = compact ? 5 : 10;

  const baseQuery = orpc.projects.byParty.queryOptions({
    input: { partyId, limit, includeArchived: false },
  });

  const queryActive = projectsEnabled && !paused && partyId.length > 0 && orgMatches;
  const projectsQuery = useQuery({
    ...baseQuery,
    queryKey: [...baseQuery.queryKey, resolvedSlug],
    enabled: queryActive,
    retry: false,
    queryFn: async (ctx) => {
      const originOrg = captureCurrentOrg();
      if (resolvedSlug && originOrg !== null && originOrg !== resolvedSlug) {
        throw new StaleProjectsOrgContextError();
      }
      const originEpoch = getCacheEpoch(qc);
      const runBase = baseQuery.queryFn as (c: typeof ctx) => Promise<ProjectByPartyResult>;
      const result = await runBase(ctx);
      if (!isSameOrgContext(originOrg) || getCacheEpoch(qc) !== originEpoch) {
        throw new StaleProjectsOrgContextError();
      }
      return result;
    },
  });

  if (!projectsEnabled || paused || partyId.length === 0 || !orgMatches) return null;

  if (projectsQuery.isError && isSilentProjectsStripError(projectsQuery.error)) {
    return null;
  }

  const summary =
    projectsQuery.data && projectsQuery.data.partyId === partyId ? projectsQuery.data : null;
  const projects = summary?.projects ?? [];

  return (
    <section
      className={cn('space-y-2', className)}
      aria-label={t('title')}
      data-testid="contact-projects-strip"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h3 className={cn('font-medium text-muted-foreground', compact ? 'text-xs' : 'text-sm')}>
            {t('title')}
          </h3>
          {summary && summary.totalVisible > 0 && (
            <Badge variant="secondary" className="tabular-nums" data-testid="contact-projects-count">
              {summary.totalVisible}
            </Badge>
          )}
        </div>
        {resolvedSlug && (
          <Link
            to="/$slug/projects"
            params={{ slug: resolvedSlug }}
            className={cn(
              'text-link underline outline-none focus-visible:ring-2 focus-visible:ring-ring',
              compact ? 'text-xs' : 'text-sm',
              PHONE_TARGET,
            )}
            data-testid="contact-projects-open-all"
          >
            {t('openAll')}
          </Link>
        )}
      </div>

      {projectsQuery.isPending ? (
        <p className="text-xs text-subtle-foreground" data-testid="contact-projects-loading">
          {t('loading')}
        </p>
      ) : projectsQuery.isError ? (
        <ErrorText>{errorMessage(projectsQuery.error)}</ErrorText>
      ) : projects.length === 0 ? (
        <p className="text-xs text-subtle-foreground" data-testid="contact-projects-empty">
          {t('empty')}
        </p>
      ) : (
        <>
          <ul className="space-y-1.5" data-testid="contact-projects-list">
            {projects.map((project) => (
              <ProjectStripItemRow
                key={project.id}
                project={project}
                slug={resolvedSlug}
                compact={compact}
              />
            ))}
          </ul>
          {summary?.truncated && (
            <p className="text-xs text-muted-foreground tabular-nums" data-testid="contact-projects-truncated">
              {t('moreProjects', { shown: projects.length, total: summary.totalVisible })}
            </p>
          )}
        </>
      )}

      {vySlot !== undefined
        ? renderVySlot(vySlot, { partyId, slug: resolvedSlug, summary, compact })
        : projects.length > 0 && canWrite && !paused && (
            <ContactProjectsVyBriefCard
              partyId={partyId}
              slug={resolvedSlug}
              compact={compact}
              canWrite={canWrite}
            />
          )}
    </section>
  );
}
