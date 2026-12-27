// SPDX-License-Identifier: AGPL-3.0-only
// Compact sticky 3-step progress stepper for external signing ceremonies (/-/sign#<token>, #12406).
// Mobile-first (>= 44px touch targets at 375px), keyboard accessible (aria-current="step"), 100% AI-off safe.
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import type {
  CeremonyStepId,
  CeremonyStepperState,
  CeremonyStepperStep,
} from '../../features/sign/ceremony-stepper.ts';

export interface SignCeremonyStepperProps {
  readonly state: CeremonyStepperState;
  readonly onSelectStep: (stepId: CeremonyStepId) => void;
  readonly onJumpToSharedSummary?: (() => void) | undefined;
}

function StepCheckIcon() {
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-3.5 shrink-0"
    >
      <path d="m4.5 10.5 3.5 3.5 7.5-7.5" />
    </svg>
  );
}

export function SignCeremonyStepper({
  state,
  onSelectStep,
  onJumpToSharedSummary,
}: SignCeremonyStepperProps) {
  const t = useTranslations('sign.ceremony.stepper');

  const getStepLabel = (step: CeremonyStepperStep): string => {
    if (step.id === 'consent') return t('step1Label');
    if (step.id === 'fill') {
      return state.isApproverCeremony ? t('step2ApproverLabel') : t('step2Label');
    }
    return t('step3Label');
  };

  const getStepBadge = (
    step: CeremonyStepperStep,
  ): { label: string; variant: 'success' | 'brand' | 'secondary' | 'warning' | 'outline' } => {
    switch (step.badgeKind) {
      case 'done':
        return {
          label:
            step.id === 'fill' && (step.totalCount ?? 0) > 0
              ? t('fieldProgress', {
                  completed: String(step.completedCount ?? 0),
                  total: String(step.totalCount ?? 0),
                })
              : t('statusCompleted'),
          variant: 'success',
        };
      case 'required':
        return { label: t('statusRequired'), variant: 'warning' };
      case 'needs_fix':
        return { label: t('statusNeedsFix'), variant: 'warning' };
      case 'field_progress':
        return {
          label: t('fieldProgress', {
            completed: String(step.completedCount ?? 0),
            total: String(step.totalCount ?? 0),
          }),
          variant: step.isCurrent ? 'brand' : 'secondary',
        };
      case 'no_fields':
        return { label: t('statusNoFields'), variant: 'success' };
      case 'ready':
        return { label: t('statusReady'), variant: 'brand' };
      case 'submitting':
        return { label: t('statusSubmitting'), variant: 'brand' };
      case 'waiting':
      default:
        return { label: t('statusWaiting'), variant: 'outline' };
    }
  };

  const showSummaryLink = Boolean(state.hasSharedSummary && onJumpToSharedSummary);

  return (
    <nav
      aria-label={t('navLabel')}
      className="sticky top-2 z-30 rounded-xl border border-border/80 bg-card/95 p-1.5 shadow-sm backdrop-blur sm:px-3 sm:py-2"
      data-testid="sign-ceremony-stepper"
      data-active-step={state.activeStepId}
    >
      <ol className="grid grid-cols-3 gap-1 sm:gap-2">
        {state.steps.map((step) => {
          const stepLabel = getStepLabel(step);
          const badge = getStepBadge(step);
          return (
            <li key={step.id} className="min-w-0">
              <Button
                type="button"
                variant="ghost"
                aria-current={step.isCurrent ? 'step' : undefined}
                onClick={() => onSelectStep(step.id)}
                data-testid={`ceremony-stepper-step-${step.id}`}
                data-step-status={step.status}
                className={cn(
                  'h-auto min-h-11 w-full min-w-0 flex-col items-start justify-center gap-1 rounded-lg border px-2 py-1.5 text-left whitespace-normal transition-colors sm:flex-row sm:items-center sm:justify-between sm:gap-2 sm:px-2.5 sm:py-2',
                  step.isCurrent
                    ? 'border-primary/50 bg-primary/10 text-foreground hover:bg-primary/15'
                    : step.isCompleted
                      ? 'border-success/30 bg-success/5 text-foreground hover:bg-success/10'
                      : 'border-border/70 bg-background/60 text-muted-foreground hover:bg-muted/70 hover:text-foreground',
                )}
              >
                <span className="flex w-full min-w-0 items-center gap-1.5 sm:w-auto sm:flex-1">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'inline-flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums',
                      step.isCompleted
                        ? 'bg-success/15 text-success'
                        : step.isCurrent
                          ? 'bg-primary text-primary-foreground'
                          : 'bg-muted text-muted-foreground',
                    )}
                  >
                    {step.isCompleted ? <StepCheckIcon /> : step.index}
                  </span>
                  <span className="min-w-0 flex-1 line-clamp-2 break-words text-xs font-semibold leading-tight sm:truncate">
                    <span className="sr-only">{`${step.index}. `}</span>
                    {stepLabel}
                  </span>
                </span>
                <span className="sr-only">{', '}</span>
                <Badge
                  variant={badge.variant}
                  className="min-w-0 max-w-full shrink-0 px-1.5 text-xs tabular-nums"
                  data-testid={`ceremony-stepper-badge-${step.id}`}
                >
                  <span className="truncate">{badge.label}</span>
                </Badge>
              </Button>
            </li>
          );
        })}
      </ol>

      {showSummaryLink ? (
        <div
          className="mt-1.5 flex items-center justify-between gap-2 border-t border-border/60 pt-1.5"
          data-testid="ceremony-stepper-summary-bar"
        >
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {t('summaryRowHint')}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 shrink-0 px-2.5 text-xs text-link sm:min-h-9"
            onClick={onJumpToSharedSummary}
            data-testid="ceremony-stepper-summary-link"
          >
            {t('summaryLinkButton')}
          </Button>
        </div>
      ) : null}
    </nav>
  );
}
