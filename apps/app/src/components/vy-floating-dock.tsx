// SPDX-License-Identifier: AGPL-3.0-only
// Desktop-only Vy Floating Bottom Dock (Clarify + HubSpot Breeze hybrid, #10345).
// Vy (gm) is the sole user-facing conversational Q&A and task-dispatch interface across Ludy apps.
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { isImeComposing } from '../lib/ime.ts';
import { useScrollRoom } from '../lib/scroll-room.ts';
import {
  readVyDockMinimized,
  writeVyDockMinimized,
  type VyDockSuggestion,
} from '../lib/vy-floating-dock.ts';

export interface VyFloatingDockProps {
  hidden: boolean;
  compact?: boolean | undefined;
  overlay?: boolean | undefined;
  gmName: string;
  suggestions: readonly VyDockSuggestion[];
  running: boolean;
  runningLabel: string | null;
  onSubmitPrompt: (prompt: string) => void;
  onOpenVy: () => void;
}

function VyFloatingDockInner({
  compact,
  overlay,
  gmName,
  suggestions,
  running,
  runningLabel,
  minimized,
  onMinimizedChange,
  onSubmitPrompt,
  onOpenVy,
}: Omit<VyFloatingDockProps, 'hidden' | 'compact' | 'overlay'> & {
  compact: boolean;
  overlay: boolean;
  minimized: boolean;
  onMinimizedChange: (next: boolean) => void;
}) {
  const t = useTranslations('nav.vyDock');
  const dockRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const expandBtnRef = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<'input' | 'expand' | null>(null);
  const [draft, setDraft] = useState('');
  const [isFocused, setIsFocused] = useState(false);

  useScrollRoom(dockRef, 'bottom');

  useEffect(() => {
    if (pendingFocusRef.current === 'input' && !minimized) {
      pendingFocusRef.current = null;
      inputRef.current?.focus();
    } else if (pendingFocusRef.current === 'expand' && minimized) {
      pendingFocusRef.current = null;
      expandBtnRef.current?.focus();
    }
  }, [minimized]);

  const submitDraft = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setDraft('');
    setIsFocused(false);
    if (compact) onMinimizedChange(true);
    onSubmitPrompt(trimmed);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitDraft();
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (isImeComposing(event)) return;
      submitDraft();
    }
  };

  const handleContainerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && !isImeComposing(event)) {
      event.stopPropagation();
      setIsFocused(false);
      if (compact) {
        pendingFocusRef.current = 'expand';
        onMinimizedChange(true);
      } else {
        inputRef.current?.blur();
      }
    }
  };

  return (
    <div
      ref={dockRef}
      role="region"
      aria-label={t('regionLabel', { name: gmName })}
      data-vy-dock-mode={compact ? 'compact' : overlay ? 'overlay' : 'default'}
      className={cn(
        'z-30 hidden pointer-events-none md:flex print:hidden',
        compact
          ? 'fixed right-4 bottom-0 flex-col items-end pb-3'
          : overlay
            ? 'absolute inset-x-0 bottom-4 w-full justify-center px-4 pb-1'
            : 'sticky bottom-4 mt-auto w-full justify-center px-4 pb-1',
      )}
    >
      {running ? (
        <button
          type="button"
          onClick={onOpenVy}
          data-compact={compact ? 'true' : undefined}
          data-testid="vy-floating-dock-running"
          className="ludy-vy-dock-running pointer-events-auto inline-flex min-h-11 max-w-[min(440px,calc(100vw-2rem))] items-center gap-2 rounded-full border bg-card/95 px-4 py-2 text-sm font-medium text-foreground shadow-sm backdrop-blur-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <NavIcon name="appAi" className="size-4 shrink-0 text-proposal" aria-hidden="true" />
          <span className="truncate">{runningLabel ?? t('runningDefault', { name: gmName })}</span>
          <NavIcon name="chevronRight" className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      ) : minimized ? (
        <button
          ref={expandBtnRef}
          type="button"
          onClick={() => {
            pendingFocusRef.current = 'input';
            if (compact) {
              setIsFocused(true);
            }
            onMinimizedChange(false);
          }}
          aria-label={t('expandLabel', { name: gmName })}
          aria-expanded={false}
          data-compact={compact ? 'true' : undefined}
          data-testid="vy-floating-dock-expand"
          className={cn(
            'pointer-events-auto inline-flex min-h-11 min-w-11 items-center gap-1.5 rounded-full border border-border/80 bg-card/95 px-3.5 py-2 text-xs font-medium text-foreground shadow-sm backdrop-blur-md hover:border-primary/40 hover:bg-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
            !compact && 'ml-auto',
          )}
        >
          <NavIcon name="appAi" className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <span>{gmName}</span>
        </button>
      ) : (
        <div
          className={cn(
            'pointer-events-none flex flex-col',
            compact ? 'w-[min(440px,calc(100vw-2rem))] items-end' : 'w-full max-w-[440px] items-center',
          )}
          onFocus={() => setIsFocused(true)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setIsFocused(false);
              if (compact && !draft.trim()) {
                onMinimizedChange(true);
              }
            }
          }}
          onKeyDown={handleContainerKeyDown}
        >
          {isFocused && suggestions.length > 0 && (
            <div
              role="group"
              aria-label={t('suggestionsLabel', { name: gmName })}
              data-testid="vy-floating-dock-suggestions"
              className={cn(
                'ludy-vy-dock-chips mb-2 flex flex-wrap gap-1.5',
                compact ? 'justify-end' : 'justify-center',
              )}
            >
              {suggestions.map((item) => {
                const label = t(item.labelKey as never);
                const prompt = t(item.promptKey as never);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setIsFocused(false);
                      setDraft('');
                      if (compact) onMinimizedChange(true);
                      onSubmitPrompt(prompt);
                    }}
                    data-testid={`vy-floating-dock-chip-${item.id}`}
                    className="pointer-events-auto inline-flex min-h-11 items-center rounded-full border border-border/80 bg-card/95 px-3.5 py-1.5 text-xs font-medium text-foreground shadow-sm backdrop-blur-md hover:border-primary/40 hover:bg-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}

          <form
            onSubmit={handleSubmit}
            data-compact={compact ? 'true' : undefined}
            data-testid="vy-floating-dock"
            className="pointer-events-auto flex min-h-11 w-full items-center gap-1.5 rounded-full border border-border/80 bg-card/95 py-1 pr-1.5 pl-3.5 shadow-sm backdrop-blur-md focus-within:border-primary/60 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring"
          >
            <NavIcon name="appAi" className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder={t('placeholder', { name: gmName })}
              aria-label={t('inputLabel', { name: gmName })}
              data-testid="vy-floating-dock-input"
              className="min-h-11 min-w-0 flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
            <button
              type="submit"
              disabled={!draft.trim()}
              onMouseDown={(event) => event.preventDefault()}
              aria-label={t('sendLabel', { name: gmName })}
              data-testid="vy-floating-dock-send"
              className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-primary hover:bg-accent disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <NavIcon name="chevronRight" className="size-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setIsFocused(false);
                pendingFocusRef.current = 'expand';
                onMinimizedChange(true);
              }}
              aria-label={t('minimizeLabel')}
              data-testid="vy-floating-dock-minimize"
              className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <NavIcon name="expand" className="size-4" aria-hidden="true" />
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

export function VyFloatingDock({ hidden, compact = false, overlay = false, ...rest }: VyFloatingDockProps) {
  const [minimized, setMinimized] = useState<boolean>(readVyDockMinimized);
  const [compactExpanded, setCompactExpanded] = useState<boolean>(false);

  // Compact routes (e.g. CRM Customer Inbox) always start collapsed as the bottom-right trigger
  // and never overwrite the global minimized preference stored for other screens.
  useEffect(() => {
    if (!compact || hidden) setCompactExpanded(false);
  }, [compact, hidden]);

  const handleMinimizedChange = (next: boolean) => {
    if (compact) {
      setCompactExpanded(!next);
      return;
    }
    setMinimized(next);
    writeVyDockMinimized(next);
  };

  if (hidden) return null;

  return (
    <VyFloatingDockInner
      {...rest}
      compact={compact}
      overlay={overlay}
      minimized={compact ? !compactExpanded : minimized}
      onMinimizedChange={handleMinimizedChange}
    />
  );
}
