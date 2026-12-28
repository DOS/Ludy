// SPDX-License-Identifier: AGPL-3.0-only
// The "Thêm" group at the foot of an app menu (lean navigation F1, #4790). The real manifests flag Hàng hóa and Sổ sách in Tài chính (F2, #4792), Lịch hẹn, Quảng cáo and Báo cáo in Engage (F5, #4795), Tuyển dụng in
// Nhân sự (F6, #4796) and Xác minh tệp in eSign (F7, #4797). Everything here is the real shell code and the real manifests: the menus, the current-item marker, the palette's list, the role filter.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({ client: null as unknown as QueryClient, pathname: '/acme/overview' }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'finance', 'hr', 'social', 'crm', 'ads', 'notes', 'meetings', 'projects', 'sign'], mcpEnabled: true, supportUrl: 'mailto:support@example.com', statusPage: true }),
}));
vi.mock('../src/lib/api-base.ts', () => ({ serverOrigin: () => 'https://app.ludy.vn' }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, params, children, ...rest }: { to: string; params?: Record<string, string>; children: React.ReactNode } & Record<string, unknown>) => {
    const { activeOptions: _a, activeProps: _ap, search: _s, ...anchor } = rest;
    return (
      <a href={to.replace('$slug', params?.slug ?? '')} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: state.pathname }),
  useNavigate: () => () => Promise.resolve(),
  useRouter: () => ({ preloadRoute: () => Promise.resolve() }),
}));
vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (opts?: { input?: unknown }) => ({ queryKey: opts && 'input' in opts ? [...path, opts.input] : path, queryFn: () => Promise.reject(new Error('not fetched in SSR test')) });
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), clientForOrg: () => node([]), queryClient: state.client, errorMessage: String };
});

const { ALL_NAV, APPS, NAV_KEYWORDS, TAB_GROUPS, appOfPath, currentMenuItem, installedApps, isShellItemHidden, paletteName, tabGroupOfPath, visibleApps } = await import('../src/lib/apps.ts');
const { ShellNav } = await import('../src/components/app-nav.tsx');
const { AppRail } = await import('../src/components/app-rail.tsx');
const { filterPalette } = await import('../src/lib/palette.ts');

const ALL_MODULES = ['kernel', 'finance', 'hr', 'social', 'crm', 'ads', 'notes', 'meetings', 'projects', 'sign'];
const apps = installedApps(ALL_MODULES);
const owner = { manager: true, hrMember: true, showAiConnections: true };

