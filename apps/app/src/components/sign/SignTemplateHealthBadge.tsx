// SPDX-License-Identifier: AGPL-3.0-only
// Accessible template health badge, "Needs review" ("Can ra soat") filter chip, and
// detail health callout with 1-click Prepare Studio jump for /sign/templates (Wave 42C, Slice 129).
// Uses existing @ludy/ui primitives, semantic color tokens, >= 44px mobile touch targets, and 100% AI-off checks.
import { COWORKER_ROSTER } from '@ludy/kernel-contract';
import { useEffect, useRef, useState, type Ref } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import type {
  TemplateHealthIssue,
  TemplateHealthIssueCode,
  TemplateHealthResult,
} from '../../features/sign/template-health.ts';

type HealthTranslator = ReturnType<typeof useTranslations<'sign.templates.health'>>;

function badgeLabelForIssue(code: TemplateHealthIssueCode, t: HealthTranslator): string {
  switch (code) {
    case 'inspection_failed':
      return t('badgeInspectionFailed');
    case 'missing_signature_field':
      return t('badgeMissingSignature');
    case 'unassigned_role':
      return t('badgeUnassignedRole');
    case 'direct_link_unready':
      return t('badgeDirectLinkUnready');
    case 'stale_template':
      return t('badgeStale');
  }
}

function detailTextForIssue(issue: TemplateHealthIssue, t: HealthTranslator): string {
  switch (issue.code) {
    case 'inspection_failed':
      return t('issueInspectionFailed');
    case 'missing_signature_field':
      return t('issueMissingSignature');
    case 'unassigned_role':
      if (issue.roleLabels && issue.roleLabels.length > 0) {
        return t('issueUnassignedRoleNamed', { roles: issue.roleLabels.join(', ') });
      }
      if ((issue.count ?? 0) === 0) {
        return t('issueUnassignedRoleZero');
      }
      return t('issueUnassignedRoleCount', { count: String(issue.count) });
    case 'direct_link_unready':
      return t('issueDirectLinkUnready');
    case 'stale_template':
      return t('issueStaleDays', { days: String(issue.count ?? 90) });
  }
}

function HealthStatusIcon({ kind }: { readonly kind: 'ready' | 'error' | 'warning' }) {
  if (kind === 'ready') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="size-3 shrink-0"
        aria-hidden="true"
      >
        <path d="M20 6 9 17l-5-5" />
      </svg>
    );
  }
  if (kind === 'warning') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="size-3 shrink-0"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-3 shrink-0"
      aria-hidden="true"
    >
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </svg>
  );
}

export interface SignTemplateHealthBadgeProps {
  readonly health: TemplateHealthResult;
  readonly testId?: string | undefined;
  readonly className?: string | undefined;
}

/**
 * Compact accessible health pill displayed on each non-archived template card or detail header.
 * Archived templates return null so cards stay uncluttered.
 */
export function SignTemplateHealthBadge({ health, testId, className }: SignTemplateHealthBadgeProps) {
  const t = useTranslations('sign.templates.health');
  const resolvedTestId = testId ?? `sign-tpl-health-badge-${health.templateId}`;

  if (health.status === 'archived') {
    return null;
  }

  if (!health.needsReview || !health.primaryIssue) {
    if (health.status === 'ready') {
      return (
        <Badge
          variant="success"
          className={cn('gap-1', className)}
          data-testid={resolvedTestId}
          data-health-status="ready"
        >
          <HealthStatusIcon kind="ready" />
          <span>{t('badgeReady')}</span>
        </Badge>
      );
    }
    return (
      <Badge
        variant="secondary"
        className={cn('gap-1', className)}
        data-testid={resolvedTestId}
        data-health-status="ok"
      >
        <HealthStatusIcon kind="ready" />
        <span>{t('badgeSummaryOk')}</span>
      </Badge>
    );
  }

  const primary = health.primaryIssue;
  const extraCount = health.issues.length - 1;
  const variant = primary.severity === 'error' ? 'destructive' : 'warning';
  const primaryLabel = badgeLabelForIssue(primary.code, t);
  const extraSummary =
    extraCount > 0
      ? health.issues
          .slice(1)
          .map((issue) => badgeLabelForIssue(issue.code, t))
          .join(', ')
      : '';

  return (
    <Badge
      variant={variant}
      className={cn('gap-1', className)}
      data-testid={resolvedTestId}
      data-health-status="needs_review"
      data-health-issue={primary.code}
    >
      <HealthStatusIcon kind={primary.severity} />
      <span>{primaryLabel}</span>
      {extraCount > 0 ? (
        <span className="tabular-nums">{t('badgeMoreIssues', { count: String(extraCount) })}</span>
      ) : null}
      {extraSummary ? <span className="sr-only">{`, ${extraSummary}`}</span> : null}
    </Badge>
  );
}

export interface SignTemplateNeedsReviewFilterChipProps {
  readonly active: boolean;
  readonly onToggle: (next: boolean) => void;
  readonly needsReviewCount: number;
  readonly okCount: number;
  readonly visibleCount: number;
  readonly totalCount: number;
  readonly chipRef?: Ref<HTMLButtonElement> | undefined;
  readonly resetKey?: string | undefined;
  readonly className?: string | undefined;
}

/**
 * Compact "Needs review" ("Can ra soat") filter toggle chip paired with a clean-template count.
 * Designed to complement SignTemplateFilterBar without duplicating search, sort, or status tabs.
 */
