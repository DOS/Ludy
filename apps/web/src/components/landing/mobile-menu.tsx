// SPDX-License-Identifier: AGPL-3.0-only
'use client';

import { ArrowRight, Menu, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { appCardHref } from '../../content/site';
import type { Dictionary } from '../../content/vi';

type Link = { label: string; href: string; mobileOnly?: boolean };

export function MobileMenu({
  productsLabel,
  apps,
  allProductsHref,
  allProductsLabel,
  signUpHref,
  homeBase = '',
  links,
  openLabel,
  closeLabel,
}: {
  productsLabel: string;
  apps: Dictionary['appCards']['apps'];
  allProductsHref: string;
  allProductsLabel: string;
  signUpHref: string;
  homeBase?: string;
  links: Link[];
  openLabel: string;
  closeLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    const onPointer = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);

  return (
    <div ref={root} className="lg:hidden">
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={open ? closeLabel : openLabel}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex size-9 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-fg"
      >
        {open ? <X className="size-5" aria-hidden="true" /> : <Menu className="size-5" aria-hidden="true" />}
      </button>
      <div id={panelId} hidden={!open} className="absolute inset-x-0 top-full max-h-[calc(100dvh-4rem)] overflow-y-auto border-b border-line bg-bg">
        <div className="wrap py-2">
          <div className="px-2 pt-1 pb-1 text-xs font-semibold tracking-wide text-muted uppercase">{productsLabel}</div>
          <ul className="flex flex-col">
            {apps.map((item) => (
              <li key={item.key}>
                <a
                  href={appCardHref(item.key, { homeBase, signUpHref })}
                  onClick={() => setOpen(false)}
                  className="flex min-h-11 items-center justify-between gap-2 rounded-md px-2 text-base text-fg hover:bg-surface-2"
                >
                  <span>{item.name}</span>
                  <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] leading-none font-medium text-accent-ink">
                    {item.coworker}
                  </span>
                </a>
              </li>
            ))}
            <li>
              <a
                href={allProductsHref}
                onClick={() => setOpen(false)}
                className="flex min-h-11 items-center gap-1.5 rounded-md px-2 text-sm font-medium text-accent-ink hover:bg-surface-2"
              >
                <span>{allProductsLabel}</span>
                <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
              </a>
            </li>
          </ul>
          <ul className="mt-1 flex flex-col border-t border-line pt-1">
            {links.map((link) => (
              <li key={link.href} className={link.mobileOnly ? 'sm:hidden' : undefined}>
                <a href={link.href} onClick={() => setOpen(false)} className="flex min-h-11 items-center rounded-md px-2 text-base text-fg hover:bg-surface-2">
                  {link.label}
                </a>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