function shell(pathname: string, locale: 'vi' | 'en' = 'vi', mode: 'sidebar' | 'drawer' = 'sidebar', shown = apps, badges: Record<string, number> = {}, appDots: Record<string, boolean> = {}): string {
  state.pathname = pathname;
  state.client.clear();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <ShellNav
            slug="acme"
            apps={shown}
            app={appOfPath(pathname)}
            badges={badges}
            appDots={appDots}
            orgs={[{ orgId: '1', slug: 'acme', name: 'Acme' }]}
            email="chu@example.com"
            onOpenPalette={() => undefined}
            paletteKeys="Ctrl K"
            mode={mode}
            manager
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

// The "Thêm" button and its list, as the markup holds them.
const moreButton = (html: string) => html.match(/<button[^>]*aria-controls="[^"]*-more-list"[^>]*>/)?.[0] ?? '';
const moreList = (html: string) => html.match(/<ul id="[^"]*-more-list"[^>]*>/)?.[0] ?? '';

describe('the data: a flagged item moves to the foot group, an app with none gets none', () => {
  it('ends an app with a flagged item with a `more` group that holds it, and takes it out of its own group', () => {
    const finance = APPS.find((a) => a.id === 'finance');
    expect(finance?.groups.map((g) => g.id)).toEqual(['books', 'more']);
    expect(finance?.groups.at(-1)?.items.map((i) => [i.to, i.label, i.more])).toEqual([
      ['/$slug/stock', 'stock', true],
      ['/$slug/journal', 'journal', true],
    ]);
    expect(finance?.groups[0]?.items.map((i) => i.label)).toEqual(['accountingOverview', 'documents', 'salesInvoices', 'vendors', 'bank', 'tax']);
    expect(APPS.find((a) => a.id === 'hr')?.groups.map((g) => [g.id, g.items.map((i) => i.label)])).toEqual([
      ['people', ['employees', 'hrAttendance', 'payroll', 'recruiting', 'hrMy']],
    ]);
    expect(APPS.find((a) => a.id === 'sign')?.groups.map((g) => [g.id, g.items.map((i) => i.label)])).toEqual([
      ['sign', ['signEnvelopes', 'signTemplates', 'signVerify', 'signSettings']],
    ]);
  });

  it('draws no `more` group in an app with no flagged item', () => {
    for (const app of APPS.filter((a) => a.id !== 'finance')) expect(app.groups.map((g) => g.id), app.id).not.toContain('more');
  });

  it('keeps the address, the app and the current-item marker of a flagged item', () => {
    expect(appOfPath('/acme/journal')).toBe('finance');
    expect(appOfPath('/acme/hr/recruiting')).toBe('hr');
    expect(currentMenuItem('/acme/journal')).toBe('/$slug/journal');
    expect(currentMenuItem('/acme/journal/')).toBe('/$slug/journal');
    expect(currentMenuItem('/acme/ledger')).toBe('/$slug/journal'); // its tab keeps its menu item
    expect(currentMenuItem('/acme/marketplace')).toBe('/$slug/stock');
    expect(currentMenuItem('/acme/hr/recruiting')).toBe('/$slug/hr/recruiting');
  });

  it('keeps a flagged item in Ctrl K, found by its name and its keywords', () => {
    expect(ALL_NAV.map((i) => i.to)).toContain('/$slug/journal');
    expect(ALL_NAV.map((i) => i.to)).toContain('/$slug/hr/recruiting');
    const entries = ALL_NAV.map((item) => ({ id: `go:${item.to}`, group: 'go' as const, label: viMessages.nav[item.label as 'tax'], ...(NAV_KEYWORDS[item.label] ? { keywords: NAV_KEYWORDS[item.label] } : {}) }));
    expect(filterPalette(entries, 'bút toán').map((e) => e.id)).toContain('go:/$slug/journal');
    expect(filterPalette(entries, 'so sach').map((e) => e.id)).toContain('go:/$slug/journal');
    expect(filterPalette(entries, 'hàng hóa').map((e) => e.id)).toContain('go:/$slug/stock');
    expect(filterPalette(entries, 'tuyển dụng').map((e) => e.id)).toContain('go:/$slug/hr/recruiting');
  });

  it('still lets the role and the installed modules decide what shows (`isShellItemHidden`, the module filter)', () => {
    // A member who is no manager: Nhân sự is only the staff portal, so the flagged Tuyển dụng is gone with its `more` group.
    const member = visibleApps(apps, { manager: false, hrMember: true, showAiConnections: false });
    expect(member.find((a) => a.id === 'hr')?.groups.map((g) => g.id)).toEqual(['people']);
    expect(member.find((a) => a.id === 'hr')?.groups[0]?.items.map((i) => i.label)).toEqual(['hrMy']);
    // The manager keeps all 5 flat HRM items without a "more" fold (#13301).
    expect(visibleApps(apps, owner).find((a) => a.id === 'hr')?.groups.map((g) => g.id)).toEqual(['people']);
    // Finance off: no Tài chính, so no flagged Thuế; Nhân sự off: no Tuyển dụng.
    expect(installedApps(['kernel', 'hr']).some((a) => a.id === 'finance')).toBe(false);
    expect(installedApps(['kernel', 'finance']).find((a) => a.id === 'finance')?.groups.at(-1)?.id).toBe('more');
    // An app opens on its first screen, never on a flagged one.
    expect(apps.find((a) => a.id === 'finance')?.home).toBe('/$slug/accounting');
    expect(visibleApps(apps, owner).find((a) => a.id === 'hr')?.home).toBe('/$slug/hr/employees');
  });
});

describe('the menu: a collapsed "Thêm" group at the foot, open on one of its screens', () => {
  it('draws the group last in the Tài chính menu, closed, its list out of the tab order', () => {
    const html = shell('/acme/accounting');
    const button = moreButton(html);
    expect(button).toContain('aria-expanded="false"');
    expect(button).toContain('type="button"');
    expect(html).toContain('<span>Thêm</span>');
    expect(moreList(html)).toContain('hidden');
    // The flagged item is in the document (the list is hidden, not removed) and is the last link of the menu.
    expect(html.lastIndexOf('href="/acme/journal"')).toBeGreaterThan(html.indexOf('href="/acme/stock"'));
    expect(html.indexOf('<span>Thêm</span>')).toBeGreaterThan(html.indexOf('href="/acme/vat"'));
    expect(html.indexOf('<span>Thêm</span>')).toBeLessThan(html.indexOf('href="/acme/stock"'));
  });

  it('opens the group on one of its screens, with that item marked current', () => {
    for (const [path, item] of [['/acme/stock', 'stock'], ['/acme/marketplace', 'stock'], ['/acme/journal', 'journal'], ['/acme/ledger', 'journal'], ['/acme/fixed-assets', 'journal'], ['/acme/journal/opening-balances', 'journal']] as const) {
      const html = shell(path);
      expect(moreButton(html), path).toContain('aria-expanded="true"');
      expect(moreList(html), path).not.toContain('hidden');
      expect(html, path).toMatch(new RegExp(`<a href="/acme/${item}"[^>]*aria-current="page"`));
    }
  });

  it('names the button as the group and links the list to it', () => {
    const html = shell('/acme/accounting');
    const labelId = /<section[^>]*aria-labelledby="([^"]*-more)"/.exec(html)?.[1];
    expect(labelId).toBeDefined();
    expect(moreButton(html)).toContain(`id="${labelId}"`);
    expect(moreButton(html)).toContain(`aria-controls="${labelId}-list"`);
    expect(moreList(html)).toContain(`id="${labelId}-list"`);
  });

  it('has 44px targets on a phone: the button and the rows, in the drawer too', () => {
    for (const mode of ['sidebar', 'drawer'] as const) {
      const html = shell('/acme/journal', 'vi', mode);
      expect(moreButton(html), mode).toMatch(/class="[^"]*\bmin-h-11\b[^"]*\bmd:min-h-0\b/);
      expect(html, mode).toMatch(/<a href="\/acme\/journal"[^>]*class="[^"]*\bmin-h-11\b/);
      expect(html, mode).toMatch(/<a href="\/acme\/stock"[^>]*class="[^"]*\bmin-h-11\b/);
      expect(moreButton(html), mode).toContain('focus-visible:ring-3');
    }
  });

  it('draws one icon for the toggle, none extra on plain flagged items beyond their own', () => {
    const html = shell('/acme/stock');
    const section = html.slice(html.indexOf('-more"'), html.indexOf('</section>', html.indexOf('-more"')));
    expect(section.match(/<svg/g)?.length).toBe(3); // the chevron plus one icon each for stock and journal
  });

  it('draws no group in an app with no flagged item, and none on the rail', () => {
    const html = shell('/acme/tasks');
    expect(html).not.toContain('<span>Thêm</span>');
    expect(html).not.toContain('-more-list');
    // On the rail (an org screen with no app menu) there is no group either: the rail lists apps only.
    const railOnly = shell('/acme/overview');
    expect(railOnly).not.toContain('<span>Thêm</span>');
    expect(railOnly).not.toContain('href="/acme/journal"');
  });

  it('puts a dot on the closed button when a folded item has a count, and none once it is open', () => {
    const closed = shell('/acme/accounting', 'vi', 'sidebar', apps, { stock: 3 });
    expect(closed).toMatch(/<span>Thêm<\/span><span class="ml-auto size-2 rounded-full bg-primary"/);
    expect(shell('/acme/accounting')).not.toContain('ml-auto size-2');
    expect(shell('/acme/stock', 'vi', 'sidebar', apps, { stock: 3 })).not.toContain('ml-auto size-2');
  });

  it('says "More" in English', () => {
    const html = shell('/acme/accounting', 'en');
    expect(html).toContain('<span>More</span>');
    expect(enMessages.nav.groups.more).toBe('More');
    expect(viMessages.nav.groups.more).toBe('Thêm');
  });

  it('shows the items of an app whose only group is "Thêm" plain, with no toggle', () => {
    const onlyMore = [{ id: 'finance' as const, home: '/$slug/stock' as const, groups: [{ id: 'more' as const, items: apps.find((a) => a.id === 'finance')!.groups.at(-1)!.items }] }];
    const html = shell('/acme/stock', 'vi', 'sidebar', onlyMore);
    expect(html).toContain('href="/acme/stock"');
    expect(html).not.toContain('-more-list');
    expect(html).not.toContain('hidden=""');
  });

  it('shows 3 flat eSign screens plus bottom-pinned eSign settings with no "Thêm" group (#7216, #13301)', () => {
    const envelopes = shell('/acme/sign/envelopes');
    expect(envelopes).toContain('href="/acme/sign/envelopes"');
    expect(envelopes).toContain('href="/acme/sign/templates"');
    expect(envelopes).toContain('href="/acme/sign/verify"');
    expect(envelopes).toContain('href="/acme/sign/settings"');
    expect(envelopes).toContain('data-testid="sidebar-app-settings-link"');
    expect(envelopes).toContain('data-app-settings="sign"');
    expect(moreButton(envelopes)).toBe('');
    expect(envelopes).toMatch(/<a href="\/acme\/sign\/envelopes"[^>]*aria-current="page"/);

    const templates = shell('/acme/sign/templates');
    expect(templates).toMatch(/<a href="\/acme\/sign\/templates"[^>]*aria-current="page"/);
    expect(moreButton(templates)).toBe('');

    const verify = shell('/acme/sign/verify');
    expect(verify).toMatch(/<a href="\/acme\/sign\/verify"[^>]*aria-current="page"/);
    expect(moreButton(verify)).toBe('');

    const settings = shell('/acme/sign/settings');
    expect(settings).toMatch(/<a href="\/acme\/sign\/settings"[^>]*aria-current="page"/);
    expect(moreButton(settings)).toBe('');
  });
});

