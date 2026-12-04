// SPDX-License-Identifier: AGPL-3.0-only
// The one on-demand AI trigger (issues #6146 and #6170, DESIGN.md 5.6): a Button that says before the click that AI is off
// or the month's budget is spent. It stays focusable (`aria-disabled`, not the native `disabled`) so a keyboard user reaches
// it and hears the reason, and a press or tap shows the same reason as a toast, since a phone has no hover. It shows no
// amount of the budget, only the reset date. Ambient AI slots (Home brief, Finance sentence) do not use it: they omit
// themselves or show their deterministic text. The server still refuses a call made in the race before the meter
// refreshes, and the screen's own after-click notice for that stays.
import { useId, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { toast } from '../lib/toast.ts';

type PressEvent = { preventDefault: () => void; key?: string; repeat?: boolean };

// A click this soon after a key press that already said the reason is that same press, not a second one.
const SAME_PRESS_MS = 400;

/**
 * What a press does on a blocked trigger: nothing but say why. The caller's onClick never runs, so no request goes out and
 * no state changes; a `type="submit"` cannot submit. Every click toasts (a pointer, a touch, and the clicks a screen reader
 * or voice control sends); Enter and Space toast on keydown and cancel the click the browser would then make and the Space
 * keyup, and a click right after such a key press is not said twice. A held key says it once.
 */
export function blockedPress(reason: string) {
  let keyedAt = Number.NEGATIVE_INFINITY;
  const say = () => toast(reason, 'error');
  return {
    onClick: (event: PressEvent) => {
      event.preventDefault();
      if (Date.now() - keyedAt > SAME_PRESS_MS) say();
    },
    onKeyDown: (event: PressEvent) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      if (event.repeat) return;
      keyedAt = Date.now();
      say();
    },
    onKeyUp: (event: PressEvent) => {
      if (event.key === ' ') event.preventDefault();
    },
  };
}

/**
 * Why an AI trigger of `aiModule` cannot run now, in the active language: AI is off, or the budget is spent (with the day it
 * reopens). `reason` is null when it can run or the meter is not known. For a control that is not a button (a checkbox that
 * asks for the AI part of a screen) and for the button below.
 */
export function useAiBlock(aiModule?: string, options: { enabled?: boolean } = {}): { kind: 'off' | 'budgetStop' | null; reason: string | null } {
  const availability = useAiAvailability(aiModule, options);
  const t = useTranslations('aiAction');
  const f = useFormat();
  // Short-circuit after hooks so disabled callers (like screenDecides) do not evaluate stale cached meter data.
  if (options.enabled === false) return { kind: null, reason: null };
  if (availability.status === 'off') return { kind: 'off', reason: t('off') };
  if (availability.status === 'budgetStop') {
    return { kind: 'budgetStop', reason: availability.resetAt == null ? t('off') : t('budgetStop', { date: f.date(availability.resetAt) }) };
  }
  return { kind: null, reason: null };
}

export type AiActionButtonProps = ComponentProps<typeof Button> & {
  /** The module whose budget covers this trigger ('hr', 'projects', 'conversation'). */
  aiModule?: string;
  /**
   * The screen's own reason, when it already works out why the trigger cannot run (a status it read, a forbidden role, a
   * paused agent, and the meter through `useAiAvailability`): a string blocks the button with it, null leaves it live, and
   * the button reads no meter of its own. Leave it out and the button reads the meter for `aiModule`.
   */
  blockedReason?: string | null;
  /** The id of the visible text that already says `blockedReason`, so the button points at it and adds no second copy. */
  blockedReasonId?: string;
};

export function AiActionButton({
  aiModule,
  blockedReason,
  blockedReasonId,
  className,
  onClick,
  children,
  title,
  'aria-describedby': describedBy,
  ...props
}: AiActionButtonProps) {
  const screenDecides = blockedReason !== undefined;
  const block = useAiBlock(aiModule, { enabled: !screenDecides });
  const ownReasonId = useId();

  const reason = screenDecides ? (blockedReason ?? null) : block.reason;
  const kind = screenDecides ? 'screen' : (block.kind ?? 'screen');

  if (reason === null || reason === '') {
    return (
      <Button className={className} onClick={onClick} title={title} aria-describedby={describedBy} {...props}>
        {children}
      </Button>
    );
  }

  const reasonId = blockedReasonId ?? ownReasonId;
  return (
    <>
      <Button
        {...props}
        {...blockedPress(reason)}
        aria-disabled="true"
        aria-describedby={describedBy ? `${describedBy} ${reasonId}` : reasonId}
        title={title ? `${title}. ${reason}` : reason}
        data-ai-blocked={kind}
        className={cn('cursor-not-allowed opacity-60', className)}
      >
        {children}
      </Button>
      {blockedReasonId === undefined && (
        <span id={ownReasonId} className="sr-only">
          {reason}
        </span>
      )}
    </>
  );
}
