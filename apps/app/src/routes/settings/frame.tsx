// SPDX-License-Identifier: AGPL-3.0-only
import { useQuery } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { LoadError, PageHeader, PageSkeleton } from '../../components/ui.tsx';
import { orpc } from '../../lib/api.ts';
import { currentMenuItem, SETTINGS_ITEMS } from '../../lib/apps.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';

const useOrg = () => useQuery(orpc.org.get.queryOptions());
const useMe = () => useQuery(orpc.me.get.queryOptions());

export interface SettingsContext {
  org: NonNullable<ReturnType<typeof useOrg>['data']>;
  me: ReturnType<typeof useMe>['data'];
  // Owners and admins change the org's settings; everyone else sees them.
  canManage: boolean;
  isOwner: boolean;
  // The modules the org runs, read when the frame renders, which it does again when the org's apps change: a page reads them here, never once outside the render function.
  modules: string[];
}

// The frame every Settings sub-page shares: the title, the org read, and a one-column list of cards (ST-8: no two-column grid, so no card leaves half a row empty). The Settings navigation
// menu is rendered by the shell in the left sidebar (#4499). "Cài đặt lịch hẹn" and "Tạo loại lịch hẹn" on Lịch hẹn, the quote and sales-process links and the like point at a card of a
// Settings page by its #fragment (#3643). The cards come in as the reads answer (the org, the member, then the cards grow with their own lists), so the jump waits for the card, keeps it at
// the top while the page settles, and lets go at the first touch, wheel or key of the person, or after five seconds.
export function SettingsFrame({ title, children }: { title?: string; children: (context: SettingsContext) => ReactNode }) {
  // Re-renders when the org's apps change, so the cards of an app that was switched off or on come and go (the shell does not remount this screen: its switches keep their focus).
  useModulesVersion();
  const t = useTranslations('settings');
  const tNav = useTranslations('nav');
  const org = useOrg();
  const me = useMe();
  const { pathname, hash } = useLocation();
  const activeSettingsItem = pathname ? SETTINGS_ITEMS.find((item) => item.to === currentMenuItem(pathname)) : undefined;
  const pageTitle = title ?? (activeSettingsItem ? tNav(activeSettingsItem.label) : t('title'));
  const ready = org.data !== undefined && me.data !== undefined;
  useEffect(() => {
    const id = decodeURIComponent(hash.replace(/^#/, ''));
    const first = id ? document.getElementById(id) : null;
    if (!ready || !id || !first) return;
    const align = () => document.getElementById(id)?.scrollIntoView({ block: 'start' });
    align();
    first.focus({ preventScroll: true });
    const observer = new ResizeObserver(align);
    if (first.parentElement) observer.observe(first.parentElement);
    const events = ['wheel', 'touchmove', 'keydown', 'mousedown'] as const;
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      for (const type of events) window.removeEventListener(type, stop);
    };
    const timer = setTimeout(stop, 5000);
    for (const type of events) window.addEventListener(type, stop, { passive: true });
    return stop;
  }, [ready, hash]);

  if (org.isLoading) return <PageSkeleton body="cards" />;
  if (org.error) return <LoadError error={org.error} refetch={() => org.refetch()} isFetching={org.isFetching} />;
  if (!org.data) return null;
  const canManage = org.data.role === 'owner' || org.data.role === 'admin';
  return (
    <>
      <PageHeader title={pageTitle} subtitle={org.data.name} />
      {/* Sibling cards keyed by the org carry a key of their own: with one key shared, React loses a card when a slot before it renders nothing, and the old one stays in the page next to its new copy. */}
      <div className="grid max-w-4xl gap-6">{children({ org: org.data, me: me.data, canManage, isOwner: org.data.role === 'owner', modules: installedModules() })}</div>
    </>
  );
}

// A card of a tab that other screens link to: the anchor, focusable so the jump lands the reader on it.
export function Anchor({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div id={id} tabIndex={-1} className="scroll-mt-20 outline-none">
      {children}
    </div>
  );
}

// A collapsible section of a merged page (lean nav F9, #4799): "Bán hàng" and "Tài khoản của tôi" fold the cards of the pages they took in, so a page stays under 1200 px at 1440 wide. A native disclosure: the summary is a
// button for the keyboard and a screen reader (Enter and Space toggle it, `open` is its state), 44 px high on a phone. It starts open when it is the page's first section, or when the address names one of its cards (`cards`, the
// anchors a link can carry): the frame then scrolls to the card once the section has opened.
export function SettingsSection({ id, title, cards, defaultOpen = false, children }: { id: string; title: string; cards: readonly string[]; defaultOpen?: boolean; children: ReactNode }) {
  const { hash } = useLocation();
  const target = decodeURIComponent(hash.replace(/^#/, ''));
  const holdsTarget = target !== '' && cards.includes(target);
  const [open, setOpen] = useState(defaultOpen || holdsTarget);
  // The cards of a section are built the first time it opens and kept after (closing it must not lose what is typed): a closed section runs none of its cards' reads, and a card that sets something up when it shows
  // (the sales process creates the default stages) does so only when the person asks for that section.
  const [built, setBuilt] = useState(open);
  useEffect(() => {
    if (open) setBuilt(true);
  }, [open]);
  // An address that names a card of this section opens it, also when the person had closed it or arrives from another section of the same page, and brings the card into view once it is built.
  useEffect(() => {
    if (!holdsTarget) return;
    setOpen(true);
    const frame = requestAnimationFrame(() => document.getElementById(target)?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
  }, [holdsTarget, target]);
  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group scroll-mt-20 rounded-xl border bg-card"
      data-testid={`settings-section-${id}`}
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-xl px-4 py-2 text-sm font-medium focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none [&::-webkit-details-marker]:hidden">
        <span>{title}</span>
        <NavIcon name="expand" className="shrink-0 transition-transform group-open:rotate-180 motion-reduce:transition-none" />
      </summary>
      <div className="grid gap-6 border-t p-4">{built ? children : null}</div>
    </details>
  );
}