// Tài chính (lean nav F2, #4792): the menu names the money jobs, with the old screens as tabs and in Ctrl K.
describe('the Tài chính menu: Tổng quan, Chứng từ, Bán hàng, Mua hàng, Ngân hàng, Thuế, and "Thêm" (Hàng hóa, Sổ sách)', () => {
  const menuNames = (html: string) =>
    [...html.matchAll(/<section\b[\s\S]*?<\/section>/g)].flatMap((s) =>
      [...s[0].matchAll(/<span class="min-w-0 flex-1 truncate">([^<]*)<\/span>/g)].map((m) => m[1]),
    );

  it('draws 6 flat primary jobs, "Thêm" with stock and books, zero nested Finance accordions, and bottom-pinned Finance settings (#13301)', () => {
    const html = shell('/acme/accounting');
    expect(menuNames(html)).toEqual(['Tổng quan tài chính', 'Chứng từ', 'Bán hàng', 'Mua hàng', 'Ngân hàng', 'Thuế', 'Hàng hóa', 'Sổ sách']);
    expect(html).not.toMatch(/<p id="[^"]*-(sell|buy|ledger)"/);
    expect(html).not.toContain('Sổ sách &amp; Thuế');
    for (const group of ['documents', 'sales', 'tax', 'stock', 'books']) {
      expect(html, group).not.toContain(`data-testid="sidebar-finance-${group}-toggle"`);
      expect(html, group).not.toContain(`data-testid="sidebar-finance-${group}-list"`);
    }
    expect(html).toContain('data-testid="sidebar-app-settings-link"');
    expect(html).toContain('data-app-settings="finance"');
    for (const gone of ['customers', 'ledger', 'fixed-assets', 'payment-reminders', 'vouchers']) expect(html, gone).not.toContain(`href="/acme/${gone}"`);
    expect(Object.keys(viMessages.nav.groups).sort()).toEqual(['crm', 'inbox', 'marketing', 'more', 'reports']);
    expect(Object.keys(enMessages.nav.groups).sort()).toEqual(['crm', 'inbox', 'marketing', 'more', 'reports']);
  });

  it('names them in English too', () => {
    expect(menuNames(shell('/acme/accounting', 'en'))).toEqual(['Finance overview', 'Documents', 'Sales', 'Purchases', 'Bank', 'Tax', 'Stock', 'Ledgers']);
  });

  it('opens Bán hàng on the sales invoices and Sổ sách on the journal, and marks them current for every tab and screen under them', () => {
    const menu = (path: string) => currentMenuItem(`/acme/${path}`);
    for (const path of ['sales-invoices', 'sales-invoices/0190-abc', 'customers', 'customers/0190-abc', 'payment-reminders']) expect(menu(path), path).toBe('/$slug/sales-invoices');
    for (const path of ['journal', 'journal/opening-balances', 'ledger', 'fixed-assets', 'budgets', 'accounting/month-end', 'accounting/risk-control', 'accounting/reports', 'accounting/costing']) expect(menu(path), path).toBe('/$slug/journal');
    // Chứng từ tabs (#4793, #10103, #13301): inbox, documents, vouchers, advances, recovery.
    for (const path of ['inbox', 'documents', 'vouchers', 'accounting/advances', 'accounting/recovery']) expect(menu(path), path).toBe('/$slug/inbox');
    expect(TAB_GROUPS.find((g) => g.menu === 'inbox')?.tabs.map((tab) => tab.path)).toEqual(['inbox', 'documents', 'vouchers', 'accounting/advances', 'accounting/recovery']);
    expect(appOfPath('/acme/vouchers')).toBe('finance');
    expect(menu('vendors')).toBe('/$slug/vendors');
    expect(menu('bank')).toBe('/$slug/bank');
    expect(menu('bank/matched')).toBe('/$slug/bank');
    for (const [group, tabs] of [
      ['sales-invoices', ['sales-invoices', 'customers', 'payment-reminders', 'sales-invoices/recurring']],
      ['journal', ['journal', 'ledger', 'fixed-assets', 'budgets', 'accounting/month-end', 'accounting/risk-control', 'accounting/reports', 'accounting/costing']],
    ] as const) {
      expect(TAB_GROUPS.find((g) => g.menu === group)?.tabs.map((tab) => tab.path)).toEqual(tabs);
      for (const tab of tabs) expect(tabGroupOfPath(`/acme/${tab}`)?.menu, tab).toBe(group);
    }
    // The drawer shows the same menu, and the tab strip's links are the screens' own addresses.
    expect(menuNames(shell('/acme/customers', 'vi', 'drawer'))).toContain('Bán hàng');
  });

  it('finds every moved screen in Ctrl K by its old name, and the jobs by the new names', () => {
    const entriesIn = (messages: Record<string, string>) =>
      ALL_NAV.map((item) => ({ id: `go:${item.to}`, group: 'go' as const, label: paletteName(item.label, (key) => messages[key] ?? key), ...(NAV_KEYWORDS[item.label] ? { keywords: NAV_KEYWORDS[item.label] } : {}) }));
    const entries = entriesIn(viMessages.nav as unknown as Record<string, string>);
    const finds = (query: string) => filterPalette(entries, query).map((e) => e.id);
    expect(finds('phiếu thu chi')).toContain('go:/$slug/vouchers');
    expect(finds('khách hàng')).toContain('go:/$slug/customers');
    expect(finds('nhắc thu nợ')).toContain('go:/$slug/payment-reminders');
    expect(finds('nhà cung cấp')).toContain('go:/$slug/vendors');
    expect(finds('bút toán')).toContain('go:/$slug/journal');
    expect(finds('sổ sách')).toEqual(expect.arrayContaining(['go:/$slug/ledger', 'go:/$slug/journal']));
    expect(finds('tài sản')).toContain('go:/$slug/fixed-assets');
    expect(finds('hóa đơn bán ra')).toContain('go:/$slug/sales-invoices');
    expect(finds('sao kê')).toContain('go:/$slug/bank');
    expect(finds('ngân hàng')).toContain('go:/$slug/bank');
    expect(finds('bán hàng')).toContain('go:/$slug/sales-invoices');
    expect(finds('mua hàng')).toContain('go:/$slug/vendors');
    // The Settings page of the same name (Bán hàng, the deal board) does not take the first place from the menu item of that name, and the old English name still finds the bank.
    expect(finds('bán hàng')[0]).toBe('go:/$slug/sales-invoices');
    expect(finds('mua hàng')[0]).toBe('go:/$slug/vendors');
    expect(filterPalette(entriesIn(enMessages.nav as unknown as Record<string, string>), 'bank statements').map((e) => e.id)).toContain('go:/$slug/bank');
  });

  it('keeps the role and module filter: no Tài chính without finance, and the items of "Thêm" stay with it', () => {
    expect(installedApps(['kernel']).some((a) => a.id === 'finance')).toBe(false);
    const finance = installedApps(['kernel', 'finance']).find((a) => a.id === 'finance');
    expect(finance?.groups.map((g) => g.id)).toEqual(['books', 'more']);
    expect(visibleApps(apps, { manager: false, hrMember: true, showAiConnections: false }).find((a) => a.id === 'finance')?.groups.at(-1)?.items.map((i) => i.label)).toEqual(['stock', 'journal']);
  });
});

