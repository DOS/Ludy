// The modules' screens against the app's router (plan §5.2 `routes` and `nav`, ADR-0031 §3, #1652): every route under
// /$slug belongs to exactly one module's manifest and every declared screen is a route, every menu item is a screen
// of its own module with its label in Vietnamese and English, and a screen of a module the deployment leaves out
// redirects to the overview, whichever module it is.
import { readFileSync } from 'node:fs';
import { APP_IDS, MODULE_CATALOG, MODULE_IDS, MODULE_SCREENS, isKnownModule, type ModuleScreens } from '@ludy/kernel-contract';
import { createMemoryHistory, createRouter, isNotFound } from '@tanstack/react-router';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { ADMIN_ITEMS, ALL_NAV, APP_ORDER, APPS, BELL_ITEM, GROUP_ORDER, SETTINGS_ITEMS, TOP_ITEMS, appOfPath, buildApps, installedApps, isHeadedGroup, visibleApps, type App, type AppId, type ModuleId } from '../src/lib/apps.ts';
import { moduleOfOutsideRoute, moduleOfPath, outsideInstalled, screenInstalled } from '../src/lib/modules.ts';

// What the org route's guard reads: a signed-in session and the modules of /api/config, set per test.
const session = vi.hoisted(() => ({ modules: ['kernel'] as string[], token: 'token' as string | null }));
vi.mock('../src/lib/auth.ts', async (original) => ({
  ...(await original<typeof import('../src/lib/auth.ts')>()),
  accessToken: async () => session.token,
  needsSecondFactor: async () => false,
  getConfig: () => ({ modules: session.modules }),
}));

type Router = (typeof import('../src/router.tsx'))['router'];
let router: Router;

// The router's modules read window and storage when they load; the unit tests run in Node.
beforeAll(async () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
  vi.stubGlobal('window', { location: { origin: 'http://localhost', hash: '', pathname: '/', search: '' }, addEventListener() {}, removeEventListener() {}, localStorage: storage, sessionStorage: storage });
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  ({ router } = await import('../src/router.tsx'));
}, 30_000);

const MODULES = Object.entries(MODULE_SCREENS) as Array<[string, ModuleScreens]>;

// The paths under /$slug of the router's routes ('/$slug/social/' and its layout '/$slug/social' are one screen;
// the org's index only redirects).
function routerScreens(fullPaths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const full of fullPaths) {
    const path = full.replace(/\/+$/, '');
    if (path.startsWith('/$slug/')) out.add(path.slice('/$slug/'.length));
  }
  return [...out].sort();
}

// What differs between the router's screens and the manifests' routes, one line each.
function screenProblems(screens: readonly string[], modules: ReadonlyArray<readonly [string, ModuleScreens]>): string[] {
  const problems: string[] = [];
  const owners = new Map<string, string[]>();
  for (const [module, { routes }] of modules) for (const route of routes) owners.set(route.path, [...(owners.get(route.path) ?? []), module]);
  for (const path of screens) {
    const by = owners.get(path) ?? [];
    if (by.length === 0) problems.push(`route /$slug/${path} has no manifest entry: add it to the routes of its module in packages/kernel-contract/src/screens.ts`);
    if (by.length > 1) problems.push(`route /$slug/${path} is declared by ${by.join(' and ')}`);
  }
  for (const [path, by] of owners) if (!screens.includes(path)) problems.push(`${by.join(', ')} declares /$slug/${path}, which the router does not have`);
  return problems;
}

// The router's routes outside /$slug, as it writes them ('/' for the landing redirect).
function outsideRoutes(r: Router): string[] {
  const out = new Set<string>();
  for (const [id, route] of Object.entries(r.routesById)) {
    if (id === '__root__') continue;
    const path = route.fullPath === '/' ? '/' : route.fullPath.replace(/\/+$/, '');
    if (path !== '/$slug' && !path.startsWith('/$slug/')) out.add(path);
  }
  return [...out].sort();
}

// What differs between the router's routes outside /$slug and the manifests' `outside`, one line each (#1660).
function outsideProblems(routes: readonly string[], modules: ReadonlyArray<readonly [string, ModuleScreens]>): string[] {
  const problems: string[] = [];
  const owners = new Map<string, string[]>();
  for (const [module, { outside }] of modules) for (const route of outside ?? []) owners.set(route.path, [...(owners.get(route.path) ?? []), module]);
  for (const path of routes) {
    const by = owners.get(path) ?? [];
    if (by.length === 0) problems.push(`route ${path} has no manifest entry: add it to the outside routes of its module in packages/kernel-contract/src/screens.ts`);
    if (by.length > 1) problems.push(`route ${path} is declared by ${by.join(' and ')}`);
  }
  for (const [path, by] of owners) if (!routes.includes(path)) problems.push(`${by.join(', ')} declares ${path}, which the router does not have`);
  return problems;
}

