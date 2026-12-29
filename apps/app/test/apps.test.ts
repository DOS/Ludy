import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MODULE_SCREENS, type ModuleScreens } from '@ludy/kernel-contract';
import { ADMIN_ITEMS, ALL_NAV, BELL_ITEM, APPS, SETTINGS_ITEMS, TAB_GROUPS, TOP_ITEMS, appOfPath, buildApps, currentMenuItem, installedApps, isSettingsPath, tabGroupOfPath, type ModuleId } from '../src/lib/apps.ts';
import { installedItems, screenInstalled } from '../src/lib/modules.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

describe('apps of the shell (#1528, #3225)', () => {
  it('finds the app of a deep link from its screen', () => {
    // Pending approval is the first tab of Tài chính > Chứng từ (#3225).
    expect(appOfPath('/acme/inbox')).toBe('finance');
    expect(appOfPath('/acme/inbox/0190-abc')).toBe('finance');
    expect(appOfPath('/acme/documents')).toBe('finance');
    expect(appOfPath('/acme/journal')).toBe('finance');
    expect(appOfPath('/acme/journal/opening-balances')).toBe('finance');
    expect(appOfPath('/acme/portal-invoices')).toBe('finance');
    expect(appOfPath('/acme/guide')).toBe('finance');
    // The screens Ctrl K finds that are no menu item still open in their app.
    for (const path of ['marketplace', 'household', 'payment-reminders', 'customers', 'customers/0190-abc', 'ledger', 'fixed-assets']) expect(appOfPath(`/acme/${path}`), path).toBe('finance');
    for (const path of ['tasks', 'tasks/0190-abc', 'projects', 'projects/0190-abc', 'my-work']) expect(appOfPath(`/acme/${path}`), path).toBe('work');
    expect(appOfPath('/acme/calendar')).toBe('calendar');
    expect(appOfPath('/acme/notes')).toBe('notes');
    expect(appOfPath('/acme/meetings')).toBe('meetings');
    expect(appOfPath('/acme/mail')).toBe('mail');
    for (const path of ['apps', 'agents', 'ai-flows', 'ai-usage', 'ai-connections']) expect(appOfPath(`/acme/${path}`), path).toBe('ai');
    expect(appOfPath('/acme/hr/employees')).toBe('hr');
    for (const path of ['sign/envelopes', 'sign/envelopes/0190-abc', 'sign/templates', 'sign/verify', 'sign/settings']) expect(appOfPath(`/acme/${path}`), path).toBe('sign');
    expect(appOfPath('/acme/social')).toBe('marketing');
    expect(appOfPath('/acme/social/channels')).toBe('marketing');
    expect(appOfPath('/acme/social/inbox')).toBe('crm');
    expect(appOfPath('/acme/social/comments')).toBe('crm');
    for (const path of ['help-center', 'bookings', 'deals', 'contacts', 'contacts/import', 'companies']) expect(appOfPath(`/acme/${path}`), path).toBe('crm');
    for (const path of ['reports', 'ads', 'ads/campaigns', 'email', 'social/notifications']) expect(appOfPath(`/acme/${path}`), path).toBe('marketing');
  });

  it('reads a path without regard to case, as the router does', () => {
    expect(appOfPath('/acme/JOURNAL')).toBe('finance');
    expect(appOfPath('/acme/Social/New')).toBe('marketing');
    expect(appOfPath('/acme/Social/Inbox')).toBe('crm');
    expect(tabGroupOfPath('/acme/PAYMENT-REMINDERS')?.menu).toBe('sales-invoices');
  });

  it('puts the overview, the bell, the org own screens and paths outside an org in no app', () => {
    for (const path of ['/acme/overview', '/acme/notifications', '/acme/settings', '/acme/audit', '/acme', '/clients', '/']) {
      expect(appOfPath(path), path).toBeNull();
    }
  });

  it('lists only the apps whose module runs, each opening on its first screen', () => {
    // The kernel alone runs Calendar, Work (the team's tasks) and Ludy AI; the overview, the bell and Settings are not apps.
    expect(installedApps(['kernel']).map((a) => a.id)).toEqual(['calendar', 'work', 'ai']);
    const all = installedApps(['kernel', 'finance', 'social', 'crm']);
    // CRM opens on Inbox when social is on, or Help Center when only crm is on (#13306); Marketing opens on Posts (#8777).
    expect(all.map((a) => a.id)).toEqual(['calendar', 'work', 'finance', 'crm', 'marketing', 'ai']);
    expect(all.find((a) => a.id === 'finance')?.home).toBe('/$slug/accounting');
    expect(all.find((a) => a.id === 'work')?.home).toBe('/$slug/tasks');
    expect(all.find((a) => a.id === 'crm')?.home).toBe('/$slug/social/inbox');
    expect(all.find((a) => a.id === 'marketing')?.home).toBe('/$slug/social');
    expect(installedApps(['kernel', 'crm']).find((a) => a.id === 'crm')?.home).toBe('/$slug/help-center');
  });

  it('puts the apps in the order of the switcher, and the overview, the bell and Settings around them', () => {
    expect(installedApps(['kernel', 'finance', 'social', 'crm', 'hr', 'sign', 'notes', 'meetings', 'projects']).map((a) => a.id)).toEqual(['calendar', 'meetings', 'work', 'notes', 'finance', 'crm', 'marketing', 'hr', 'sign', 'ai']);
    expect(TOP_ITEMS.map((i) => i.to)).toEqual(['/$slug/overview']);
    expect(BELL_ITEM?.to).toBe('/$slug/notifications');
    expect(ADMIN_ITEMS.map((i) => i.to)).toEqual(['/$slug/settings']);
  });

  // The accounting keeps its customers and vendors, with the crm module off and on (#2435): the shell's change touches no finance item.
  it('keeps the finance menu the same with the crm module off and on', () => {
    const menu = (modules: string[]) => installedApps(modules).find((a) => a.id === 'finance')?.groups.map((g) => [g.id, g.items.map((i) => i.to)]);
    const off = menu(['kernel', 'finance']);
    expect(off).toEqual(menu(['kernel', 'finance', 'crm']));
    // Bán hàng (the sales invoices, with the customers as a tab) and Mua hàng (the vendors) are items of the one group since lean nav F2 (#4792).
    expect(off?.find(([id]) => id === 'books')?.[1]).toEqual(expect.arrayContaining(['/$slug/sales-invoices', '/$slug/vendors']));
    // Its links to a customer open the accounting's own screen, which no module but finance gates.
    for (const modules of [['kernel', 'finance'], ['kernel', 'finance', 'crm']]) {
      expect(screenInstalled(modules, '/acme/customers'), modules.join()).toBe(true);
      expect(screenInstalled(modules, '/acme/vendors'), modules.join()).toBe(true);
    }
  });

  // Tài chính is the accounting only: without the finance module its documents item and all its groups are gone, and the kernel's other screens stay.
  it('leaves Tài chính out where finance is off, so no empty app and no dead Chứng từ item', () => {
    expect(installedApps(['kernel']).some((a) => a.id === 'finance')).toBe(false);
    expect(installedItems(['kernel'], ALL_NAV).some((i) => i.label === 'documents')).toBe(false);
    // The pending approvals are still found by Ctrl K, and the overview still links to them.
    expect(installedItems(['kernel'], ALL_NAV).some((i) => String(i.label) === 'inbox')).toBe(true);
  });

  // The reports item (#2435) is the social module's and shows where crm or ads runs alone, so a menu with an item of the social module does not mean
  // Social runs: the shell polls Social's reads (reviews, attention, notifications) only where the module is installed, or they answer not installed.
  it('keeps the reports item for the social module where social is off, so the shell asks the modules and not the menu', () => {
    for (const modules of [['kernel', 'crm'], ['kernel', 'ads']]) {
      const reports = installedItems(modules, ALL_NAV).find((item) => item.label === 'reports');
      expect(reports?.module, modules.join()).toBe('social');
      expect(modules.includes('social'), modules.join()).toBe(false);
    }
    const layout = readFileSync(new URL('../src/routes/org-layout.tsx', import.meta.url), 'utf8');
    expect(layout).not.toMatch(/NAV\.some\(\(n\) => n\.module === 'social'\)/);
    expect(layout).toContain("installedModules().includes('social')");
  });

  it('keeps every screen in the palette, each name once', () => {
    // One entry per name: Ctrl K never lists two screens under the same label. The Chờ duyệt tab shares the address of the Chứng từ item it opens.
    const labels = ALL_NAV.map((item) => item.label);
    expect(new Set(labels).size).toBe(labels.length);
    const entries = ALL_NAV.map((item) => `${item.to} ${item.label}`);
    expect(new Set(entries).size).toBe(entries.length);
    const paths = ALL_NAV.map((item) => item.to);
    expect(paths).toContain('/$slug/settings');
    expect(paths).toContain('/$slug/ledger');
    // Cuộc họp, Sàn and Hộ kinh doanh are found (#3225).
    for (const path of ['meetings', 'marketplace', 'household']) expect(paths, path).toContain(`/$slug/${path}`);
  });

  it('shows no two menu items under one label, in either language', () => {
    for (const messages of [viMessages.nav, enMessages.nav] as const) {
      const shown = APPS.flatMap((a) => a.groups.flatMap((g) => g.items)).map((i) => (messages as unknown as Record<string, string>)[i.label]);
      expect(new Set(shown).size, shown.join(' | ')).toBe(shown.length);
    }
  });

  it('opens each tab group on its first tab, and a tab belongs to one menu item', () => {
    for (const group of TAB_GROUPS) {
      expect(group.tabs[0]?.path, group.menu).toBe(group.menu);
      for (const tab of group.tabs) expect(tabGroupOfPath(`/acme/${tab.path}`)?.menu, tab.path).toBe(group.menu);
      for (const messages of [viMessages.nav, enMessages.nav] as const) for (const tab of group.tabs) expect(messages, tab.label).toHaveProperty(tab.label);
    }
    // A screen under a tab is not a tab itself.
    expect(tabGroupOfPath('/acme/inbox/0190-abc')).toBeNull();
    expect(tabGroupOfPath('/acme/social/new')).toBeNull();
    expect(tabGroupOfPath('/acme/journal/opening-balances')).toBeNull();
    expect(tabGroupOfPath('/acme/customers/0190-abc')).toBeNull();
    expect(tabGroupOfPath('/acme/documents')?.menu).toBe('inbox');
    expect(tabGroupOfPath('/acme/sign/envelopes')).toBeNull();
    expect(tabGroupOfPath('/acme/sign/templates')).toBeNull();
    expect(tabGroupOfPath('/acme/sign/envelopes/0190-abc')).toBeNull();
  });
  // The menu marks an item current by `currentMenuItem`, one answer per screen. Walk every item of every menu (and a screen under it, and every tab) and
  // check the item itself is the one marked: an item whose path is the start of another item's path (Posts `social` and the Inbox `social/inbox`)
  // would show both at once under the router's fuzzy match (the owner saw it on the Engage Inbox).
  it('marks exactly one menu item current for every screen of the menus', () => {
    const entries = [...TOP_ITEMS, ...APPS.flatMap((a) => a.groups.flatMap((g) => g.items)), ...(BELL_ITEM ? [BELL_ITEM] : []), ...ADMIN_ITEMS];
    const screenOf = (to: string) => to.slice('/$slug/'.length);
    // The old rule, kept here to show the walk would catch it: an item is current when its path is the whole path or the start of it, whole segments.
    const fuzzy = (to: string, path: string) => path === screenOf(to) || path.startsWith(`${screenOf(to)}/`);
    const tabMenus = new Set(TAB_GROUPS.map((g) => g.menu));
    let overlaps = 0;
    for (const entry of entries) {
      const screen = screenOf(entry.to);
      for (const path of [screen, `${screen}/0190-abc`, `${screen.toUpperCase()}/`]) {
        // The menu item whose tab this screen is (a tab path belongs to its group's item alone, #3225).
        const owner = tabGroupOfPath(`/acme/${path}`)?.menu ?? screen;
        const current = entries.filter((e) => currentMenuItem(`/acme/${path}`) === e.to);
        expect(current.map((e) => e.to), path).toEqual([`/$slug/${owner}`]);
        if (entries.filter((e) => fuzzy(e.to, path.toLowerCase().replace(/\/$/, ''))).length > 1) overlaps += 1;
      }
    }
    // The Engage menu is the known case: the fuzzy rule alone would light two items there.
    expect(overlaps).toBeGreaterThan(0);
    for (const menu of tabMenus) expect(entries.some((e) => screenOf(e.to) === menu), menu).toBe(true);
    expect(currentMenuItem('/acme/social/inbox')).toBe('/$slug/social/inbox');
    expect(currentMenuItem('/acme/social/inbox/')).toBe('/$slug/social/inbox');
    expect(currentMenuItem('/acme/social')).toBe('/$slug/social');
    expect(currentMenuItem('/acme/social/new')).toBe('/$slug/social');
    // The post updates are the second tab of Bài đăng (lean nav F5, #4795): the item stays current on it.
    expect(currentMenuItem('/acme/social/notifications')).toBe('/$slug/social');
    expect(currentMenuItem('/acme/documents')).toBe('/$slug/inbox');
    expect(currentMenuItem('/acme/sign/templates')).toBe('/$slug/sign/templates');
    expect(currentMenuItem('/acme/sign/verify')).toBe('/$slug/sign/verify');
    expect(currentMenuItem('/acme/sign/settings')).toBe('/$slug/sign/settings');
    expect(currentMenuItem('/acme/nowhere')).toBeNull();
    expect(currentMenuItem('/clients')).toBeNull();

    // Settings sub-pages each light only themselves (never both `settings` and `settings/members`).
    for (const item of SETTINGS_ITEMS) {
      const path = screenOf(item.to);
      expect(isSettingsPath(`/acme/${path}`), path).toBe(true);
      expect(currentMenuItem(`/acme/${path}`), path).toBe(item.to);
      expect(currentMenuItem(`/acme/${path.toUpperCase()}/`), path).toBe(item.to);
    }
    expect(isSettingsPath('/acme/overview')).toBe(false);
    expect(isSettingsPath('/acme/notifications')).toBe(false);
    expect(isSettingsPath('/acme/audit')).toBe(true);
    expect(isSettingsPath('/acme/settings-other')).toBe(false);
  });
  // The "Thêm" group (#4790, #4797): `more: true` on a nav declaration moves the item to the app's last group.
  it('moves a flagged item to a last "Thêm" group of its app, in the manifests\' order, and adds none where nothing is flagged', () => {
    expect(APPS.every((app) => app.groups.every((g) => g.id !== 'more' || app.groups.at(-1) === g))).toBe(true);
    const signReal = APPS.find((a) => a.id === 'sign');
    expect(signReal?.groups.map((g) => [g.id, g.items.map((i) => i.to)])).toEqual([
      ['sign', ['/$slug/sign/envelopes', '/$slug/sign/templates', '/$slug/sign/verify', '/$slug/sign/settings']],
    ]);
    const flagged = (flags: readonly string[]): Array<[ModuleId, ModuleScreens]> =>
      (Object.entries(MODULE_SCREENS) as Array<[ModuleId, ModuleScreens]>).map(([id, screens]) => [
        id,
        {
          ...screens,
          nav: screens.nav.map((nav) => {
            const { more: _, ...rest } = nav as { more?: true } & typeof nav;
            return flags.includes(nav.path) ? { ...rest, more: true as const } : rest;
          }),
        },
      ]);
    const none = buildApps(flagged([]));
    expect(none.flatMap((a) => a.groups.map((g) => g.id))).not.toContain('more');
    // Only Tài chính flags items for real (lean nav F2, #13301); the apps no manifest flags are the same with or without the flags.
    expect(none.filter((a) => a.id !== 'finance').map((a) => [a.id, a.groups.map((g) => [g.id, g.items.map((i) => i.to)])])).toEqual(
      APPS.filter((a) => a.id !== 'finance').map((a) => [a.id, a.groups.map((g) => [g.id, g.items.map((i) => i.to)])]),
    );
    // Two items of Tài chính flagged: they leave the group for the last one, in the order ITEM_ORDER gives (the VAT screen before the journal).
    const finance = buildApps(flagged(['vat', 'journal'])).find((a) => a.id === 'finance');
    expect(finance?.groups.map((g) => g.id)).toEqual(['books', 'more']);
    expect(finance?.groups.at(-1)?.items.map((i) => i.to)).toEqual(['/$slug/vat', '/$slug/journal']);
    // An app whose items are all flagged keeps just the one group, and still opens on a screen.
    const sign = buildApps(flagged(['sign/envelopes', 'sign/templates', 'sign/verify', 'sign/settings'])).find((a) => a.id === 'sign');
    expect(sign?.groups.map((g) => g.id)).toEqual(['more']);
    // The flagged item carries the flag and the module filter is untouched: the apps still list only what the modules run.
    expect(buildApps(flagged(['vat'])).find((a) => a.id === 'finance')?.groups.at(-1)?.items[0]).toMatchObject({ label: 'tax', module: 'finance', more: true });
  });
});