// Cộng tác (lean nav F4, #4794): one Việc item, with Cả nhóm and Của tôi as tabs.
describe('the Cộng tác menu: Việc, Dự án, Ghi chú, Cuộc họp', () => {
  const menuNames = (html: string) =>
    [...html.matchAll(/<section\b[\s\S]*?<\/section>/g)].flatMap((s) =>
      [...s[0].matchAll(/<span class="min-w-0 flex-1 truncate">([^<]*)<\/span>/g)].map((m) => m[1]),
    );
  const finds = (messages: Record<string, string>, query: string) =>
    filterPalette(
      ALL_NAV.map((item) => ({ id: `go:${item.to}`, group: 'go' as const, label: paletteName(item.label, (key) => messages[key] ?? key), ...(NAV_KEYWORDS[item.label] ? { keywords: NAV_KEYWORDS[item.label] } : {}) })),
      query,
    ).map((e) => e.id);

  it('draws five items including Calendar, with no Việc của tôi or Việc nhóm link, and Việc current on both screens and in any case', () => {
    expect(menuNames(shell('/acme/tasks'))).toEqual(['Việc', 'Lịch', 'Dự án', 'Ghi chú', 'Cuộc họp']);
    expect(menuNames(shell('/acme/tasks', 'en'))).toEqual(['Tasks', 'Calendar', 'Projects', 'Notes', 'Meetings']);
    for (const path of ['tasks', 'tasks/0190-abc', 'my-work', 'MY-WORK', 'My-Work/']) expect(currentMenuItem(`/acme/${path}`), path).toBe('/$slug/tasks');
    expect(appOfPath('/acme/my-work')).toBe('teamwork');
    expect(TAB_GROUPS.find((g) => g.menu === 'tasks')?.tabs.map((tab) => tab.path)).toEqual(['tasks', 'my-work']);
    expect(shell('/acme/my-work')).not.toContain('href="/acme/my-work"');
  });

  it('finds both screens by their old names and by their tab names, in both languages', () => {
    const vi = viMessages.nav as unknown as Record<string, string>;
    const en = enMessages.nav as unknown as Record<string, string>;
    expect(finds(vi, 'việc nhóm')).toContain('go:/$slug/tasks');
    expect(finds(vi, 'cả nhóm')).toContain('go:/$slug/tasks');
    expect(finds(vi, 'việc của tôi')).toContain('go:/$slug/my-work');
    expect(finds(vi, 'của tôi')).toContain('go:/$slug/my-work');
    expect(finds(en, 'mine')).toContain('go:/$slug/my-work');
    expect(finds(en, 'my work')).toContain('go:/$slug/my-work');
  });
});