describe('module screens against the router (#1652)', () => {
  it('declares every route outside /$slug in exactly one module (#1660)', () => {
    const routes = outsideRoutes(router);
    expect(routes).toEqual([
      '/',
      '/-/b/$org/$type',
      '/-/balance-confirm',
      '/-/customer',
      '/-/doc-upload',
      '/-/extension/connect',
      '/-/feedback',
      '/-/gift',
      '/-/help/$orgSlug',
      '/-/help/$orgSlug/$articleSlug',
      '/-/intake',
      '/-/intake/$token',
      '/-/interview',
      '/-/invite',
      '/-/minutes',
      '/-/note',
      '/-/note/$token',
      '/-/order',
      '/-/portal',
      '/-/portal/$token',
      '/-/preboard',
      '/-/quote',
      '/-/report',
      '/-/review',
      '/-/roadmap/$orgSlug/$boardSlug',
      '/-/share',
      '/-/sign',
      '/-/sign/d',
      '/-/sign/p/$orgSlug',
      '/-/sign/verify',
      '/-/wiki',
      '/-/wiki/$token',
      '/-/work-order',
      '/bank-feed/oauth/$provider/callback',
      '/calendar/oauth/$provider/callback',
      '/careers/$orgSlug',
      '/channels/oauth/$provider/callback',
      '/clients',
      '/connect',
      '/connect/done',
      '/crm/mailbox/oauth/$provider/callback',
      '/kiosk',
      '/login',
      '/mail/oauth/$provider/callback',
      '/marketplace/oauth/$provider/callback',
      '/meetings/oauth/$provider/callback',
      '/mfa',
      '/o/$slug',
      '/o/$slug/$',
      '/oauth/interaction/$uid',
      '/onboarding',
      '/reset-password',
    ]);
    expect(outsideProblems(routes, MODULES)).toEqual([]);
    expect(outsideProblems([...routes, '/-/unlisted'], MODULES)).toEqual([
      'route /-/unlisted has no manifest entry: add it to the outside routes of its module in packages/kernel-contract/src/screens.ts',
    ]);
    expect(Object.fromEntries(routes.map((r) => [r, moduleOfOutsideRoute(r)]))).toMatchObject({
      '/-/share': 'social',
      '/channels/oauth/$provider/callback': 'social',
      '/-/review': 'social',
      '/-/report': 'social',
      '/-/b/$org/$type': 'crm',
      '/-/balance-confirm': 'finance',
      '/-/doc-upload': 'finance',
      '/-/quote': 'crm',
      '/-/order': 'crm',
      '/-/customer': 'crm',
      '/-/feedback': 'crm',
      '/-/gift': 'crm',
      '/-/help/$orgSlug': 'crm',
      '/-/help/$orgSlug/$articleSlug': 'crm',
      '/crm/mailbox/oauth/$provider/callback': 'crm',
      '/mail/oauth/$provider/callback': 'mail',
      '/-/minutes': 'meetings',
      '/-/intake': 'projects',
      '/-/intake/$token': 'projects',
      '/-/note': 'notes',
      '/-/note/$token': 'notes',
      '/-/wiki': 'notes',
      '/-/wiki/$token': 'notes',
      '/-/portal': 'projects',
      '/-/portal/$token': 'projects',
      '/-/work-order': 'projects',
      '/-/interview': 'hr',
      '/careers/$orgSlug': 'hr',
      '/login': 'kernel',
    });
  });

  it('declares every /$slug route in exactly one module', () => {
    const screens = routerScreens(Object.values(router.routesById).map((r) => r.fullPath));
    expect(screens.length).toBeGreaterThan(30);
    expect(screenProblems(screens, MODULES)).toEqual([]);
  });

  it('fails on a planted route without its manifest line, one declared twice, or a declared screen with no route', () => {
    const screens = routerScreens([...Object.values(router.routesById).map((r) => r.fullPath), '/$slug/invoices']);
    expect(screenProblems(screens, MODULES)).toEqual([
      'route /$slug/invoices has no manifest entry: add it to the routes of its module in packages/kernel-contract/src/screens.ts',
    ]);
    const twice = [...MODULES, ['crm2', { routes: [{ path: 'bookings' }, { path: 'no-such-screen' }], nav: [] }] as const];
    expect(screenProblems(routerScreens(Object.values(router.routesById).map((r) => r.fullPath)), twice)).toEqual([
      'route /$slug/bookings is declared by crm and crm2',
      'crm2 declares /$slug/no-such-screen, which the router does not have',
    ]);
  });

  it('puts each menu item on a screen of its own module, once, with its label in Vietnamese and English', () => {
    const seen = new Set<string>();
    for (const [module, { routes, nav }] of MODULES) {
      for (const item of nav) {
        expect(routes.map((r) => r.path), `${module} menu item ${item.path}`).toContain(item.path);
        expect(seen.has(item.path), item.path).toBe(false);
        seen.add(item.path);
        expect(viMessages.nav, `vi nav.${item.label}`).toHaveProperty(item.label);
        expect(en.nav, `en nav.${item.label}`).toHaveProperty(item.label);
      }
      for (const route of routes) if (route.app !== undefined) expect(APPS.map((a) => a.id), `${module} ${route.path}`).toContain(route.app);
    }
    for (const app of APPS) {
      for (const messages of [viMessages.nav, en.nav]) {
        expect(messages.apps, `nav.apps.${app.id}`).toHaveProperty(app.id);
        expect(messages.appNames, `nav.appNames.${app.id}`).toHaveProperty(app.id);
      }
      // A group carries a heading in the menu, in both languages, unless it is the app's first (the app's name says what it holds) or the
      // reports item of the Engage app (#2435), which is one item and has no group name of its own.
      for (const [index, group] of app.groups.entries()) {
        if (isHeadedGroup(group.id)) {
          expect(viMessages.nav.groups, `vi nav.groups.${group.id}`).toHaveProperty(group.id);
          expect(en.nav.groups, `en nav.groups.${group.id}`).toHaveProperty(group.id);
        } else {
          expect(index === 0, `group ${group.id} of ${app.id}`).toBe(true);
        }
      }
      // An app whose modules do not give the order of its groups names it, and names every group it has.
      const order = GROUP_ORDER[app.id];
      if (order) expect(app.groups.filter((g) => g.id !== 'more').map((g) => g.id), `order of the groups of ${app.id}`).toEqual(order);
      // The "Thêm" group (#4790), when an item is flagged `more`, is the app's last and holds exactly the flagged items.
      const moreGroups = app.groups.filter((g) => g.id === 'more');
      expect(moreGroups.length <= 1 && (moreGroups.length === 0 || app.groups.at(-1)?.id === 'more'), `the "Thêm" group of ${app.id} is last`).toBe(true);
      for (const group of app.groups) expect(group.items.every((entry) => Boolean(entry.more) === (group.id === 'more')), `${app.id}/${group.id} holds flagged items only in "Thêm"`).toBe(true);
    }
  });

  it('keeps APP_IDS, MODULE_IDS, and bilingual App/Module labels in sync without legacy Social naming', () => {
    expect(APP_ORDER).toEqual(APP_IDS);
    for (const appId of APP_IDS) {
      for (const messages of [viMessages.nav, en.nav]) {
        expect(messages.apps, `nav.apps.${appId}`).toHaveProperty(appId);
        expect(messages.appNames, `nav.appNames.${appId}`).toHaveProperty(appId);
      }
    }
    for (const moduleId of MODULE_IDS) {
      expect(isKnownModule(moduleId)).toBe(true);
      const catalogEntry = MODULE_CATALOG[moduleId];
      if (catalogEntry.switchable) {
        const screens = MODULE_SCREENS[moduleId];
        for (const navItem of screens.nav ?? []) {
          // The `social` module's primary App is Marketing, while its multichannel customer Inbox (`social/inbox`) lives in CRM (#8777).
          const expectedApp = moduleId === 'social' && navItem.path === 'social/inbox' ? 'crm' : catalogEntry.app;
          expect(navItem.app, `MODULE_SCREENS.${moduleId}.nav app vs MODULE_CATALOG`).toBe(expectedApp);
        }
      }
      for (const [lang, messages] of [['vi', viMessages], ['en', en]] as const) {
        expect(messages.modules, `${lang}.modules.${moduleId}`).toHaveProperty(moduleId);
        const label = messages.modules[moduleId];
        expect(label.trim().length, `${lang}.modules.${moduleId} non-empty`).toBeGreaterThan(0);
        expect(label, `${lang}.modules.${moduleId} must not be Social`).not.toBe('Social');
      }
    }
  });

  // The five apps of the switcher (#3225, owner decision 2026-11-14): Cộng tác, Tài chính, Engage, Nhân sự, Ludy AI. Chờ duyệt is the first tab of the Chứng từ item
  // (path `inbox`); the other tabs (Tất cả chứng từ, Nhắc thu nợ, Sàn, Tờ khai hộ, Mẫu ngân hàng, Cập nhật bài đăng, Chiến dịch) are no menu item.
  it('keeps the menus users know, in their order', () => {
    expect(APPS.map((a) => [a.id, a.groups.map((g) => [g.id, g.items.map((i) => i.to.slice('/$slug/'.length))])])).toEqual([
      // Messenger promoted to top-level App Rail item (#10087).
      ['messenger', [['messenger', ['messenger']]]],
      // Collaboration split (#13691): Mail, Calendar, Meetings, Work, Notes.
      ['mail', [['mail', ['mail']]]],
      ['calendar', [['calendar', ['calendar']]]],
      ['meetings', [['meetings', ['meetings']]]],
      ['work', [['work', ['tasks', 'projects']]]],
      ['notes', [['notes', ['notes']]]],
      [
        'finance',
        // Lean nav F2 (#4792): one group of the money jobs (Bán hàng opens the sales invoices, with the customers and the payment reminders as tabs; Mua hàng is the vendors), and Hàng hóa and Sổ sách
        // (the journal, with the ledger and the fixed assets as tabs) in "Thêm"; the vouchers are the third tab of Chứng từ (F3, #4793).
        [
          ['books', ['accounting', 'inbox', 'sales-invoices', 'vendors', 'bank', 'vat']],
          ['more', ['stock', 'journal']],
        ],
      ],
      // CRM (#8777, #13306): Hộp thư (social/inbox, help-center) + CRM (contacts, deals, bookings).
      [
        'crm',
        [
          ['inbox', ['social/inbox', 'help-center']],
          ['crm', ['contacts', 'deals', 'bookings']],
        ],
      ],
      // Marketing (#8777): Marketing (social, ads, email) + Báo cáo (reports).
      [
        'marketing',
        [
          ['marketing', ['social', 'ads', 'email']],
          ['reports', ['reports']],
        ],
      ],
      // The HR app (#2530, #4300, #4447, #13301): 5 flat items for managers (employees, attendance, payroll, recruiting, hrMy), no 1-item "Thêm" fold.
      ['hr', [['people', ['hr/employees', 'hr/attendance', 'hr/payroll', 'hr/recruiting', 'hr/my']]]],
      // The eSign app (#3325, #3526, #3554, #7216): all 4 primary screens in the left sidebar.
      ['sign', [['sign', ['sign/envelopes', 'sign/templates', 'sign/verify', 'sign/settings']]]],
      // The Analytics app (#9060, D-1): opt-in per-org analytics workspace.
      ['analytics', [['analytics', ['analytics']]]],
      // Unified Apps & AI Hub (#3225, #7771, #13388, #13542): apps catalog, AI coworkers, Flows, budgets for managers, AI connections when MCP is enabled.
      ['ai', [['ai', ['apps', 'agents', 'ai-flows', 'ai-usage', 'ai-connections']]]],
    ]);
    expect(TOP_ITEMS.map((i) => [i.to, i.label])).toEqual([['/$slug/overview', 'overview']]);
    expect(BELL_ITEM && [BELL_ITEM.to, BELL_ITEM.label]).toEqual(['/$slug/notifications', 'alerts']);
    expect(ADMIN_ITEMS.map((i) => [i.to, i.label])).toEqual([['/$slug/settings', 'settings']]);
    expect(ALL_NAV.map((i) => i.label)).toEqual([
      'overview', 'messenger', 'mail', 'calendar', 'meetings', 'tasks', 'projects', 'notes', 'accountingOverview', 'documents', 'salesInvoices', 'vendors', 'bank', 'tax', 'stock', 'journal', 'socialInbox', 'helpCenter', 'contacts', 'deals', 'bookings', 'social', 'ads', 'email', 'reports', 'employees', 'hrAttendance', 'payroll', 'recruiting', 'hrMy', 'signEnvelopes', 'signTemplates', 'signVerify', 'signSettings', 'analytics', 'appsHub', 'agents', 'aiFlows', 'aiUsage', 'aiConnections', 'alerts', 'settings', 'inbox', 'settingsGeneral', 'settingsMembers', 'settingsApps', 'settingsBookings', 'settingsSales', 'settingsQuotes', 'settingsAccounting', 'settingsConnections', 'settingsIntegrations', 'settingsNotifications', 'settingsSecurity', 'settingsAbout', 'settingsData', 'monthEndHub', 'financeReports', 'riskControl', 'form01Tndn', 'fct', 'taxCalendarHub', 'staffAdvances', 'voucherRecovery', 'financeCosting', 'documentsAll', 'vouchers', 'recurringSalesInvoices', 'household', 'marketplace', 'fixedAssets', 'budgets', 'ledger', 'portalList', 'customers', 'paymentReminders', 'declarations', 'bankTemplates', 'socialChannels', 'socialSnippets', 'socialLabels', 'socialIdeas', 'socialFeeds', 'socialListening', 'socialBio', 'socialLandingPages', 'socialQrStudio', 'socialCampaigns', 'socialNotifications', 'adsCampaigns', 'quotes', 'salesOrders', 'orderReturns', 'giftCards', 'affiliates', 'feedback', 'companies', 'myWork',
    ]);
  });

  it('sets HR home to /$slug/hr/my for members and hides HR from viewers (#4300)', () => {
    const base = installedApps(['kernel', 'hr']);
    const forManager = visibleApps(base, { manager: true, hrMember: true, showAiConnections: true });
    const hrManager = forManager.find((a) => a.id === 'hr');
    expect(hrManager?.home).toBe('/$slug/hr/employees');
    // Nav & Shell v2 Slice 2 (#13301): 5 flat HRM items for managers, no "Thêm" fold.
    expect(hrManager?.groups).toHaveLength(1);
    expect(hrManager?.groups[0]?.items.map((i) => i.to)).toEqual(['/$slug/hr/employees', '/$slug/hr/attendance', '/$slug/hr/payroll', '/$slug/hr/recruiting', '/$slug/hr/my']);

    const forMember = visibleApps(base, { manager: false, hrMember: true, showAiConnections: false });
    const hrMember = forMember.find((a) => a.id === 'hr');
    expect(hrMember?.home).toBe('/$slug/hr/my');
    expect(hrMember?.groups).toHaveLength(1);
    expect(hrMember?.groups[0]?.items.map((i) => i.to)).toEqual(['/$slug/hr/my']);

    const aiMember = forMember.find((a) => a.id === 'ai');
    expect(aiMember?.home).toBe('/$slug/apps');
    expect(aiMember?.groups[0]?.items.map((i) => i.to)).toEqual(['/$slug/apps', '/$slug/agents', '/$slug/ai-flows']);

    const forViewer = visibleApps(base, { manager: false, hrMember: false, showAiConnections: false });
    expect(forViewer.find((a) => a.id === 'hr')).toBeUndefined();
  });
});

