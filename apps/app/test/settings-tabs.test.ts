// SPDX-License-Identifier: AGPL-3.0-only
// Settings sub-pages (ST-1, #3589; moved to the left sidebar in #4499): the secondary sidebar menu, the address of each sub-page, where an old link to the single page lands,
// and that every link in the app that names a card of Settings lands on the sub-page that holds it.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { createMemoryHistory, createRouter } from '@tanstack/react-router';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { ALL_NAV, SETTINGS_ITEMS, TAB_GROUPS, currentMenuItem, isSettingsPath, tabGroupOfPath } from '../src/lib/apps.ts';
import { installedItems } from '../src/lib/modules.ts';
import { CARD_TAB, SETTINGS_CARD, SETTINGS_TABS, SETTINGS_TAB_PATH, SETTINGS_TAB_TO, legacySettingsTab } from '../src/routes/settings/tabs.ts';

const session = vi.hoisted(() => ({ modules: ['kernel'] as string[] }));
vi.mock('../src/lib/auth.ts', async (original) => ({
  ...(await original<typeof import('../src/lib/auth.ts')>()),
  accessToken: async () => 'token',
  needsSecondFactor: async () => false,
  getConfig: () => ({ modules: session.modules }),
}));

type Router = (typeof import('../src/router.tsx'))['router'];
let router: Router;
beforeAll(async () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  vi.stubGlobal('window', { location: { origin: 'http://localhost', hash: '', pathname: '/', search: '' }, addEventListener() {}, removeEventListener() {}, localStorage: storage, sessionStorage: storage });
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  ({ router } = await import('../src/router.tsx'));
}, 30_000);

describe('the sidebar menu of Settings (#4499)', () => {
  it('removes settings from TAB_GROUPS so ScreenTabs renders no horizontal strip above Settings', () => {
    expect(TAB_GROUPS.find((g) => g.menu === 'settings')).toBeUndefined();
    for (const tab of SETTINGS_TABS) {
      const path = SETTINGS_TAB_PATH[tab];
      expect(tabGroupOfPath(`/o/acme/${path}`), path).toBeNull();
    }
  });

  it('has the eight sub-pages in order (lean nav F9, #4799), the first on the address Settings always had', () => {
    expect(SETTINGS_ITEMS.map((item) => item.to.slice('/o/$slug/'.length))).toEqual(SETTINGS_TABS.map((tab) => SETTINGS_TAB_PATH[tab]));
    expect(SETTINGS_ITEMS[0]?.to).toBe('/o/$slug/settings');
    expect(SETTINGS_ITEMS.map((item) => item.label)).toEqual(['org', 'settingsMembers', 'settingsApps', 'settingsSales', 'settingsAccounting', 'settingsConnections', 'settingsSecurity', 'settingsData']);
  });

  it('names every sub-page in both languages, with the words of the issue', () => {
    expect(SETTINGS_ITEMS.map((item) => viMessages.nav[item.label])).toEqual(['Tổ chức', 'Thành viên và quyền', 'Ứng dụng', 'Bán hàng', 'Kế toán và thuế', 'Kết nối', 'Tài khoản của tôi', 'Dữ liệu và xóa tổ chức']);
    expect(SETTINGS_ITEMS.map((item) => en.nav[item.label])).toEqual(['Organization', 'Members and roles', 'Apps', 'Sales', 'Accounting and tax', 'Connections', 'My account', 'Data and deleting the organization']);
  });

  it('gives each sub-page its own address, marks Settings on the rail, and highlights only that sub-page in the menu', () => {
    for (const tab of SETTINGS_TABS) {
      const path = SETTINGS_TAB_PATH[tab];
      expect(isSettingsPath(`/o/acme/${path}`), path).toBe(true);
      expect(currentMenuItem(`/o/acme/${path}`), path).toBe(`/o/$slug/${path}`);
      expect(SETTINGS_TAB_TO[tab]).toBe(`/o/$slug/${path}`);
      expect(MODULE_SCREENS.kernel.routes.map((route) => route.path), path).toContain(path);
    }
  });

  it('shows the accounting sub-page only where finance runs and connections where finance or sign runs; Bán hàng (with the booking and quote cards) and Tài khoản của tôi everywhere', () => {
    const itemsFor = (modules: string[]) => installedItems(modules, SETTINGS_ITEMS).map((item) => item.to.replace('/o/$slug/', ''));
    expect(itemsFor(['kernel'])).toEqual(['settings', 'settings/members', 'settings/apps', 'settings/sales', 'settings/security', 'settings/data']);
    expect(itemsFor(['kernel', 'crm'])).toContain('settings/sales');
    expect(itemsFor(['kernel', 'finance'])).toContain('settings/sales');
    expect(itemsFor(['kernel', 'finance'])).toContain('settings/accounting');
    expect(itemsFor(['kernel', 'finance'])).toContain('settings/connections');
    expect(itemsFor(['kernel', 'sign'])).toContain('settings/connections');
    expect(itemsFor(['kernel', 'sign'])).not.toContain('settings/accounting');
    expect(itemsFor(['kernel', 'meetings'])).not.toContain('settings/connections');
    expect(itemsFor(['kernel', 'meetings'])).not.toContain('settings/accounting');
    // ALL_NAV keeps all installed Settings routes discoverable in Ctrl K.
    const paletteFor = (modules: string[]) => installedItems(modules, ALL_NAV).filter((item) => item.to.startsWith('/o/$slug/settings')).map((item) => item.to.replace('/o/$slug/', ''));
    // The three merged pages keep their addresses and their names in Ctrl K (they redirect to the page that holds their cards).
    expect(paletteFor(['kernel'])).toEqual(['settings', 'settings/members', 'settings/apps', 'settings/bookings', 'settings/sales', 'settings/notifications', 'settings/security', 'settings/data']);
    expect(paletteFor(['kernel', 'crm'])).toContain('settings/quotes');
  });

  it('still draws ScreenTabs for app tab groups so a phone scrolls them sideways', () => {
    const strip = readFileSync(new URL('../src/components/screen-tabs.tsx', import.meta.url), 'utf8');
    expect(strip).toMatch(/<ul [^>]*className="[^"]*overflow-x-auto/);
    expect(strip).toMatch(/whitespace-nowrap/);
  });
});

