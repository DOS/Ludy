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
      expect(tabGroupOfPath(`/acme/${path}`), path).toBeNull();
    }
  });

  it('has the ten sub-pages in Personal and Organization order (#14097), with Organization on settings', () => {
    expect(SETTINGS_ITEMS.map((item) => item.to.slice('/$slug/'.length))).toEqual(SETTINGS_TABS.map((tab) => SETTINGS_TAB_PATH[tab]));
    expect(SETTINGS_ITEMS.find((item) => item.label === 'org')?.to).toBe('/$slug/settings');
    expect(SETTINGS_ITEMS.map((item) => item.label)).toEqual([
      'settingsGeneral',
      'settingsNotifications',
      'settingsSecurity',
      'settingsAbout',
      'org',
      'settingsMembers',
      'settingsSales',
      'settingsAccounting',
      'settingsConnections',
      'settingsData',
    ]);
  });

  it('names every sub-page in both languages, with the words of the issue', () => {
    expect(SETTINGS_ITEMS.map((item) => viMessages.nav[item.label])).toEqual([
      'Chung & Giao diện',
      'Thông báo',
      'Bảo mật & Thiết bị',
      'Phím tắt & Giới thiệu',
      'Tổ chức',
      'Thành viên & quyền',
      'Bán hàng',
      'Kế toán & thuế',
      'Kết nối',
      'Dữ liệu & quyền riêng tư',
    ]);
    expect(SETTINGS_ITEMS.map((item) => en.nav[item.label])).toEqual([
      'General & Appearance',
      'Notifications',
      'Security & Devices',
      'Shortcuts & About',
      'Organization',
      'Members & roles',
      'Sales',
      'Accounting & tax',
      'Connections',
      'Data & privacy',
    ]);
  });

  it('gives each sub-page its own address, marks Settings on the rail, and highlights only that sub-page in the menu', () => {
    for (const tab of SETTINGS_TABS) {
      const path = SETTINGS_TAB_PATH[tab];
      expect(isSettingsPath(`/acme/${path}`), path).toBe(true);
      expect(currentMenuItem(`/acme/${path}`), path).toBe(`/$slug/${path}`);
      expect(SETTINGS_TAB_TO[tab]).toBe(`/$slug/${path}`);
      expect(MODULE_SCREENS.kernel.routes.map((route) => route.path), path).toContain(path);
    }
  });

  it('shows the accounting sub-page only where finance runs and removes duplicate settings/apps from sidebar', () => {
    const itemsFor = (modules: string[]) => installedItems(modules, SETTINGS_ITEMS).map((item) => item.to.replace('/$slug/', ''));
    expect(itemsFor(['kernel'])).toEqual([
      'settings/general',
      'settings/notifications',
      'settings/security',
      'settings/about',
      'settings',
      'settings/members',
      'settings/sales',
      'settings/connections',
      'settings/data',
    ]);
    expect(itemsFor(['kernel', 'crm'])).toContain('settings/sales');
    expect(itemsFor(['kernel', 'finance'])).toContain('settings/sales');
    expect(itemsFor(['kernel', 'finance'])).toContain('settings/accounting');
    expect(itemsFor(['kernel', 'finance'])).toContain('settings/connections');
    expect(itemsFor(['kernel', 'sign'])).toContain('settings/connections');
    expect(itemsFor(['kernel', 'sign'])).not.toContain('settings/accounting');
    expect(itemsFor(['kernel', 'meetings'])).toContain('settings/connections');
    expect(itemsFor(['kernel', 'meetings'])).not.toContain('settings/accounting');
    // ALL_NAV keeps all installed Settings routes discoverable in Ctrl K.
    const paletteFor = (modules: string[]) => installedItems(modules, ALL_NAV).filter((item) => item.to.startsWith('/$slug/settings')).map((item) => item.to.replace('/$slug/', ''));
    expect(paletteFor(['kernel'])).toEqual([
      'settings',
      'settings/general',
      'settings/members',
      'settings/apps',
      'settings/bookings',
      'settings/sales',
      'settings/connections',
      'settings/integrations',
      'settings/notifications',
      'settings/security',
      'settings/about',
      'settings/data',
    ]);
    expect(paletteFor(['kernel', 'crm'])).toContain('settings/quotes');
  });

  it('retires horizontal ScreenTabs from OrgLayout while keeping TAB_GROUPS for deep-link active state (#7972)', () => {
    const layout = readFileSync(new URL('../src/routes/org-layout.tsx', import.meta.url), 'utf8');
    expect(layout).not.toContain('ScreenTabs');
    expect(TAB_GROUPS).toHaveLength(11);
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
    expect(legacySettingsTab('#notification-settings', {})).toBe('notifications');
    expect(legacySettingsTab('#daily-brief-mail', {})).toBe('notifications');
    expect(legacySettingsTab('#profile-avatar', {})).toBe('general');
    expect(legacySettingsTab('#conversation-retention', {})).toBe('data');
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
    expect(await lands('/acme/settings')).toBe('/acme/settings');
    expect(await lands('/acme/settings#quote-settings')).toBe('/acme/settings/sales#quote-settings');
    expect(await lands('/acme/settings#booking-event-types')).toBe('/acme/settings/sales#booking-event-types');
    expect(await lands('/acme/settings#integrations')).toBe('/acme/settings/connections#integrations');
    expect(await lands('/acme/settings#settings-members')).toBe('/acme/settings/members#settings-members');
    expect(await lands('/acme/settings?invite=ke.toan%40example.test')).toBe('/acme/settings/members?invite=ke.toan%40example.test');
    for (const tab of SETTINGS_TABS) expect(await lands(`/acme/${SETTINGS_TAB_PATH[tab]}`)).toBe(`/acme/${SETTINGS_TAB_PATH[tab]}`);
  });

  // The preferences live on settings/notifications (#14097); the daily brief mail's turn-off link opens `notifications?todayMail=off`.
  it('sends the daily brief mail link and legacy security anchors to their dedicated Personal tabs', async () => {
    session.modules = ['kernel'];
    expect(await lands('/acme/notifications?todayMail=off')).toBe('/acme/settings/notifications?todayMail=off#daily-brief-mail');
    expect(await lands('/acme/notifications')).toBe('/acme/notifications');
    // Only `off` is a link the mail writes: any other value stays on the bell's screen.
    expect(await lands('/acme/notifications?todayMail=on')).toBe('/acme/notifications?todayMail=on');
    expect(await lands('/acme/settings#notification-settings')).toBe('/acme/settings/notifications#notification-settings');
    expect(await lands('/acme/settings/security#notification-settings')).toBe('/acme/settings/notifications#notification-settings');
    expect(await lands('/acme/settings/security?todayMail=off#daily-brief-mail')).toBe('/acme/settings/notifications?todayMail=off#daily-brief-mail');
    expect(await lands('/acme/settings/security#profile-avatar')).toBe('/acme/settings/general#profile-avatar');
    expect(CARD_TAB[SETTINGS_CARD.notifications]).toBe('notifications');
    expect(CARD_TAB[SETTINGS_CARD.todayMail]).toBe('notifications');
    expect(CARD_TAB[SETTINGS_CARD.profileAvatar]).toBe('general');
  });

  // The pages merged in lean nav F9 (#4799) keep their addresses: each lands on the page that holds its cards, with the fragment of the link or of the card it held, and the search, in any org.
  it('sends the addresses of the merged pages to the page that holds their cards, with their fragment and search', async () => {
    // The quote card is crm's: without crm its address goes to the Vy home (#10889).
    session.modules = ['kernel'];
    expect(await lands('/acme/settings/quotes')).toBe('/acme/vy');
    for (const modules of [['kernel'], ['kernel', 'finance', 'social', 'crm', 'meetings']]) {
      session.modules = modules;
      if (modules.includes('crm')) expect(await lands('/acme/settings/quotes'), modules.join()).toBe('/acme/settings/sales#quote-settings');
      expect(await lands('/acme/settings/bookings'), modules.join()).toBe('/acme/settings/sales#booking-settings');
      expect(await lands('/acme/settings/bookings#booking-event-types'), modules.join()).toBe('/acme/settings/sales#booking-event-types');
      expect(await lands('/acme/settings/notifications'), modules.join()).toBe('/acme/settings/notifications');
      expect(await lands('/acme/settings/notifications?todayMail=off#daily-brief-mail'), modules.join()).toBe('/acme/settings/notifications?todayMail=off#daily-brief-mail');
    }
  });

  it('opens the accounting tab only where finance runs, and redirects settings/apps to /apps?manage=1', async () => {
    session.modules = ['kernel', 'crm'];
    expect(await lands('/acme/settings/accounting')).toBe('/acme/vy');
    expect(await lands('/acme/settings/connections')).toBe('/acme/settings/connections');
    expect(await lands('/acme/settings/integrations')).toBe('/acme/settings/integrations');
    expect(await lands('/acme/settings/sales')).toBe('/acme/settings/sales');
    expect(await lands('/acme/settings/apps')).toBe('/acme/apps?manage=1');
    expect(await lands('/acme/apps?manage=1')).toBe('/acme/apps?manage=1');
    session.modules = ['kernel', 'meetings'];
    expect(await lands('/acme/meetings?settings=1')).toBe('/acme/meetings?settings=1');
    session.modules = ['kernel', 'finance'];
    expect(await lands('/acme/settings/sales')).toBe('/acme/settings/sales');
    expect(await lands('/acme/settings/accounting')).toBe('/acme/settings/accounting');
    session.modules = ['kernel', 'sign'];
    expect(await lands('/acme/settings/connections')).toBe('/acme/settings/connections');
    expect(await lands('/acme/settings#sign-settings')).toBe('/acme/settings/connections#sign-settings');
  });
});

// Every `<Link to="/$slug/settings...">` of the app, with the card it names, must go to the tab that holds the card; a link that names none goes to a tab of its own choosing.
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
      [...readFileSync(path, 'utf8').matchAll(/<Link to="\/\$slug\/(settings[a-z/]*)"([^>]*)>/g)].map((m) => {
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
