// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for #13835 Shell & Vy global UX gaps:
// - Cmd/Ctrl+J Vy drawer toggle guards
// - Global `?` shortcuts modal guards (respects editable inputs & defaultPrevented)
// - OfflineBannerView accessibility, semantic tokens, and EN/VI copy
// - GlobalShortcutsLegend EN/VI rendering & conditional rows
// - Expanded Cmd+K palette groups and pure builders (CRM, Projects, Tasks, eSign, Calendar)
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { CommandPalettePanel, type PaletteEntry } from '../src/components/command-palette.tsx';
import { GlobalShortcutsLegend, type GlobalShortcutsLegendProps } from '../src/components/global-shortcuts-dialog.tsx';
import { OfflineBannerView, type NetworkBannerState } from '../src/components/offline-banner.tsx';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { MAX_PALETTE_EXPANDED_RESULTS, PALETTE_GROUPS } from '../src/lib/palette.ts';
import {
  buildCalendarEventPaletteEntries,
  buildContactPaletteEntries,
  buildDealPaletteEntries,
  buildProjectPaletteEntries,
  buildSignEnvelopePaletteEntries,
  buildTaskPaletteEntries,
  localYmdFromIso,
} from '../src/lib/palette-entries.ts';
import { isGlobalShortcutsModalShortcut, isVyDrawerToggleShortcut } from '../src/lib/shell-shortcuts.ts';

function renderOffline(state: NetworkBannerState, locale: 'en' | 'vi' = 'en'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <OfflineBannerView state={state} />
    </IntlProvider>,
  );
}

function renderShortcuts(props: GlobalShortcutsLegendProps = {}, locale: 'en' | 'vi' = 'en'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <GlobalShortcutsLegend {...props} />
    </IntlProvider>,
  );
}

function makeTarget(tagName: string, attrs: Record<string, string> = {}) {
  return {
    tagName,
    isContentEditable: attrs.contenteditable === 'true' || attrs.contenteditable === '',
    getAttribute: (name: string) => attrs[name] ?? null,
    closest: () => null,
  } as unknown as EventTarget;
}

describe('isVyDrawerToggleShortcut', () => {
  const key = (k: string, extra: Partial<Parameters<typeof isVyDrawerToggleShortcut>[0]> = {}) => ({
    key: k,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...extra,
  });

  it('matches Ctrl+J and Cmd+J regardless of case', () => {
    expect(isVyDrawerToggleShortcut(key('j', { ctrlKey: true }), { isVyWorkspace: false })).toBe(true);
    expect(isVyDrawerToggleShortcut(key('J', { metaKey: true }), { isVyWorkspace: false })).toBe(true);
  });

  it('skips /vy workspace, open blocking modals, extra modifiers, repeat, IME, and defaultPrevented', () => {
    expect(isVyDrawerToggleShortcut(key('j', { ctrlKey: true }), { isVyWorkspace: true })).toBe(false);
    expect(isVyDrawerToggleShortcut(key('j', { ctrlKey: true }), { isVyWorkspace: false, modalOpen: true })).toBe(false);
    expect(isVyDrawerToggleShortcut(key('j', { ctrlKey: true, altKey: true }), { isVyWorkspace: false })).toBe(false);
    expect(isVyDrawerToggleShortcut(key('j', { ctrlKey: true, shiftKey: true }), { isVyWorkspace: false })).toBe(false);
    expect(isVyDrawerToggleShortcut(key('j', { ctrlKey: true, repeat: true }), { isVyWorkspace: false })).toBe(false);
    expect(isVyDrawerToggleShortcut(key('j', { ctrlKey: true, isComposing: true }), { isVyWorkspace: false })).toBe(false);
    expect(isVyDrawerToggleShortcut(key('j', { ctrlKey: true, defaultPrevented: true }), { isVyWorkspace: false })).toBe(false);
    expect(isVyDrawerToggleShortcut(key('k', { ctrlKey: true }), { isVyWorkspace: false })).toBe(false);
  });
});