describe('a card of Settings sits in one sub-page', () => {
  it('maps every linkable card to a Settings sub-page', () => {
    for (const [id, tab] of Object.entries(CARD_TAB)) expect(SETTINGS_TABS, id).toContain(tab);
    expect(Object.keys(CARD_TAB).toSorted()).toEqual(Object.values(SETTINGS_CARD).toSorted());
  });
});

describe('an old link to the single Settings page', () => {
  it('lands on the tab that holds the card it named', () => {
    expect(legacySettingsTab('#settings-members', {})).toBe('members');
    expect(legacySettingsTab('booking-settings', {})).toBe('sales');
    expect(legacySettingsTab('#booking-event-types', {})).toBe('sales');
    expect(legacySettingsTab('#quote-settings', {})).toBe('sales');
    expect(legacySettingsTab('#notification-settings', {})).toBe('security');
    expect(legacySettingsTab('#daily-brief-mail', {})).toBe('security');
    expect(legacySettingsTab('#sales-process', {})).toBe('sales');
    expect(legacySettingsTab('#bank-account-numbers', {})).toBe('connections');
    expect(legacySettingsTab('#integrations', {})).toBe('connections');
    expect(legacySettingsTab('#chart-of-accounts', {})).toBe('accounting');
    expect(legacySettingsTab('', { invite: 'ke.toan@example.test' })).toBe('members');
  });

  it('stays on the first tab when it names nothing that moved', () => {
    expect(legacySettingsTab('', {})).toBeNull();
    expect(legacySettingsTab('#unknown-card', {})).toBeNull();
    expect(legacySettingsTab('#legal-entities', {})).toBeNull();
    expect(legacySettingsTab('#tax-profile', {})).toBeNull();
  });

  const lands = async (address: string) => {
    const r = createRouter({ routeTree: router.routeTree, history: createMemoryHistory({ initialEntries: [address] }), isServer: false });
    await r.load();
    return `${r.state.location.pathname}${r.state.location.searchStr}${r.state.location.hash ? `#${r.state.location.hash.replace(/^#/, '')}` : ''}`;
  };

  it('is sent there by the router, keeping the fragment and the invited address', async () => {
    session.modules = ['kernel', 'finance', 'social', 'crm', 'meetings'];
    expect(await lands('/o/acme/settings')).toBe('/o/acme/settings');
    expect(await lands('/o/acme/settings#quote-settings')).toBe('/o/acme/settings/sales#quote-settings');
    expect(await lands('/o/acme/settings#booking-event-types')).toBe('/o/acme/settings/sales#booking-event-types');
    expect(await lands('/o/acme/settings#integrations')).toBe('/o/acme/settings/connections#integrations');
    expect(await lands('/o/acme/settings#settings-members')).toBe('/o/acme/settings/members#settings-members');
    expect(await lands('/o/acme/settings?invite=ke.toan%40example.test')).toBe('/o/acme/settings/members?invite=ke.toan%40example.test');
    for (const tab of SETTINGS_TABS) expect(await lands(`/o/acme/${SETTINGS_TAB_PATH[tab]}`)).toBe(`/o/acme/${SETTINGS_TAB_PATH[tab]}`);
  });

  // The preferences left the bell's screen for a card of the security tab (#3592); the daily brief mail's turn-off link, written by the kernel, still opens `notifications?todayMail=off`.
  it('sends the daily brief mail link and the bell to where the preferences are', async () => {
    session.modules = ['kernel'];
    expect(await lands('/o/acme/notifications?todayMail=off')).toBe('/o/acme/settings/security?todayMail=off#daily-brief-mail');
    expect(await lands('/o/acme/notifications')).toBe('/o/acme/notifications');
    // Only `off` is a link the mail writes: any other value stays on the bell's screen.
    expect(await lands('/o/acme/notifications?todayMail=on')).toBe('/o/acme/notifications?todayMail=on');
    expect(await lands('/o/acme/settings#notification-settings')).toBe('/o/acme/settings/security#notification-settings');
    expect(CARD_TAB[SETTINGS_CARD.notifications]).toBe('security');
    expect(CARD_TAB[SETTINGS_CARD.todayMail]).toBe('security');
  });

  // The pages merged in lean nav F9 (#4799) keep their addresses: each lands on the page that holds its cards, with the fragment of the link or of the card it held, and the search, in any org.
  it('sends the addresses of the merged pages to the page that holds their cards, with their fragment and search', async () => {
    // The quote card is crm's: without crm its address, as before, goes to the overview.
    session.modules = ['kernel'];
    expect(await lands('/o/acme/settings/quotes')).toBe('/o/acme/overview');
    for (const modules of [['kernel'], ['kernel', 'finance', 'social', 'crm', 'meetings']]) {
      session.modules = modules;
      if (modules.includes('crm')) expect(await lands('/o/acme/settings/quotes'), modules.join()).toBe('/o/acme/settings/sales#quote-settings');
      expect(await lands('/o/acme/settings/bookings'), modules.join()).toBe('/o/acme/settings/sales#booking-settings');
      expect(await lands('/o/acme/settings/bookings#booking-event-types'), modules.join()).toBe('/o/acme/settings/sales#booking-event-types');
      expect(await lands('/o/acme/settings/notifications'), modules.join()).toBe('/o/acme/settings/security#notification-settings');
      expect(await lands('/o/acme/settings/notifications?todayMail=off#daily-brief-mail'), modules.join()).toBe('/o/acme/settings/security?todayMail=off#daily-brief-mail');
    }
  });

  it('opens the accounting and connections tabs only where their apps run, and Bán hàng in every org', async () => {
    session.modules = ['kernel', 'crm'];
    expect(await lands('/o/acme/settings/accounting')).toBe('/o/acme/overview');
    expect(await lands('/o/acme/settings/connections')).toBe('/o/acme/overview');
    expect(await lands('/o/acme/settings/sales')).toBe('/o/acme/settings/sales');
    expect(await lands('/o/acme/settings/apps')).toBe('/o/acme/settings/apps');
    session.modules = ['kernel', 'finance'];
    expect(await lands('/o/acme/settings/sales')).toBe('/o/acme/settings/sales');
    expect(await lands('/o/acme/settings/accounting')).toBe('/o/acme/settings/accounting');
    session.modules = ['kernel', 'sign'];
    expect(await lands('/o/acme/settings/connections')).toBe('/o/acme/settings/connections');
    expect(await lands('/o/acme/settings#sign-settings')).toBe('/o/acme/settings/connections#sign-settings');
  });
});

