// SPDX-License-Identifier: AGPL-3.0-only
'use client';

import { ArrowRight, ChevronDown } from 'lucide-react';
import { type FocusEvent, type PointerEvent as ReactPointerEvent, useEffect, useId, useRef, useState } from 'react';
import { appCardHref, isAppPageKey } from '../../content/site';
import type { Dictionary } from '../../content/vi';
import { APP_LOGOS } from './app-logos';

export function ProductsMenu({
  label,
  mega,
  apps,
  signUpHref,
  allHref,
  homeBase = '',
}: {
  label: string;
  mega: Dictionary['nav']['mega'];
  apps: Dictionary['appCards']['apps'];
  signUpHref: string;
  allHref: string;
  homeBase?: string;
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

  // Use starting-style for smooth entry animation
  return (
    <div
      ref={root}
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
        className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium whitespace-nowrap transition-colors ${
          open ? 'bg-accent-soft text-fg' : 'text-muted hover:text-fg hover:bg-surface-2'
        }`}
      >
        <span>{label}</span>
        <ChevronDown
          className={`size-4 shrink-0 transition-transform duration-200 motion-reduce:transition-none ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      <div
        id={panelId}
        hidden={!open}
        data-header-menu=""
        className={`absolute inset-x-0 top-full z-50 w-full pt-2 pb-6 px-5 sm:px-6 transition-all duration-200 ease-out motion-reduce:transition-none ${open ? 'opacity-100 translate-y-0' : 'opacity-0 -translate-y-2 pointer-events-none'}`}
        style={open ? { '@startingStyle': { opacity: 0, transform: 'translateY(-8px)' } } as any : {}}
      >
        <div className="mx-auto max-h-[calc(100dvh-5rem)] max-w-6xl overflow-y-auto rounded-2xl border border-line bg-surface shadow-lg">
          {/* Header Strip */}
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line px-7 py-4">
            <div>
              <div className="text-base font-semibold tracking-tight text-fg">{mega.title}</div>
              <div className="mt-0.5 text-sm text-muted">{mega.subtitle}</div>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <a
                href={signUpHref}
                onClick={() => setOpen(false)}
                className="rounded-lg border border-line-strong px-3.5 py-2 text-xs font-medium text-fg hover:bg-surface-2 transition-colors"
              >
                {mega.btnFree}
              </a>
              <a
                href={allHref}
                onClick={() => setOpen(false)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent-soft px-3.5 py-2 text-xs font-medium text-accent hover:bg-accent hover:text-accent-fg transition-colors"
              >
                <span>{mega.btnAll}</span><ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
              </a>
            </div>
          </div>

          {/* 3x3 Grid */}
          <ul className="grid grid-cols-1 gap-1 p-3.5 sm:grid-cols-2 lg:grid-cols-3">
            {apps.map((app) => {
              const Logo = APP_LOGOS[app.key];
              const href = appCardHref(app.key, { homeBase, signUpHref });
              const ctaLabel = isAppPageKey(app.key) || app.key === 'ai' ? mega.cta : mega.btnFree;
              return (
                <li key={app.key}>
                  <a
                    href={href}
                    onClick={() => setOpen(false)}
                    className="group flex items-start gap-3 rounded-xl p-3 transition-colors hover:bg-surface-2 focus-visible:bg-surface-2"
                  >
                    <span className="mt-0.5 shrink-0"><Logo className="size-6" /></span>
                    <span className="block min-w-0">
                      <span className="block text-sm font-semibold text-fg">{app.name}</span>
                      <span className="mt-1 block text-[13px] leading-snug text-muted">{app.short}</span>
                      <span className="mt-1.5 inline-block text-xs font-semibold text-fg underline decoration-1 underline-offset-4 group-hover:text-accent group-hover:decoration-accent transition-colors">
                        {ctaLabel}
                      </span>
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>

          {/* Bottom Strip */}
          <div className="grid grid-cols-1 gap-4 border-t border-line bg-surface-2 px-7 py-4 sm:grid-cols-3">
            {mega.footer.map((item) => {
              const href = item.target.startsWith('#') ? `${homeBase}${item.target}` : item.target;
              return (
                <a
                  key={item.title}
                  href={href}
                  onClick={() => setOpen(false)}
                  className="group flex items-start gap-3 rounded-lg p-1.5 transition-colors"
                >
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-fg group-hover:text-accent transition-colors">{item.title}</div>
                    <p className="mt-1 text-xs leading-relaxed text-muted">{item.desc}</p>
                    <span className="mt-1.5 inline-block text-xs font-semibold text-fg underline decoration-1 underline-offset-4 group-hover:text-accent group-hover:decoration-accent transition-colors">
                      {item.link}
                    </span>
                  </div>
                </a>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