describe('isGlobalShortcutsModalShortcut', () => {
  const question = (extra: Partial<Parameters<typeof isGlobalShortcutsModalShortcut>[0]> = {}) => ({
    key: '?',
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: true,
    ...extra,
  });

  it('matches ? outside editable controls and allows toggling closed while open', () => {
    expect(isGlobalShortcutsModalShortcut(question(), { activeElement: makeTarget('BODY') })).toBe(true);
    expect(isGlobalShortcutsModalShortcut(question({ shiftKey: false }), { activeElement: makeTarget('DIV') })).toBe(true);
    expect(isGlobalShortcutsModalShortcut(question(), { shortcutsOpen: true, modalOpen: true, activeElement: makeTarget('DIV') })).toBe(true);
  });

  it('ignores editable targets, defaultPrevented, modifiers, repeat, IME, and other open modals', () => {
    expect(isGlobalShortcutsModalShortcut(question({ target: makeTarget('INPUT') }), {})).toBe(false);
    expect(isGlobalShortcutsModalShortcut(question({ target: makeTarget('TEXTAREA') }), {})).toBe(false);
    expect(isGlobalShortcutsModalShortcut(question({ target: makeTarget('SELECT') }), {})).toBe(false);
    expect(
      isGlobalShortcutsModalShortcut(question({ target: makeTarget('DIV', { contenteditable: 'true' }) }), {}),
    ).toBe(false);
    expect(isGlobalShortcutsModalShortcut(question(), { activeElement: makeTarget('INPUT') })).toBe(false);
    expect(isGlobalShortcutsModalShortcut(question({ defaultPrevented: true }), {})).toBe(false);
    expect(isGlobalShortcutsModalShortcut(question({ ctrlKey: true }), {})).toBe(false);
    expect(isGlobalShortcutsModalShortcut(question({ metaKey: true }), {})).toBe(false);
    expect(isGlobalShortcutsModalShortcut(question({ altKey: true }), {})).toBe(false);
    expect(isGlobalShortcutsModalShortcut(question({ repeat: true }), {})).toBe(false);
    expect(isGlobalShortcutsModalShortcut(question({ isComposing: true }), {})).toBe(false);
    expect(isGlobalShortcutsModalShortcut(question(), { modalOpen: true })).toBe(false);
  });
});

describe('OfflineBannerView', () => {
  it('renders nothing while online', () => {
    expect(renderOffline('online', 'en')).toBe('');
    expect(renderOffline('online', 'vi')).toBe('');
  });

  it('renders accessible offline and back-online status banners with semantic tokens in EN and VI', () => {
    const enOffline = renderOffline('offline', 'en');
    expect(enOffline).toContain('role="status"');
    expect(enOffline).toContain('aria-live="polite"');
    expect(enOffline).toContain('border-warning/60');
    expect(enOffline).toContain('bg-warning');
    expect(enOffline).toContain(enMessages.nav.offlineBanner.offline);

    const viOffline = renderOffline('offline', 'vi');
    expect(viOffline).toContain(viMessages.nav.offlineBanner.offline);

    const enBackOnline = renderOffline('back-online', 'en');
    expect(enBackOnline).toContain('border-success/60');
    expect(enBackOnline).toContain('bg-success');
    expect(enBackOnline).toContain(enMessages.nav.offlineBanner.backOnline);

    const viBackOnline = renderOffline('back-online', 'vi');
    expect(viBackOnline).toContain(viMessages.nav.offlineBanner.backOnline);
  });
});

describe('GlobalShortcutsLegend', () => {
  it('lists real global shortcuts in EN and VI with platform modifier keys', () => {
    const enHtml = renderShortcuts({ isMac: true, notesEnabled: true, hasSecondary: true, vyEnabled: true, gmName: 'Vy' }, 'en');
    expect(enHtml).toContain('⌘');
    expect(enHtml).toContain('K');
    expect(enHtml).toContain('J');
    expect(enHtml).toContain('[');
    expect(enHtml).toContain('?');
    expect(enHtml).toContain('Alt');
    expect(enHtml).toContain('Q');
    expect(enHtml).toContain(enMessages.nav.shortcutsDialog.commandPalette.replaceAll('&', '&amp;'));

    const viHtml = renderShortcuts({ isMac: false, notesEnabled: true, hasSecondary: true, vyEnabled: true, gmName: 'Vy' }, 'vi');
    expect(viHtml).toContain('Ctrl');
    expect(viHtml).toContain(viMessages.nav.shortcutsDialog.groupNavigation.replaceAll('&', '&amp;'));
    expect(viHtml).toContain(viMessages.nav.shortcutsDialog.groupActions);
  });

  it('omits unavailable conditional rows cleanly', () => {
    const html = renderShortcuts({ notesEnabled: false, hasSecondary: false, vyEnabled: false }, 'en');
    expect(html).not.toContain(enMessages.nav.shortcutsDialog.quickCapture);
    expect(html).not.toContain(enMessages.nav.shortcutsDialog.toggleSidebar);
    expect(html).not.toContain('toggleVy');
  });
});