// Every `<Link to="/o/$slug/settings...">` of the app, with the card it names, must go to the tab that holds the card; a link that names none goes to a tab of its own choosing.
describe('every link of the app to a card of Settings', () => {
  const src = join(import.meta.dirname, '..', 'src');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : name.endsWith('.tsx') ? [path] : [];
    });
  // The constants a link may pass as its hash, by name.
  const CONSTANTS: Record<string, string> = {
    QUOTE_SETTINGS_ID: SETTINGS_CARD.quoteSettings,
    SALES_PROCESS_ID: SETTINGS_CARD.salesProcess,
    BOOKING_SETTINGS_ID: SETTINGS_CARD.bookingSettings,
    BOOKING_EVENT_TYPES_ID: SETTINGS_CARD.bookingEventTypes,
    NOTIFICATION_SETTINGS_ID: SETTINGS_CARD.notifications,
  };
  const links = files(src)
    .filter((path) => !path.includes(`${join('routes', 'settings')}`))
    .flatMap((path) =>
      [...readFileSync(path, 'utf8').matchAll(/<Link to="\/o\/\$slug\/(settings[a-z/]*)"([^>]*)>/g)].map((m) => {
        const hash = /hash=(?:"([^"]+)"|\{([A-Z_]+)\})/.exec(m[2] as string);
        return { path: path.slice(src.length + 1), to: m[1] as string, hash: hash?.[1] ?? (hash?.[2] ? CONSTANTS[hash[2]] : undefined) };
      }),
    );

  it('finds the links the app has', () => {
    expect(links.length).toBeGreaterThan(10);
    // The cards other screens name: the quotes, the sales process, the booking cards, the integrations, the chart, the bank numbers, the tax profile, the meeting platforms.
    expect(new Set(links.flatMap((l) => (l.hash ? [l.hash] : []))).size).toBeGreaterThanOrEqual(8);
  });

  it('sends a link that names a card to the tab of that card', () => {
    for (const link of links.filter((l) => l.hash)) {
      const tab = CARD_TAB[link.hash as string];
      expect(tab, `${link.path} #${link.hash} names no card`).toBeDefined();
      expect(link.to, `${link.path} #${link.hash}`).toBe(SETTINGS_TAB_PATH[tab as keyof typeof SETTINGS_TAB_PATH]);
    }
  });

  it('has no link left on the first tab for a card that moved', () => {
    for (const link of links.filter((l) => l.to === 'settings')) expect(link.hash === undefined || CARD_TAB[link.hash] === 'org', `${link.path} #${link.hash}`).toBe(true);
  });
});