// Engage (Audit Wave 1C, #7772): four grouped sections (Hộp thư, CRM, Marketing, Báo cáo) with no "Thêm" fold; Liên hệ and Bài đăng carry their tabs and collapsible trees.
describe('the Engage menu: Hộp thư, CRM, Marketing, and Báo cáo groups', () => {
  const menuNames = (html: string) =>
    [...html.matchAll(/<section\b[\s\S]*?<\/section>/g)].flatMap((s) =>
      [...s[0].matchAll(/<span class="min-w-0 flex-1 truncate">([^<]*)<\/span>/g)].map((m) => m[1]),
    );
  const finds = (query: string) =>
    filterPalette(
      ALL_NAV.map((item) => ({ id: `go:${item.to}`, group: 'go' as const, label: paletteName(item.label, (key) => (viMessages.nav as unknown as Record<string, string>)[key] ?? key), ...(NAV_KEYWORDS[item.label] ? { keywords: NAV_KEYWORDS[item.label] } : {}) })),
      query,
    ).map((e) => e.id);

  it('draws flat CRM (Hộp thư, CRM) and Marketing (Marketing, Báo cáo) sections with bottom-pinned settings and no Thêm fold (#13301)', () => {
    const crmHtml = shell('/acme/contacts');
    const mktHtml = shell('/acme/social');
    expect(menuNames(crmHtml)).toEqual(['Hội thoại', 'Trợ giúp', 'Liên hệ', 'Deals', 'Lịch hẹn']);
    expect(menuNames(mktHtml)).toEqual(['Bài đăng', 'Quảng cáo', 'Báo cáo']);
    expect(menuNames(shell('/acme/contacts', 'en'))).not.toContain('Engage');
    for (const group of ['inbox', 'crm']) {
      expect(crmHtml, group).toMatch(new RegExp(`<p id="[^"]*-${group}"`));
    }
    for (const group of ['marketing', 'reports']) {
      expect(mktHtml, group).toMatch(new RegExp(`<p id="[^"]*-${group}"`));
    }
    expect(moreButton(crmHtml)).toBe('');
    expect(moreButton(mktHtml)).toBe('');
    expect(crmHtml).toContain('data-testid="sidebar-app-settings-link"');
    expect(crmHtml).toContain('data-app-settings="crm"');
    expect(mktHtml).toContain('data-testid="sidebar-marketing-settings-trigger"');
    expect(crmHtml).not.toContain('href="/acme/companies"');
    expect(mktHtml).not.toContain('href="/acme/social/notifications"');
    expect(mktHtml).not.toContain('href="/acme/ads/campaigns"');
    expect(Object.keys(viMessages.nav.groups).sort()).toEqual(['crm', 'inbox', 'marketing', 'more', 'reports']);
  });

  it('marks Liên hệ and Bài đăng current on their tabs and sub-screens, and keeps all four groups visible', () => {
    for (const path of ['contacts', 'contacts/import', 'companies']) expect(currentMenuItem(`/acme/${path}`), path).toBe('/$slug/contacts');
    for (const path of ['social', 'social/new', 'social/campaigns', 'social/ideas', 'social/notifications', 'social/bio', 'social/landing-pages', 'social/qr-studio', 'social/feeds', 'social/listening']) expect(currentMenuItem(`/acme/${path}`), path).toBe('/$slug/social');
    expect(currentMenuItem('/acme/social/inbox')).toBe('/$slug/social/inbox');
    expect(TAB_GROUPS.find((g) => g.menu === 'contacts')?.tabs.map((tab) => tab.path)).toEqual(['contacts', 'companies']);
    expect(TAB_GROUPS.find((g) => g.menu === 'social')?.tabs.map((tab) => tab.path)).toEqual([
      'social',
      'social/campaigns',
      'social/ideas',
      'social/notifications',
      'social/bio',
      'social/landing-pages',
      'social/qr-studio',
      'social/feeds',
      'social/listening',
    ]);
    for (const path of ['/acme/bookings', '/acme/ads', '/acme/ads/campaigns', '/acme/reports']) expect(moreButton(shell(path)), path).toBe('');
    expect(appOfPath('/acme/companies')).toBe('crm');
    expect(appOfPath('/acme/social/notifications')).toBe('marketing');
  });

  it('keeps the dot on Marketing in the AppRail for unread post updates (#7972, #8777, #10087)', () => {
    const rail = (appDots: Record<string, boolean> = {}) => {
      state.pathname = '/acme/overview';
      setActiveLocale('vi');
      return renderToStaticMarkup(
        <I18nProvider>
          <TooltipProvider>
            <AppRail
              slug="acme"
              apps={apps}
              currentAppId={null}
              badges={{}}
              appDots={appDots}
              vyOpen={false}
              onOpenVy={() => undefined}
              canUseVy
              gmName="Vy"
            />
          </TooltipProvider>
        </I18nProvider>,
      );
    };
    const dot = (html: string) => html.split('rounded-full bg-primary').length - 1;
    expect(dot(rail())).toBe(0);
    expect(dot(rail({ marketing: true }))).toBe(1);
    expect(rail({ marketing: true })).toContain('aria-label="Marketing (Chưa đọc)"');
  });

  it('finds every moved screen in Ctrl K by its old name', () => {
    expect(finds('người liên hệ')).toContain('go:/$slug/contacts');
    expect(finds('công ty')).toContain('go:/$slug/companies');
    expect(finds('cập nhật bài đăng')).toContain('go:/$slug/social/notifications');
    expect(finds('engage')).toContain('go:/$slug/social');
    expect(finds('bài đăng')).toContain('go:/$slug/social');
    expect(finds('lịch hẹn')).toContain('go:/$slug/bookings');
    expect(finds('quảng cáo')).toContain('go:/$slug/ads');
    expect(finds('báo cáo')).toContain('go:/$slug/reports');
  });
});

