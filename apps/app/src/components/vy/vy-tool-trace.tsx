// SPDX-License-Identifier: AGPL-3.0-only
// Collapsible line above a Vy reply that says which tools the turn used (#13586). Tainted display data (ADR-0018):
// every label and summary renders as plain text, and nothing here gates an action.
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import type { VyToolStep } from '../../lib/vy-tool-trace.ts';

const DOT_CLASS: Record<VyToolStep['status'], string> = {
  running: 'bg-primary motion-safe:animate-pulse',
  ok: 'bg-success',
  error: 'bg-destructive',
};

/** Carries the open state and the focus from the live trace to the one on the finished reply that replaces it. */
export interface VyToolTraceHandoff {
  open: boolean;
  focused: boolean;
}

export function VyToolTrace({
  steps,
  live = false,
  handoff,
}: {
  steps: readonly VyToolStep[] | undefined;
  live?: boolean;
  handoff?: RefObject<VyToolTraceHandoff> | undefined;
}) {
  const t = useTranslations('coworkerChat.toolTrace');
  const f = useFormat();
  const [open, setOpen] = useState(() => !live && handoff?.current.open === true);
  const listId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (live || !handoff) return;
    // Only a focus that was lost with the live trace: never take it from where the person is typing now.
    const active = document.activeElement;
    if (handoff.current.focused && (active === null || active === document.body)) toggleRef.current?.focus();
    handoff.current = { open: false, focused: false };
  }, [live, handoff]);
  if (steps === undefined || steps.length === 0) return null;

  return (
    <div data-testid="vy-tool-trace" data-live={live ? 'true' : 'false'} className="text-xs text-muted-foreground">
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => {
          setOpen(!open);
          if (live && handoff) handoff.current.open = !open;
        }}
        onFocus={() => {
          if (live && handoff) handoff.current.focused = true;
        }}
        onBlur={() => {
          if (live && handoff) handoff.current.focused = false;
        }}
        data-testid="vy-tool-trace-toggle"
        className={cn(
          'inline-flex items-center gap-1 rounded-md py-0.5 pr-1.5 font-medium hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
          PHONE_TARGET,
        )}
      >
        <NavIcon
          name="chevronRight"
          className={cn('size-3.5 shrink-0 transition-transform motion-reduce:transition-none', open && 'rotate-90')}
        />
        <span>{live ? t('working') : t('used', { count: steps.length })}</span>
      </button>
      <ul id={listId} hidden={!open} className="mt-1 space-y-1 border-l border-border pl-3">
        {steps.map((step, index) => {
          // A call without a result in a finished turn: the outcome is unknown, so it is not shown as still running.
          const unknown = step.status === 'running' && !live;
          return (
            <li key={`${index}:${step.id}`} data-testid="vy-tool-trace-step" className="flex items-start gap-2">
              <span
                aria-hidden="true"
                className={cn('mt-1.5 size-1.5 shrink-0 rounded-full', unknown ? 'bg-muted-foreground/60' : DOT_CLASS[step.status])}
              />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="font-medium text-foreground">{step.tool ?? t('unnamedTool')}</span>
                <span className="sr-only"> {t(`status.${unknown ? 'unknown' : step.status}`)}</span>
                {step.summary ? <span> · {step.summary}</span> : null}
              </span>
              {step.durationMs !== undefined ? (
                <span className="shrink-0 tabular-nums">
                  {t('seconds', { value: f.number(Math.round(step.durationMs / 100) / 10) })}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
