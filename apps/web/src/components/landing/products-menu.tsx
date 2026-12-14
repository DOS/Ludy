// SPDX-License-Identifier: AGPL-3.0-only
'use client';

import { ArrowRight, BriefcaseBusiness, Calculator, ChevronDown, FilePenLine, Megaphone, MessageSquareText, UsersRound, type LucideIcon } from 'lucide-react';
import { type FocusEvent, type PointerEvent as ReactPointerEvent, useEffect, useId, useRef, useState } from 'react';
import { appPagePath, type AppPageKey } from '../../content/site';

export interface ProductMenuItem {
  key: AppPageKey;
  name: string;
  summary: string;
  coworker: string;
}

const ICONS: Record<AppPageKey, LucideIcon> = {
  teamwork: UsersRound,
  finance: Calculator,
  crm: MessageSquareText,
  marketing: Megaphone,
  hr: BriefcaseBusiness,
  sign: FilePenLine,
};

// Desktop header Products disclosure submenu: supports click, keyboard (Enter/Space/Tab/Escape),
// and mouse hover with a short grace delay. Closes on Escape (returning focus to the trigger),
// outside pointerdown, focus leaving the menu, or link click.
export function ProductsMenu({
  label,
  items,
  allHref,
  allLabel,
}: {
  label: string;
  items: readonly ProductMenuItem[];
  allHref: string;
  allLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openedByHover = useRef(false);

  const clearCloseTimer = () => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };

  useEffect(() => clearCloseTimer, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      clearCloseTimer();
      openedByHover.current = false;
      setOpen(false);
      button.current?.focus();
    };
    const onPointer = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) {
        clearCloseTimer();
        openedByHover.current = false;
        setOpen(false);
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);

  function handlePointerEnter(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'mouse') return;
    clearCloseTimer();
    if (!open) {
      openedByHover.current = true;
      setOpen(true);
    }
  }

  function handlePointerLeave(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'mouse') return;
    clearCloseTimer();
    closeTimer.current = setTimeout(() => {
      openedByHover.current = false;
      setOpen(false);
      closeTimer.current = null;
    }, 120);
  }

  function handleBlur(event: FocusEvent<HTMLDivElement>) {
    const next = event.relatedTarget as Node | null;
    if (next && root.current?.contains(next)) return;
    clearCloseTimer();
    openedByHover.current = false;
    setOpen(false);
  }

  function handleTriggerClick() {
    clearCloseTimer();
    if (openedByHover.current) {
      openedByHover.current = false;
      setOpen(true);
      return;
    }
    setOpen((o) => !o);
  }

  return (
    <div
      ref={root}
      className="relative"
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onBlur={handleBlur}
    >
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={handleTriggerClick}
        className={`inline-flex items-center gap-1 rounded-md px-3 py-2 text-sm transition-colors ${
          open ? 'bg-surface-2 text-fg' : 'text-muted hover:text-fg'
        }`}
      >
        <span>{label}</span>
        <ChevronDown
          className={`size-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      <div
        id={panelId}
        hidden={!open}
        // Opaque panel stacked over main page content; test/a11y.spec.ts measures its contrast directly (#8826).
        data-header-menu=""
        className="absolute top-full left-0 z-50 w-[560px] max-w-[calc(100vw-2rem)] pt-2"
      >
        <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-lg">
          <ul className="grid grid-cols-2 gap-1 p-2">
            {items.map((item) => {
              const Icon = ICONS[item.key];
              return (
                <li key={item.key}>
                  <a
                    href={appPagePath(item.key)}
                    onClick={() => setOpen(false)}
                    className="group flex items-start gap-2.5 rounded-lg bg-surface p-2.5 transition-colors hover:bg-surface-2 focus-visible:bg-surface-2"
                  >
                    <Icon className="mt-0.5 size-4 shrink-0 text-accent-ink" aria-hidden="true" />
                    <span className="block min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium text-fg">{item.name}</span>
                        <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[11px] leading-none font-medium text-accent-ink">
                          {item.coworker}
                        </span>
                      </span>
                      <span className="mt-0.5 block text-xs leading-snug text-muted">{item.summary}</span>
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
          <div className="border-t border-line bg-surface-2 px-3 py-2">
            <a
              href={allHref}
              onClick={() => setOpen(false)}
              className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-accent-ink underline-offset-4 hover:underline"
            >
              <span>{allLabel}</span>
              <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