// Nhân sự (Nav & Shell v2 Slice 2, #13301): 5 flat items for managers plus bottom-pinned HR settings; Cổng nhân viên alone for a member.
describe('the Nhân sự menu: 5 flat items for managers and bottom-pinned HR settings (#13301)', () => {
  const menuNames = (html: string) =>
    [...html.matchAll(/<section\b[\s\S]*?<\/section>/g)].flatMap((s) =>
      [...s[0].matchAll(/<span class="min-w-0 flex-1 truncate">([^<]*)<\/span>/g)].map((m) => m[1]),
    );
  const member = { manager: false, hrMember: true, showAiConnections: false };

  it('draws 5 flat items and bottom-pinned HR settings for a manager with no "Thêm" fold, and Cổng nhân viên alone for a member', () => {
    const managerHtml = shell('/acme/hr/employees');
    expect(menuNames(managerHtml)).toEqual(['Nhân viên', 'Chấm công', 'Bảng lương', 'Tuyển dụng', 'Cổng nhân viên']);
    expect(managerHtml).toContain('data-testid="sidebar-app-settings-link"');
    expect(managerHtml).toContain('data-app-settings="hr"');
    expect(managerHtml).not.toContain('href="/acme/hr/declarations"');
    expect(moreButton(managerHtml)).toBe('');
    expect(moreButton(shell('/acme/hr/recruiting'))).toBe('');

    const memberHtml = shell('/acme/hr/my', 'vi', 'sidebar', visibleApps(apps, member));
    expect(menuNames(memberHtml)).toEqual(['Cổng nhân viên']);
    expect(memberHtml).not.toContain('data-app-settings="hr"');
  });

  it('marks Bảng lương current on its declarations and bank templates, and keeps the role filter on the tabs', () => {
    for (const path of ['hr/payroll', 'hr/declarations', 'hr/bank-templates']) expect(currentMenuItem(`/acme/${path}`), path).toBe('/$slug/hr/payroll');
    expect(TAB_GROUPS.find((g) => g.menu === 'hr/payroll')?.tabs.map((tab) => tab.path)).toEqual(['hr/payroll', 'hr/declarations', 'hr/bank-templates']);
    expect(appOfPath('/acme/hr/declarations')).toBe('hr');
    // The strip draws only what the shell lets the role see (ScreenTabs reads the filtered list): a member gets none of the three tabs.
    const labelsFor = (visibility: { manager: boolean; hrMember: boolean; showAiConnections: boolean }) => ALL_NAV.filter((item) => !isShellItemHidden(item, visibility)).map((item) => item.label as string);
    for (const label of ['payroll', 'declarations', 'bankTemplates', 'recruiting']) {
      expect(labelsFor(member), label).not.toContain(label);
      expect(labelsFor({ manager: true, hrMember: true, showAiConnections: false }), label).toContain(label);
    }
    expect(labelsFor(member)).toContain('hrMy');
  });

  it('finds Bảng kê khai báo and Tuyển dụng in Ctrl K by their names', () => {
    const entries = ALL_NAV.map((item) => ({ id: `go:${item.to}`, group: 'go' as const, label: (viMessages.nav as unknown as Record<string, string>)[item.label] ?? item.label }));
    expect(filterPalette(entries, 'bảng kê khai báo').map((e) => e.id)).toContain('go:/$slug/hr/declarations');
    expect(filterPalette(entries, 'tuyển dụng').map((e) => e.id)).toContain('go:/$slug/hr/recruiting');
  });
});