describe('a module turned off (ADR-0031 §3, #1652)', () => {
  // A concrete address of each declared screen of a module.
  const addresses = (module: keyof typeof MODULE_SCREENS) => MODULE_SCREENS[module].routes.map((r) => `/acme/${r.path.replaceAll(/\$[a-z]+/gi, '0190-abc')}`);

  it('finds the module of every screen, a parameter matching any one segment', () => {
    for (const [module] of MODULES) for (const path of addresses(module as keyof typeof MODULE_SCREENS)) expect(moduleOfPath(path), path).toBe(module);
    expect(moduleOfPath('/acme/social/new')).toBe('social');
    expect(moduleOfPath('/acme/ads')).toBe('ads');
    expect(moduleOfPath('/acme/journal/')).toBe('finance');
    // The router matches without regard to case or percent-encoding, so the guard does too.
    expect(moduleOfPath('/acme/JOURNAL')).toBe('finance');
    expect(moduleOfPath('/O/acme/Social/New')).toBe('social');
    expect(moduleOfPath('/acme/%62ookings')).toBe('crm');
    expect(screenInstalled(['kernel'], '/acme/Bookings')).toBe(false);
    for (const path of ['/acme', '/acme/', '/clients', '/acme/nowhere', '/acme/inbox/1/2']) expect(moduleOfPath(path), path).toBeNull();
  });

  it('hides the menus of crm and social and keeps the rest', () => {
    const apps = installedApps(['kernel', 'finance']);
    expect(apps.map((a) => a.id)).toEqual(['calendar', 'work', 'finance', 'ai']);
    expect(installedApps(['kernel']).map((a) => a.id)).toEqual(['calendar', 'work', 'ai']);
    expect(installedApps(['kernel', 'social']).map((a) => a.id)).toEqual(['calendar', 'work', 'crm', 'marketing', 'ai']);
    expect(appOfPath('/acme/guide')).toBe('finance');
  });

  it('shows Ads in the Marketing group of the Marketing app, with Báo cáo where Social is off, and not at all where Ads is off', () => {
    const groupsOf = (modules: string[]) => installedApps(modules).find((a) => a.id === 'marketing')?.groups.map((g) => g.id);
    expect(groupsOf(['kernel', 'social', 'ads'])).toEqual(['marketing', 'reports']);
    expect(groupsOf(['kernel', 'ads'])).toEqual(['marketing', 'reports']);
    expect(groupsOf(['kernel', 'social'])).toEqual(['marketing', 'reports']);
    expect(groupsOf(['kernel'])).toBeUndefined();
    expect(appOfPath('/acme/ads')).toBe('marketing');
  });

  it('shows Email in the Marketing group of the Marketing app, alone in it where it is the only Marketing module, and not at all where it is off (#540)', () => {
    const menu = (modules: string[]) => installedApps(modules).find((a) => a.id === 'marketing')?.groups.map((g) => [g.id, g.items.map((i) => i.label)]);
    expect(menu(['kernel', 'email'])).toEqual([['marketing', ['email']]]);
    expect(menu(['kernel', 'social', 'crm', 'ads', 'email'])).toEqual([
      ['marketing', ['social', 'ads', 'email']],
      ['reports', ['reports']],
    ]);
    expect(menu(['kernel', 'social'])).toEqual([
      ['marketing', ['social']],
      ['reports', ['reports']],
    ]);
    expect(appOfPath('/acme/email')).toBe('marketing');
    expect(moduleOfPath('/acme/email')).toBe('email');
  });

  // CRM and Marketing apps (#8777): each group and item shows only where its module runs, the reports item where any of social/crm/ads does.
  it('shows the groups and items of the modules that run in CRM and Marketing, and the reports item where any of social, crm, or ads does', () => {
    const crmMenu = (modules: string[]) => installedApps(modules).find((a) => a.id === 'crm')?.groups.map((g) => [g.id, g.items.map((i) => i.label)]);
    const marketingMenu = (modules: string[]) => installedApps(modules).find((a) => a.id === 'marketing')?.groups.map((g) => [g.id, g.items.map((i) => i.label)]);
    expect(crmMenu(['kernel', 'social', 'crm', 'ads'])).toEqual([
      ['inbox', ['socialInbox', 'helpCenter']],
      ['crm', ['contacts', 'deals', 'bookings']],
    ]);
    expect(marketingMenu(['kernel', 'social', 'crm', 'ads'])).toEqual([
      ['marketing', ['social', 'ads']],
      ['reports', ['reports']],
    ]);
    // Only crm: Hộp thư (helpCenter) and CRM group (contacts, deals, bookings) in CRM; Báo cáo in Marketing.
    expect(crmMenu(['kernel', 'crm'])).toEqual([
      ['inbox', ['helpCenter']],
      ['crm', ['contacts', 'deals', 'bookings']],
    ]);
    expect(marketingMenu(['kernel', 'crm'])).toEqual([
      ['reports', ['reports']],
    ]);
    // Only social: Hộp thư (socialInbox) in CRM; Marketing (social) and Báo cáo in Marketing.
    expect(crmMenu(['kernel', 'social'])).toEqual([
      ['inbox', ['socialInbox']],
    ]);
    expect(marketingMenu(['kernel', 'social'])).toEqual([
      ['marketing', ['social']],
      ['reports', ['reports']],
    ]);
    // Only ads: no CRM app; Marketing (ads) and Báo cáo in Marketing.
    expect(crmMenu(['kernel', 'ads'])).toBeUndefined();
    expect(marketingMenu(['kernel', 'ads'])).toEqual([
      ['marketing', ['ads']],
      ['reports', ['reports']],
    ]);
    // None of the three: neither CRM nor Marketing, and the reports screen is not opened.
    expect(crmMenu(['kernel', 'finance', 'notes'])).toBeUndefined();
    expect(marketingMenu(['kernel', 'finance', 'notes'])).toBeUndefined();
    expect(installedApps(['kernel', 'finance', 'social', 'crm', 'notes', 'ads']).map((a) => a.id)).toEqual(['calendar', 'work', 'notes', 'finance', 'crm', 'marketing', 'ai']);
    expect(screenInstalled(['kernel', 'crm'], '/acme/reports')).toBe(true);
    expect(screenInstalled(['kernel', 'ads'], '/acme/reports')).toBe(true);
    expect(screenInstalled(['kernel', 'finance', 'notes'], '/acme/reports')).toBe(false);
    expect(moduleOfPath('/acme/reports')).toBe('social');
  });

  // Where the router lands after loading an address: a router of the app's own route tree on a memory history, so the
  // address goes through the router's matching (case, parameters) before the org route's guard sees it. isServer: the
  // tests run in Node, where the router would otherwise skip loading.
  const landing = async (address: string) => {
    const r = createRouter({ routeTree: router.routeTree, history: createMemoryHistory({ initialEntries: [address] }), isServer: false });
    await r.load();
    return r.state.location.pathname;
  };
  // The same, with the search the router ended on.
  const landingWithSearch = async (address: string) => {
    const r = createRouter({ routeTree: router.routeTree, history: createMemoryHistory({ initialEntries: [address] }), isServer: false });
    await r.load();
    return `${r.state.location.pathname}${r.state.location.searchStr}`;
  };
  // The addresses of the Settings pages merged into another (#4799) or moved to /apps (#14097).
  const MOVED_SETTINGS = new Map([
    ['/acme/settings/apps', '/acme/apps'],
    ['/acme/settings/bookings', '/acme/settings/sales'],
    ['/acme/settings/quotes', '/acme/settings/sales'],
  ]);
  // The addresses docs/plan/crm.md wrote for the CRM screens, each with the address that opens the screen now.
  const CRM_ALIASES = new Map([
    ['/acme/crm', '/acme/bookings'],
    ['/acme/crm/bookings', '/acme/bookings'],
    ['/acme/crm/deals', '/acme/deals'],
    ['/acme/crm/contacts', '/acme/contacts'],
    ['/acme/crm/contacts/import', '/acme/contacts/import'],
    ['/acme/crm/quotes', '/acme/quotes'],
  ]);

  it('sends every screen of crm, social, notes, ads, hr, meetings, projects and sign to the overview through the router, and opens the others', async () => {
    session.modules = ['kernel', 'finance'];
    for (const path of [...addresses('crm'), ...addresses('social'), ...addresses('notes'), ...addresses('ads'), ...addresses('hr'), ...addresses('meetings'), ...addresses('projects'), ...addresses('sign'), ...addresses('email'), ...addresses('analytics'), ...addresses('messenger'), ...addresses('mail')]) {
      expect(screenInstalled(session.modules, path), path).toBe(false);
      expect(await landing(path), path).toBe('/acme/vy');
    }
    // The kernel's screens open whatever the modules, but a tab of Settings that serves one app (the sales tab, crm) opens where that app runs.
    const kernelOpen = MODULE_SCREENS.kernel.routes.filter((r) => !('modules' in r) || r.modules.some((m: string) => session.modules.includes(m))).map((r) => `/acme/${r.path.replaceAll(/\$[a-z]+/gi, '0190-abc')}`);
    for (const path of [...kernelOpen, ...addresses('finance')]) expect(await landing(path), path).toBe(MOVED_SETTINGS.get(path) ?? path);
    // The router matches without regard to case, and so does the guard.
    for (const path of ['/acme/Bookings', '/acme/SOCIAL/new', '/acme/Print/Social-Plan']) expect(await landing(path), path).toBe('/acme/vy');
    session.modules = ['kernel'];
    for (const path of [...addresses('finance'), '/acme/JOURNAL']) expect(await landing(path), path).toBe('/acme/vy');
    session.modules = ['kernel', 'finance', 'social', 'crm', 'notes', 'ads', 'hr', 'meetings', 'projects', 'sign', 'email', 'analytics', 'messenger', 'mail'];
    for (const [module] of MODULES) {
      for (const path of addresses(module as keyof typeof MODULE_SCREENS)) {
        expect(screenInstalled(session.modules, path), path).toBe(true);
        // The comment inbox of CV1 moved into the Inbox group (CV3, #2306): its old address is still a route, and it lands on the Inbox's comments.
        // The `crm/...` addresses open the CRM screens in the Engage app (#2435).
        const lands = path === '/acme/social/comments' ? '/acme/social/inbox' : (CRM_ALIASES.get(path) ?? MOVED_SETTINGS.get(path) ?? path);
        expect(await landing(path), path).toBe(lands);
      }
    }
  }, 30_000);

  // The screens of the CRM kept their addresses when they joined the Engage app (#2435), and the `crm/...` ones docs/plan/crm.md wrote open them,
  // with their search: every old address, route by route.
  it('opens every old crm address on its screen in the Engage app, keeping the search', async () => {
    session.modules = ['kernel', 'social', 'crm'];
    expect([...CRM_ALIASES.keys()].sort()).toEqual(['/acme/crm', '/acme/crm/bookings', '/acme/crm/contacts', '/acme/crm/contacts/import', '/acme/crm/deals', '/acme/crm/quotes']);
    for (const [from, to] of CRM_ALIASES) {
      expect(await landing(from), from).toBe(to);
      expect(appOfPath(to), to).toBe('crm');
      expect(await landingWithSearch(`${from}?tab=next`), from).toBe(`${to}?tab=next`);
    }
    // The screens themselves, and the links that name them (Home's, a notification's), are where they were.
    for (const path of ['/acme/bookings', '/acme/deals', '/acme/contacts', '/acme/contacts/import', '/acme/quotes']) {
      expect(await landing(path), path).toBe(path);
      expect(appOfPath(path), path).toBe('crm');
    }
    expect(await landingWithSearch('/acme/deals?tab=next')).toBe('/acme/deals?tab=next');
    // With the crm module off the old addresses go to the Vy home (#10889), as the screens do.
    session.modules = ['kernel', 'social'];
    for (const from of CRM_ALIASES.keys()) expect(await landing(from), from).toBe('/acme/vy');
    // The reports screen opens where any of its modules runs, and nowhere else.
    for (const modules of [['kernel', 'crm'], ['kernel', 'social'], ['kernel', 'ads']]) {
      session.modules = modules;
      expect(await landing('/acme/reports'), modules.join()).toBe('/acme/reports');
    }
    session.modules = ['kernel', 'finance', 'notes'];
    expect(await landing('/acme/reports')).toBe('/acme/vy');
  });
});

