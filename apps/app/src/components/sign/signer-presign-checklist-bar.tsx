// SPDX-License-Identifier: AGPL-3.0-only
// Compact pre-sign checklist & mobile readability zoom accessibility bar for external signing ceremonies (#12782).
// 100% deterministic / AI-off, zero internal org PII leakage, >= 44px touch targets, 375px & 1440px responsive.
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import {
  SIGNER_READABILITY_SCALES,
  type SignerPreSignChecklistState,
  type SignerReadabilityScale,
} from '../../features/sign/signer-presign-checklist.ts';

export interface SignerPreSignChecklistBarProps {
  readonly state: SignerPreSignChecklistState;
  readonly onJumpNext: () => void;
  readonly onToggleReadabilityScale: (nextScale: SignerReadabilityScale) => void;
}

function ShieldCheckIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-4 shrink-0"
    >
      <path d="M12 3 5 6v6c0 5 3.5 7.5 7 9 3.5-1.5 7-4 7-9V6l-7-3z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

export function SignerPreSignChecklistBar({
  state,
  onJumpNext,
  onToggleReadabilityScale,
}: SignerPreSignChecklistBarProps) {
  const t = useTranslations('sign.ceremony.presignChecklist');
  const [sealOpen, setSealOpen] = useState(false);
  const sealToggleRef = useRef<HTMLButtonElement | null>(null);
  const sealPanelId = useId();

  const closeSealPanel = () => {
    setSealOpen(false);
    sealToggleRef.current?.focus();
  };

  useEffect(() => {
    if (!sealOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setSealOpen(false);
        sealToggleRef.current?.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [sealOpen]);

  const counterText =
    state.needsFixCount > 0
      ? t('needsFixCounter', { count: String(state.needsFixCount) })
      : state.hasRequiredFields
        ? state.allRequiredCompleted
          ? t('allDoneCounter', {
              completed: String(state.completedRequired),
              total: String(state.totalRequired),
            })
          : t('remainingCounter', {
              completed: String(state.completedRequired),
              total: String(state.totalRequired),
              remaining: String(state.remainingRequired),
            })
        : t('noRequiredFieldsCounter');

  return (
    <section
      aria-label={t('barAriaLabel')}
      className="min-w-0 rounded-xl border border-border/80 bg-card/95 px-3 py-2.5 shadow-sm sm:px-4"
      data-testid="signer-presign-checklist-bar"
      data-readability-scale={String(state.readabilityScale)}
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge
            variant={state.allRequiredCompleted ? 'success' : 'warning'}
            className="max-w-full whitespace-normal py-1 text-xs tabular-nums [overflow-wrap:anywhere]"
            data-testid="presign-checklist-counter"
          >
            {counterText}
          </Badge>
          {state.canJumpToNext ? (
            <Button
              type="button"
              size="sm"
              variant="default"
              className="min-h-11 rounded-full px-3.5 text-xs font-medium [overflow-wrap:anywhere]"
              onClick={onJumpNext}
              data-testid="presign-checklist-jump-btn"
            >
              {t('jumpNextButton')}
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t('zoomGroupAriaLabel')}
            className="inline-flex items-center rounded-lg border border-border bg-muted/40 p-0.5"
            data-testid="presign-checklist-zoom-group"
          >
            {SIGNER_READABILITY_SCALES.map((scale) => {
              const active = state.readabilityScale === scale;
              return (
                <Button
                  key={scale}
                  type="button"
                  size="sm"
                  variant={active ? 'secondary' : 'ghost'}
                  aria-pressed={active}
                  aria-label={scale === 125 ? t('zoom125Aria') : t('zoom100Aria')}
                  onClick={() => onToggleReadabilityScale(scale)}
                  data-testid={`presign-checklist-zoom-${scale}`}
                  className={cn(
                    'min-h-11 min-w-11 rounded-md px-2.5 text-xs font-medium tabular-nums',
                    active ? 'bg-background text-foreground shadow-xs' : 'text-muted-foreground',
                  )}
                >
                  {scale === 125 ? t('zoom125Label') : t('zoom100Label')}
                </Button>
              );
            })}
          </div>

          <Button
            ref={sealToggleRef}
            type="button"
            size="sm"
            variant="outline"
            aria-expanded={sealOpen}
            aria-controls={sealOpen ? sealPanelId : undefined}
            onClick={() => setSealOpen((prev) => !prev)}
            data-testid="presign-checklist-seal-toggle"
            className="min-h-11 gap-1.5 px-3 text-xs [overflow-wrap:anywhere]"
          >
            <ShieldCheckIcon />
            <span>{t('sealBadgeLabel')}</span>
          </Button>
        </div>
      </div>

      {sealOpen ? (
        <div
          id={sealPanelId}
          role="region"
          aria-label={t('sealPopoverTitle')}
          className="mt-2.5 flex flex-col gap-2 rounded-lg border border-border/80 bg-muted/40 p-3 text-xs text-foreground sm:flex-row sm:items-start sm:justify-between"
          data-testid="presign-checklist-seal-popover"
        >
          <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
            <p className="font-semibold text-foreground">{t('sealPopoverTitle')}</p>
            <p className="leading-relaxed text-muted-foreground">{t('sealPopoverBody')}</p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={closeSealPanel}
            data-testid="presign-checklist-seal-close"
            className="min-h-11 shrink-0 self-end px-3 text-xs sm:self-start"
          >
            {t('sealCloseButton')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