// Unified Apps & AI Hub (#7771, #13301, #13388): 2 primary sidebar links (Ứng dụng, Đồng nghiệp AI) + bottom-pinned Ngân sách AI (managers) and Kết nối AI & MCP (when enabled).
describe('the unified Apps & AI menu: 2 primary links plus bottom-pinned AI budget & connections (#7771, #13301, #13388)', () => {
  const menuNames = (html: string) =>
    [...html.matchAll(/<section\b[\s\S]*?<\/section>/g)].flatMap((s) =>
      [...s[0].matchAll(/<span class="min-w-0 flex-1 truncate">([^<]*)<\/span>/g)].map((m) => m[1]),
    );
  const manager = { manager: true, hrMember: true, showAiConnections: true };
  const member = { manager: false, hrMember: true, showAiConnections: false };
  const labelsFor = (visibility: { manager: boolean; hrMember: boolean; showAiConnections: boolean }) => ALL_NAV.filter((item) => !isShellItemHidden(item, visibility)).map((item) => item.label as string);

  it('draws 3 primary sidebar links (Ứng dụng, Đồng nghiệp AI, Tự động hóa) plus bottom-pinned Ngân sách AI and Kết nối AI & MCP', () => {
    const html = shell('/acme/apps');
    expect(menuNames(html)).toEqual(['Ứng dụng', 'Đồng nghiệp AI', 'Tự động hóa']);
    expect(html).toContain('href="/acme/apps"');
    expect(html).toContain('href="/acme/agents"');
    expect(html).toContain('href="/acme/ai-flows"');
    expect(html).toContain('href="/acme/ai-usage"');
    expect(html).toContain('href="/acme/ai-connections"');
    expect(html).toContain('data-testid="sidebar-ai-footer"');
    expect(html).toContain('data-testid="sidebar-ai-usage-link"');
    expect(html).toContain('data-testid="sidebar-app-settings-link"');
    expect(html).toContain('data-app-settings="ai"');
    for (const path of ['apps', 'agents', 'ai-flows', 'ai-usage', 'ai-connections']) expect(appOfPath(`/acme/${path}`), path).toBe('ai');
    expect(currentMenuItem('/acme/apps')).toBe('/$slug/apps');
    expect(currentMenuItem('/acme/agents')).toBe('/$slug/agents');
    expect(currentMenuItem('/acme/ai-flows')).toBe('/$slug/ai-flows');
    expect(currentMenuItem('/acme/ai-usage')).toBe('/$slug/ai-usage');
    expect(currentMenuItem('/acme/ai-connections')).toBe('/$slug/ai-connections');
    expect(TAB_GROUPS.find((g) => g.menu === 'agents')).toBeUndefined();
  });

  it('keeps the role and deployment rules: Ứng dụng, Đồng nghiệp AI & Tự động hóa for everyone, budget for managers, Kết nối AI follows MCP', () => {
    expect(labelsFor(manager)).toEqual(expect.arrayContaining(['appsHub', 'agents', 'aiFlows', 'aiUsage', 'aiConnections']));
    expect(labelsFor(member)).toEqual(expect.arrayContaining(['appsHub', 'agents', 'aiFlows']));
    expect(labelsFor(member)).not.toContain('aiUsage');
    expect(labelsFor(member)).not.toContain('aiConnections');
    expect(labelsFor({ ...manager, showAiConnections: false })).not.toContain('aiConnections');
    expect(labelsFor({ ...manager, showAiConnections: false })).toContain('aiUsage');
  });

  it('finds Ứng dụng, Ngân sách AI, and Kết nối AI in Ctrl K by their names', () => {
    const entries = ALL_NAV.map((item) => ({ id: `go:${item.to}`, group: 'go' as const, label: (viMessages.nav as unknown as Record<string, string>)[item.label] ?? item.label }));
    expect(filterPalette(entries, 'ứng dụng').map((e) => e.id)).toContain('go:/$slug/apps');
    expect(filterPalette(entries, 'ngân sách ai').map((e) => e.id)).toContain('go:/$slug/ai-usage');
    expect(filterPalette(entries, 'kết nối ai').map((e) => e.id)).toContain('go:/$slug/ai-connections');
  });
});