describe('Expanded Cmd+K palette groups and builders', () => {
  it('places new groups before orgs and actions in PALETTE_GROUPS', () => {
    const orgsIdx = PALETTE_GROUPS.indexOf('orgs');
    const actionsIdx = PALETTE_GROUPS.indexOf('actions');
    for (const group of ['deals', 'contacts', 'projects', 'tasks', 'signEnvelopes', 'calendarEvents'] as const) {
      const idx = PALETTE_GROUPS.indexOf(group);
      expect(idx).toBeGreaterThan(-1);
      expect(idx).toBeLessThan(orgsIdx);
      expect(idx).toBeLessThan(actionsIdx);
    }
  });

  it('caps deals, contacts, tasks, and sign envelopes at MAX_PALETTE_EXPANDED_RESULTS', () => {
    const selectDeal = vi.fn();
    const deals = Array.from({ length: 8 }, (_, i) => ({
      id: `d-${i}`,
      title: `Deal ${i}`,
      partyName: `Customer ${i}`,
      amount: '1000000',
      currency: 'VND',
      stageKind: 'open',
    }));
    const dealEntries = buildDealPaletteEntries({
      deals,
      formatMoney: (amount, currency) => `${amount} ${currency}`,
      onSelect: selectDeal,
    });
    expect(dealEntries).toHaveLength(MAX_PALETTE_EXPANDED_RESULTS);
    expect(dealEntries[0]?.group).toBe('deals');
    expect(dealEntries[0]?.detail).toBe('Customer 0 · 1000000 VND');
    dealEntries[0]?.run();
    expect(selectDeal).toHaveBeenCalledWith(deals[0]);

    const contacts = Array.from({ length: 7 }, (_, i) => ({
      id: `c-${i}`,
      kind: (i % 2 === 0 ? 'organization' : 'person') as 'organization' | 'person',
      name: `Party ${i}`,
      company: i % 2 === 0 ? null : { id: 'co-1', name: 'Acme Corp' },
      email: `p${i}@example.test`,
      phone: null,
      taxCode: i % 2 === 0 ? '0101234567' : null,
    }));
    const contactEntries = buildContactPaletteEntries({
      contacts,
      kindLabel: (k) => (k === 'organization' ? 'Company' : 'Contact'),
      onSelect: () => {},
    });
    expect(contactEntries).toHaveLength(MAX_PALETTE_EXPANDED_RESULTS);
    expect(contactEntries[0]?.badge).toBe('Company');
    expect(contactEntries[0]?.detail).toBe('0101234567');
    expect(contactEntries[1]?.badge).toBe('Contact');
    expect(contactEntries[1]?.detail).toBe('Acme Corp · p1@example.test');

    const tasks = Array.from({ length: 7 }, (_, i) => ({
      id: `t-${i}`,
      title: `Task ${i}`,
      status: 'open',
      due: '2026-12-31T00:00:00Z',
    }));
    const taskEntries = buildTaskPaletteEntries({ tasks, formatDate: (iso) => iso.slice(0, 10), onSelect: () => {} });
    expect(taskEntries).toHaveLength(MAX_PALETTE_EXPANDED_RESULTS);
    expect(taskEntries[0]?.detail).toBe('2026-12-31');

    const envelopes = Array.from({ length: 7 }, (_, i) => ({
      id: `e-${i}`,
      title: `Contract ${i}`,
      status: 'sent',
      certificateCode: `CERT-${i}`,
      updatedAt: '2026-12-30T00:00:00Z',
    }));
    const signEntries = buildSignEnvelopePaletteEntries({
      envelopes,
      formatDate: (iso) => iso.slice(0, 10),
      onSelect: () => {},
    });
    expect(signEntries).toHaveLength(MAX_PALETTE_EXPANDED_RESULTS);
    expect(signEntries[0]?.detail).toBe('CERT-0 · 2026-12-30');
  });

  it('filters projects and calendar events with Vietnamese accent-insensitive matching and timezone-safe dates', () => {
    const projectEntries = buildProjectPaletteEntries({
      projects: [
        { id: 'p1', name: 'Triển khai ERP', status: 'active', ownerName: 'Nguyễn An' },
        { id: 'p2', name: 'Chiến dịch Tết', status: 'active', ownerName: 'Trần Bình' },
      ],
      query: 'chien dich',
      onSelect: () => {},
    });
    expect(projectEntries.map((e) => e.id)).toEqual(['project:p2']);

    expect(localYmdFromIso('2026-12-30T20:00:00Z', 'Asia/Ho_Chi_Minh')).toBe('2026-12-31');
    const selectEvent = vi.fn();
    const calendarEntries = buildCalendarEventPaletteEntries({
      events: [
        { id: 'ev1', title: 'Họp giao ban tuần', startsAt: '2026-12-30T20:00:00Z', allDay: false, timeZone: 'America/New_York' },
        { id: 'ev2', title: 'Ký hợp đồng ABC', startsAt: '2026-12-31T00:00:00Z', allDay: true, timeZone: 'Asia/Ho_Chi_Minh' },
      ],
      query: 'giao ban',
      timeZone: 'Asia/Ho_Chi_Minh',
      allDayLabel: 'All day',
      formatDate: (iso) => iso.slice(0, 10),
      onSelect: selectEvent,
    });
    expect(calendarEntries.map((e) => e.id)).toEqual(['calendar-event:ev1']);
    expect(calendarEntries[0]?.detail).toBe('2026-12-31');
    calendarEntries[0]?.run();
    expect(selectEvent).toHaveBeenCalledWith(expect.objectContaining({ id: 'ev1' }), '2026-12-31');
  });

  it('renders all 6 new groups in CommandPalettePanel in EN and VI', () => {
    const noop = () => {};
    const found: PaletteEntry[] = [
      { id: 'deal:1', group: 'deals', label: 'Deal Alpha', run: noop },
      { id: 'contact:1', group: 'contacts', label: 'Acme Corp', run: noop },
      { id: 'project:1', group: 'projects', label: 'Website Refresh', run: noop },
      { id: 'task:1', group: 'tasks', label: 'Prepare deck', run: noop },
      { id: 'sign-envelope:1', group: 'signEnvelopes', label: 'NDA 2026', run: noop },
      { id: 'calendar-event:1', group: 'calendarEvents', label: 'Board sync', run: noop },
    ];
    const render = (locale: 'en' | 'vi') =>
      renderToStaticMarkup(
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <CommandPalettePanel
            entries={[]}
            found={found}
            query="a"
            onQueryChange={noop}
            active={0}
            onActiveChange={noop}
            activeSubmenu={null}
            onExitSubmenu={noop}
            onRun={noop}
          />
        </IntlProvider>,
      );

    const enHtml = render('en');
    for (const key of ['deals', 'contacts', 'projects', 'tasks', 'signEnvelopes', 'calendarEvents'] as const) {
      expect(enHtml).toContain(enMessages.palette.groups[key].replaceAll('&', '&amp;'));
    }

    const viHtml = render('vi');
    for (const key of ['deals', 'contacts', 'projects', 'tasks', 'signEnvelopes', 'calendarEvents'] as const) {
      expect(viHtml).toContain(viMessages.palette.groups[key].replaceAll('&', '&amp;'));
    }
  });
});

describe('static hygiene for #13835 new files', () => {
  const newFiles = [
    '../src/lib/shell-shortcuts.ts',
    '../src/components/offline-banner.tsx',
    '../src/components/global-shortcuts-dialog.tsx',
  ];

  it('includes SPDX headers, zero em dashes, zero native title=, and zero raw color classes', () => {
    for (const rel of newFiles) {
      const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
      expect(src.slice(0, 120)).toContain('SPDX-License-Identifier: AGPL-3.0-only');
      expect(src).not.toContain('—');
      expect(src).not.toMatch(/\btitle=/);
      expect(src).not.toMatch(/\b(?:bg|text|border)-(?:amber|yellow|green|emerald|red|rose|blue|slate|gray|zinc|neutral)-\d{2,3}\b/);
    }
  });

  it('defers global ? open via macrotask (setTimeout 0) rather than queueMicrotask', () => {
    const orgLayoutSrc = readFileSync(new URL('../src/routes/org-layout.tsx', import.meta.url), 'utf8');
    expect(orgLayoutSrc).not.toContain('queueMicrotask(() => {');
    expect(orgLayoutSrc).toContain('pendingShortcutTimer = setTimeout(');
    expect(orgLayoutSrc).toContain('clearPendingShortcut();');
  });
});