describe('a module turned off, outside /$slug (ADR-0031 §3, #1660)', () => {
  // The router's answer for an address: the path it ends on, and whether that is a not-found page.
  const answer = async (address: string) => {
    const r = createRouter({ routeTree: router.routeTree, history: createMemoryHistory({ initialEntries: [address] }), isServer: false });
    await r.load();
    // A notFound() thrown in a beforeLoad lands on the match whose notFoundComponent shows it: the root's.
    return { path: r.state.location.pathname, notFound: r.state.matches.some((m) => isNotFound(m.error)) };
  };
  const SOCIAL = ['/-/share', '/channels/oauth/x/callback', '/-/review', '/-/report'];
  const BOOKING = '/-/b/acme/tu-van';

  it('answers the screens of social and crm not found, as the API does, and opens them where they run', async () => {
    session.token = 'token';
    session.modules = ['kernel', 'finance'];
    for (const address of [...SOCIAL, BOOKING]) expect(await answer(address), address).toEqual({ path: address, notFound: true });
    expect(outsideInstalled(session.modules, '/-/b/$org/$type')).toBe(false);
    session.modules = ['kernel', 'social'];
    for (const address of SOCIAL) expect(await answer(address), address).toEqual({ path: address, notFound: false });
    expect(await answer(BOOKING)).toEqual({ path: BOOKING, notFound: true });
    session.modules = ['kernel', 'crm'];
    expect(await answer(BOOKING)).toEqual({ path: BOOKING, notFound: false });
    // GitHub App OAuth callback belongs to projects even when social is not installed (#5158 B1).
    expect(await answer('/channels/oauth/github_app/callback')).toEqual({ path: '/channels/oauth/github_app/callback', notFound: true });
    session.modules = ['kernel', 'projects'];
    expect(await answer('/channels/oauth/github_app/callback')).toEqual({ path: '/channels/oauth/github_app/callback', notFound: false });
    expect(await answer('/channels/oauth/x/callback')).toEqual({ path: '/channels/oauth/x/callback', notFound: true });
    // The kernel's own screens open whatever the modules.
    session.modules = ['kernel'];
    expect(outsideInstalled(session.modules, '/onboarding')).toBe(true);
    expect(await answer('/onboarding')).toEqual({ path: '/onboarding', notFound: false });
    expect(outsideInstalled(session.modules, '/clients')).toBe(true);
  });

  it('shows the not-found page at the root outside an org, and inside the org frame for a mistyped org address', async () => {
    session.modules = ['kernel'];
    const shownBy = async (address: string) => {
      const r = createRouter({ routeTree: router.routeTree, history: createMemoryHistory({ initialEntries: [address] }), isServer: false });
      await r.load();
      return r.state.matches.filter((m) => (m as { _notFound?: boolean })._notFound === true || isNotFound(m.error)).map((m) => m.routeId);
    };
    expect(await shownBy('/-/review')).toEqual(['__root__']);
    expect((await shownBy('/-/nowhere'))[0]).toBe('__root__');
    expect(await shownBy('/acme/nope')).toEqual(['/$slug']);
  });

  it('keeps public links public: no sign-in asked, installed or not', async () => {
    session.token = null;
    try {
      const publicRoutes = (Object.values(MODULE_SCREENS) as ModuleScreens[]).flatMap((m) => (m.outside ?? []).filter((r) => r.public).map((r) => r.path)).sort();
      expect(publicRoutes).toEqual(['/-/b/$org/$type', '/-/balance-confirm', '/-/customer', '/-/doc-upload', '/-/feedback', '/-/gift', '/-/help/$orgSlug', '/-/help/$orgSlug/$articleSlug', '/-/intake', '/-/intake/$token', '/-/interview', '/-/minutes', '/-/note', '/-/note/$token', '/-/order', '/-/portal', '/-/portal/$token', '/-/preboard', '/-/quote', '/-/report', '/-/review', '/-/roadmap/$orgSlug/$boardSlug', '/-/sign', '/-/sign/d', '/-/sign/p/$orgSlug', '/-/sign/verify', '/-/wiki', '/-/wiki/$token', '/-/work-order', '/careers/$orgSlug', '/kiosk']);
      session.modules = ['kernel', 'finance', 'social', 'crm', 'sign', 'projects', 'notes', 'meetings', 'hr'];
      for (const address of ['/-/review', '/-/report', '/-/quote', '/-/order', '/-/customer', '/-/feedback', '/-/gift', '/-/help/acme', '/-/help/acme/chinh-sach-doi-tra', '/-/balance-confirm', '/-/doc-upload', '/-/minutes', '/-/intake', '/-/intake/demo-token', '/-/note', '/-/note/demo-token', '/-/wiki', '/-/wiki/demo-token', '/-/portal', '/-/portal/demo-token', '/-/work-order', '/-/roadmap/acme/main', '/-/sign', '/-/sign/d', '/-/sign/p/acme', '/-/sign/verify', '/careers/acme', '/kiosk', '/-/interview', '/-/preboard', BOOKING]) expect(await answer(address), address).toEqual({ path: address, notFound: false });
      session.modules = ['kernel'];
      for (const address of ['/-/review', '/-/report', '/-/quote', '/-/order', '/-/customer', '/-/feedback', '/-/gift', '/-/help/acme', '/-/help/acme/chinh-sach-doi-tra', '/-/balance-confirm', '/-/doc-upload', '/-/minutes', '/-/intake', '/-/intake/demo-token', '/-/note', '/-/note/demo-token', '/-/wiki', '/-/wiki/demo-token', '/-/portal', '/-/portal/demo-token', '/-/work-order', '/-/roadmap/acme/main', '/-/sign', '/-/sign/d', '/-/sign/p/acme', '/-/sign/verify', '/careers/acme', '/kiosk', '/-/interview', '/-/preboard', BOOKING]) expect(await answer(address), address).toEqual({ path: address, notFound: true });
      // A signed-in screen still asks for a sign-in where its module runs.
      session.modules = ['kernel', 'social'];
      expect((await answer('/channels/oauth/x/callback')).path).toBe('/login');
    } finally {
      session.token = 'token';
    }
  });
});