export function SignTemplateNeedsReviewFilterChip({
  active,
  onToggle,
  needsReviewCount,
  okCount,
  visibleCount,
  totalCount,
  chipRef,
  resetKey,
  className,
}: SignTemplateNeedsReviewFilterChipProps) {
  const t = useTranslations('sign.templates.health');
  const prevActiveRef = useRef(active);
  const prevResetKeyRef = useRef(resetKey);
  const [announcement, setAnnouncement] = useState('');

  useEffect(() => {
    if (prevResetKeyRef.current !== resetKey) {
      prevResetKeyRef.current = resetKey;
      prevActiveRef.current = active;
      setAnnouncement('');
      return;
    }
    if (prevActiveRef.current === active) return;
    prevActiveRef.current = active;
    setAnnouncement(
      active
        ? t('announceNeedsReviewOn', { visible: String(visibleCount), total: String(totalCount) })
        : t('announceNeedsReviewOff', { visible: String(visibleCount), total: String(totalCount) }),
    );
  }, [active, visibleCount, totalCount, resetKey, t]);

  const handleToggle = () => {
    onToggle(!active);
  };

  return (
    <div
      className={cn('flex flex-wrap items-center justify-between gap-2', className)}
      role="group"
      aria-label={t('filterBarLabel')}
      data-testid="sign-tpl-health-filter-bar"
    >
      <button
        ref={chipRef}
        type="button"
        aria-pressed={active}
        onClick={handleToggle}
        className={cn(
          'inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 sm:min-h-8',
          active
            ? 'border-warning bg-warning/15 text-foreground ring-1 ring-warning/40'
            : needsReviewCount > 0
              ? 'border-warning/40 bg-card text-foreground hover:bg-warning/10'
              : 'border-border bg-card text-muted-foreground hover:bg-muted/60 hover:text-foreground',
        )}
        data-testid="sign-tpl-filter-chip-needs_review"
      >
        <HealthStatusIcon kind={needsReviewCount > 0 ? 'error' : 'ready'} />
        <span>{t('filterChipLabel')}</span>
        <span
          className={cn(
            'rounded-full px-1.5 py-0.5 text-xs font-semibold tabular-nums',
            active
              ? 'bg-warning/25 text-foreground'
              : needsReviewCount > 0
                ? 'bg-warning/15 text-foreground'
                : 'bg-muted text-muted-foreground',
          )}
          data-testid="sign-tpl-needs-review-count"
        >
          {needsReviewCount}
        </span>
      </button>

      <span className="text-xs text-muted-foreground tabular-nums" data-testid="sign-tpl-ok-count">
        {t('filterOkSummary', { count: String(okCount) })}
      </span>

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="sign-tpl-health-live-region"
      >
        {announcement}
      </div>
    </div>
  );
}

export interface SignTemplateHealthEmptyStateProps {
  readonly onClearFilter: () => void;
}

/**
 * Shown when "Needs review" is active alone and every template in the library is already healthy.
 */
export function SignTemplateHealthEmptyState({ onClearFilter }: SignTemplateHealthEmptyStateProps) {
  const t = useTranslations('sign.templates.health');
  return (
    <div
      className="rounded-lg border border-dashed border-border bg-muted/20 px-3 py-4 text-center"
      data-testid="sign-tpl-health-empty"
    >
      <p className="text-xs font-medium text-foreground">{t('filterEmptyTitle')}</p>
      <p className="mt-1 text-xs text-muted-foreground">{t('filterEmptyHint')}</p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onClearFilter}
        className="mt-2.5 min-h-11 sm:min-h-8"
        data-testid="sign-tpl-health-clear-btn"
      >
        {t('filterClearButton')}
      </Button>
    </div>
  );
}

export interface SignTemplateHealthCalloutProps {
  readonly health: TemplateHealthResult;
  readonly templateTitle: string;
  readonly canOpenStudio: boolean;
  readonly onFixInStudio: (triggerEl: HTMLButtonElement) => void;
  readonly coworkerName?: string | undefined;
  readonly className?: string | undefined;
}

/**
 * Detail-pane health callout listing every deterministic issue on the selected template,
 * with a 1-click button to jump into Prepare Studio (where Vy can optionally propose missing fields).
 */
export function SignTemplateHealthCallout({
  health,
  templateTitle,
  canOpenStudio,
  onFixInStudio,
  coworkerName,
  className,
}: SignTemplateHealthCalloutProps) {
  const t = useTranslations('sign.templates.health');

  if (!health.needsReview || health.issues.length === 0) {
    return null;
  }

  const resolvedCoworkerName = coworkerName?.trim() || COWORKER_ROSTER.gm;
  const hasError = health.issues.some((issue) => issue.severity === 'error');

  return (
    <Alert
      variant={hasError ? 'destructive' : 'default'}
      className={cn(
        !hasError ? 'border-warning/40 bg-warning/5 text-foreground' : undefined,
        className,
      )}
      data-testid="sign-tpl-health-callout"
    >
      <AlertDescription className="space-y-2">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-xs font-semibold text-foreground">
            {t('calloutTitle', { count: String(health.issues.length) })}
          </span>
          {canOpenStudio ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0 text-xs sm:min-h-9"
              aria-label={t('fixInStudioAria', { title: templateTitle })}
              onClick={(e) => onFixInStudio(e.currentTarget)}
              data-testid="sign-tpl-health-callout-fix-btn"
            >
              {t('fixInStudioButton')}
            </Button>
          ) : null}
        </div>
        <ul className="list-disc space-y-1 pl-4 text-xs text-foreground">
          {health.issues.map((issue) => (
            <li
              key={issue.code}
              className="[overflow-wrap:anywhere]"
              data-testid={`sign-tpl-health-issue-${issue.code}`}
            >
              {detailTextForIssue(issue, t)}
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground" data-testid="sign-tpl-health-ai-hint">
          {t('calloutAiHint', { name: resolvedCoworkerName })}
        </p>
      </AlertDescription>
    </Alert>
  );
}
