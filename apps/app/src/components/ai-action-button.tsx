// SPDX-License-Identifier: AGPL-3.0-only
// The one on-demand AI trigger (issue #6146, DESIGN.md 5.6): a Button that says before the click that AI is off or the
// month's budget is spent. It stays focusable (`aria-disabled`, not the native `disabled`) so a keyboard user reaches it
// and hears the reason, and a press or tap shows the same reason as a toast, since a phone has no hover. It shows no
// amount of the budget, only the reset date. Ambient AI slots (Home brief, Finance sentence) do not use it: they omit
// themselves or show their deterministic text. The server still refuses a call made in the race before the meter
// refreshes, and the screen's own after-click notice for that stays.
import { useId, type ComponentProps, type MouseEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { toast } from '../lib/toast.ts';

export type AiActionButtonProps = ComponentProps<typeof Button> & {
  /** The module whose budget covers this trigger ('hr', 'projects', 'conversation'). */
  aiModule?: string;
};

export function AiActionButton({ aiModule, className, onClick, children, title, 'aria-describedby': describedBy, ...props }: AiActionButtonProps) {
  const availability = useAiAvailability(aiModule);
  const t = useTranslations('aiAction');
  const f = useFormat();
  const reasonId = useId();

  if (availability.status !== 'off' && availability.status !== 'budgetStop') {
    return (
      <Button className={className} onClick={onClick} title={title} aria-describedby={describedBy} {...props}>
        {children}
      </Button>
    );
  }

  const reason =
    availability.status === 'off' || availability.resetAt === null ? t('off') : t('budgetStop', { date: f.date(availability.resetAt) });
  const refuse = (event: MouseEvent) => {
    event.preventDefault();
    toast(reason, 'error');
  };
  return (
    <>
      <Button
        {...props}
        aria-disabled="true"
        aria-describedby={describedBy ? `${describedBy} ${reasonId}` : reasonId}
        title={title ? `${title}. ${reason}` : reason}
        data-ai-blocked={availability.status}
        className={cn('cursor-not-allowed opacity-60', className)}
        onClick={refuse}
      >
        {children}
      </Button>
      <span id={reasonId} className="sr-only">
        {reason}
      </span>
    </>
  );
}