// The menu budget (lean navigation F11, #4801; the audit docs/plan/lean-navigation-audit-2026-11.md): an app menu shows at most six entries to an owner with every module on, and "Thêm" does not hide a core entry, so the menus do not
// regrow one feature at a time. A screen that belongs with an entry is a tab of it (TAB_GROUPS in lib/apps.ts); one a small business opens less than monthly is `more: true` in its manifest (screens.ts), which the menu folds under "Thêm".
describe('the menu budget of the apps and of Settings (lean nav F11, #4801)', () => {
  const VISIBLE_BUDGET = 6;
  const budgetFor = (_appId: AppId) => VISIBLE_BUDGET;
  const SETTINGS_BUDGET = 10;
  // What each app's menu always shows: the jobs done at least monthly. "Thêm" is for the rest, never for these.
  const CORE: Readonly<Record<AppId, readonly string[]>> = {
    messenger: ['messenger'],
    mail: ['mail'],
    calendar: ['calendar'],
    meetings: ['meetings'],
    work: ['tasks', 'projects'],
    notes: ['notes'],
    finance: ['accountingOverview', 'documents', 'salesInvoices', 'vendors', 'bank', 'tax'],
    crm: ['socialInbox', 'contacts', 'deals'],
    marketing: ['social'],
    hr: ['employees', 'hrAttendance', 'payroll', 'hrMy'],
    sign: ['signEnvelopes', 'signTemplates', 'signVerify', 'signSettings'],
    analytics: ['analytics'],
    ai: ['appsHub', 'agents'],
  };
  const ADVICE = 'Add the screen as a tab of the entry it belongs with (TAB_GROUPS in apps/app/src/lib/apps.ts), or, if a small business opens it less than monthly, flag it `more: true` in its manifest (packages/kernel-contract/src/screens.ts) so the menu folds it under "Thêm".';

  const menuProblems = (apps: readonly App[]): string[] =>
    apps.flatMap((app) => {
      const visible = app.groups.filter((g) => g.id !== 'more').flatMap((g) => g.items);
      const folded = app.groups.filter((g) => g.id === 'more').flatMap((g) => g.items);
      const limit = budgetFor(app.id);
      const over = visible.length > limit ? [`the ${app.id} menu shows ${visible.length} entries (${visible.map((i) => i.label).join(', ')}), over the budget of ${limit}. ${ADVICE}`] : [];
      const hidden = folded.filter((i) => (CORE[app.id] as readonly string[]).includes(i.label)).map((i) => `${i.label} is a core entry of the ${app.id} menu and sits under "Thêm". Core entries stay visible: "Thêm" is for what is opened less than monthly.`);
      return [...over, ...hidden];
    });
  const settingsProblems = (items: readonly unknown[]): string[] =>
    items.length > SETTINGS_BUDGET ? [`Settings lists ${items.length} pages, over the budget of ${SETTINGS_BUDGET}. Fold the new page into one of the others as a collapsible section (see SettingsSection in apps/app/src/routes/settings/frame.tsx).`] : [];
  // The real manifests with an extra entry or flag in one module, so the guard is shown to fail.
  const withNav = (module: ModuleId, change: (nav: ModuleScreens['nav']) => ModuleScreens['nav']): Array<[ModuleId, ModuleScreens]> =>
    (Object.entries(MODULE_SCREENS) as Array<[ModuleId, ModuleScreens]>).map(([id, screens]) => [id, id === module ? { ...screens, nav: change(screens.nav) } : screens]);

  it('keeps every app menu within its visible entry budget for an owner with every module on, and every core entry out of "Thêm"', () => {
    expect(menuProblems(APPS)).toEqual([]);
    // Every app of the switcher is checked, and the menus are lean, not just within the budget.
    expect(APPS.map((a) => a.id).sort()).toEqual([...APP_IDS].sort());
    for (const app of APPS) {
      expect(app.groups.filter((g) => g.id !== 'more').flatMap((g) => g.items).length, app.id).toBeLessThanOrEqual(budgetFor(app.id));
    }
  });

  it('fails on a fixture with a seventh visible entry, and says to add a tab or use "Thêm"', () => {
    const extra = { app: 'finance', group: 'books', path: 'extra-screen', label: 'household' } as const;
    const seven = menuProblems(buildApps(withNav('finance', (nav) => [...nav, extra] as unknown as ModuleScreens['nav'])));
    expect(seven).toHaveLength(1);
    expect(seven[0]).toContain('finance menu shows 7 entries');
    expect(seven[0]).toContain('TAB_GROUPS');
    expect(seven[0]).toContain('`more: true`');
    expect(seven[0]).toContain('"Thêm"');
  });

  it('fails on a fixture that folds a core entry under "Thêm"', () => {
    const hidden = menuProblems(buildApps(withNav('finance', (nav) => nav.map((n) => (n.path === 'bank' ? { ...n, more: true } : n)) as unknown as ModuleScreens['nav'])));
    expect(hidden).toHaveLength(1);
    expect(hidden[0]).toContain('bank is a core entry of the finance menu');
  });

  it('keeps Settings to ten pages (4 Personal + 6 Organization, #14097)', () => {
    expect(settingsProblems(SETTINGS_ITEMS)).toEqual([]);
    // An eleventh page fails it, and the message says where the card goes.
    const eleven = settingsProblems(Array.from({ length: SETTINGS_BUDGET + 1 }));
    expect(eleven).toHaveLength(1);
    expect(eleven[0]).toContain('SettingsSection');
  });
});

describe('meetings route lazy loading (#6546)', () => {
  it('lazy-loads all 9 meetings routes with lazyRouteComponent and avoids static route imports', () => {
    const meetingRouteIds = [
      '/$slug/meetings',
      '/$slug/meetings/record',
      '/$slug/meetings/sample',
      '/$slug/meetings/reel',
      '/$slug/meetings/knowledge',
      '/$slug/meetings/insights',
      '/$slug/meetings/$id',
      '/$slug/print/meeting-minutes/$id',
      '/meetings/oauth/$provider/callback',
    ] as const;
    for (const id of meetingRouteIds) {
      const route = router.routesById[id];
      expect(route, id).toBeDefined();
      expect((route.options.component as { name?: string } | undefined)?.name, id).toBe('Lazy');
    }
    const routerSrc = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8');
    for (const file of [
      './routes/meetings.tsx',
      './routes/meeting-sample.tsx',
      './routes/meeting-reel.tsx',
      './routes/meeting-knowledge.tsx',
      './routes/meeting-insights.tsx',
      './routes/meeting-detail.tsx',
      './routes/meeting-record.tsx',
      './routes/meeting-minutes.tsx',
      './routes/meeting-platform-oauth.tsx',
    ]) {
      expect(routerSrc).not.toMatch(new RegExp(`from '${file.replaceAll('.', '\\.')}'`));
      expect(routerSrc).toContain(`import('${file}')`);
    }
  });
});
