// SPDX-License-Identifier: AGPL-3.0-only
// The "Thêm" group at the foot of an app menu (lean navigation F1, #4790). The real manifests flag Hàng hóa and Sổ sách in Tài chính (F2, #4792), Lịch hẹn, Quảng cáo and Báo cáo in Engage (F5, #4795), Tuyển dụng in
// Nhân sự (F6, #4796) and Xác minh tệp in eSign (F7, #4797). Everything here is the real shell code and the real manifests: the menus, the current-item marker, the palette's list, the role filter.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({ client: null as unknown as QueryClient, pathname: '/o/acme/overview' }));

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
      ['/o/$slug/stock', 'stock', true],
      ['/o/$slug/journal', 'journal', true],
    ]);
    expect(finance?.groups[0]?.items.map((i) => i.label)).toEqual(['accountingOverview', 'documents', 'salesInvoices', 'vendors', 'bank', 'tax']);
    expect(APPS.find((a) => a.id === 'hr')?.groups.at(-1)).toMatchObject({ id: 'more', items: [{ label: 'recruiting' }] });
    expect(APPS.find((a) => a.id === 'sign')?.groups.map((g) => [g.id, g.items.map((i) => i.label)])).toEqual([
      ['sign', ['signEnvelopes', 'signTemplates', 'signVerify', 'signSettings']],
    ]);
  });

  it('draws no `more` group in an app with no flagged item', () => {
    for (const app of APPS.filter((a) => a.id !== 'finance' && a.id !== 'hr')) expect(app.groups.map((g) => g.id), app.id).not.toContain('more');
  });

  it('keeps the address, the app and the current-item marker of a flagged item', () => {
    expect(appOfPath('/o/acme/journal')).toBe('finance');
    expect(appOfPath('/o/acme/hr/recruiting')).toBe('hr');
    expect(currentMenuItem('/o/acme/journal')).toBe('/o/$slug/journal');
    expect(currentMenuItem('/o/acme/journal/')).toBe('/o/$slug/journal');
    expect(currentMenuItem('/o/acme/ledger')).toBe('/o/$slug/journal'); // its tab keeps its menu item
    expect(currentMenuItem('/o/acme/marketplace')).toBe('/o/$slug/stock');
    expect(currentMenuItem('/o/acme/hr/recruiting')).toBe('/o/$slug/hr/recruiting');
  });

  it('keeps a flagged item in Ctrl K, found by its name and its keywords', () => {
    expect(ALL_NAV.map((i) => i.to)).toContain('/o/$slug/journal');
    expect(ALL_NAV.map((i) => i.to)).toContain('/o/$slug/hr/recruiting');
    const entries = ALL_NAV.map((item) => ({ id: `go:${item.to}`, group: 'go' as const, label: viMessages.nav[item.label as 'tax'], ...(NAV_KEYWORDS[item.label] ? { keywords: NAV_KEYWORDS[item.label] } : {}) }));
    expect(filterPalette(entries, 'bút toán').map((e) => e.id)).toContain('go:/o/$slug/journal');
    expect(filterPalette(entries, 'so sach').map((e) => e.id)).toContain('go:/o/$slug/journal');
    expect(filterPalette(entries, 'hàng hóa').map((e) => e.id)).toContain('go:/o/$slug/stock');
    expect(filterPalette(entries, 'tuyển dụng').map((e) => e.id)).toContain('go:/o/$slug/hr/recruiting');
  });

  it('still lets the role and the installed modules decide what shows (`isShellItemHidden`, the module filter)', () => {
    // A member who is no manager: Nhân sự is only the staff portal, so the flagged Tuyển dụng is gone with its `more` group.
    const member = visibleApps(apps, { manager: false, hrMember: true, showAiConnections: false });
    expect(member.find((a) => a.id === 'hr')?.groups.map((g) => g.id)).toEqual(['people']);
    expect(member.find((a) => a.id === 'hr')?.groups[0]?.items.map((i) => i.label)).toEqual(['hrMy']);
    // The manager keeps it, last.
    expect(visibleApps(apps, owner).find((a) => a.id === 'hr')?.groups.at(-1)?.id).toBe('more');
    // Finance off: no Tài chính, so no flagged Thuế; Nhân sự off: no Tuyển dụng.
    expect(installedApps(['kernel', 'hr']).some((a) => a.id === 'finance')).toBe(false);
    expect(installedApps(['kernel', 'finance']).find((a) => a.id === 'finance')?.groups.at(-1)?.id).toBe('more');
    // An app opens on its first screen, never on a flagged one.
    expect(apps.find((a) => a.id === 'finance')?.home).toBe('/o/$slug/accounting');
    expect(visibleApps(apps, owner).find((a) => a.id === 'hr')?.home).toBe('/o/$slug/hr/employees');
  });
});

describe('the menu: a collapsed "Thêm" group at the foot, open on one of its screens', () => {
  it('draws the group last in the Tài chính menu, closed, its list out of the tab order', () => {
    const html = shell('/o/acme/accounting');
    const button = moreButton(html);
    expect(button).toContain('aria-expanded="false"');
    expect(button).toContain('type="button"');
    expect(html).toContain('<span>Thêm</span>');
    expect(moreList(html)).toContain('hidden');
    // The flagged item is in the document (the list is hidden, not removed) and is the last link of the menu.
    expect(html.lastIndexOf('href="/o/acme/journal"')).toBeGreaterThan(html.indexOf('href="/o/acme/stock"'));
    expect(html.indexOf('<span>Thêm</span>')).toBeGreaterThan(html.indexOf('href="/o/acme/vat"'));
    expect(html.indexOf('<span>Thêm</span>')).toBeLessThan(html.indexOf('href="/o/acme/stock"'));
  });

  it('opens the group on one of its screens, with that item marked current', () => {
    for (const [path, item] of [['/o/acme/stock', 'stock'], ['/o/acme/marketplace', 'stock'], ['/o/acme/journal', 'journal'], ['/o/acme/ledger', 'journal'], ['/o/acme/fixed-assets', 'journal'], ['/o/acme/journal/opening-balances', 'journal']] as const) {
      const html = shell(path);
      expect(moreButton(html), path).toContain('aria-expanded="true"');
      expect(moreList(html), path).not.toContain('hidden');
      expect(html, path).toMatch(new RegExp(`<a href="/o/acme/${item}"[^>]*aria-current="page"`));
    }
  });

  it('names the button as the group and links the list to it', () => {
    const html = shell('/o/acme/accounting');
    const labelId = /<section[^>]*aria-labelledby="([^"]*-more)"/.exec(html)?.[1];
    expect(labelId).toBeDefined();
    expect(moreButton(html)).toContain(`id="${labelId}"`);
    expect(moreButton(html)).toContain(`aria-controls="${labelId}-list"`);
    expect(moreList(html)).toContain(`id="${labelId}-list"`);
  });

  it('has 44px targets on a phone: the button and the rows, in the drawer too', () => {
    for (const mode of ['sidebar', 'drawer'] as const) {
      const html = shell('/o/acme/journal', 'vi', mode);
      expect(moreButton(html), mode).toMatch(/class="[^"]*\bmin-h-11\b[^"]*\bmd:min-h-0\b/);
      expect(html, mode).toMatch(/<a href="\/o\/acme\/journal"[^>]*class="[^"]*\bmin-h-11\b/);
      expect(html, mode).toMatch(/<a href="\/o\/acme\/stock"[^>]*class="[^"]*\bmin-h-11\b/);
      expect(moreButton(html), mode).toContain('focus-visible:ring-3');
    }
  });

  it('draws one icon for the toggle, none extra on a plain flagged item beyond its own', () => {
    const html = shell('/o/acme/hr/recruiting');
    const section = html.slice(html.indexOf('-more"'), html.indexOf('</section>', html.indexOf('-more"')));
    expect(section.match(/<svg/g)?.length).toBe(2); // the chevron and one icon for the recruiting item
  });

  it('draws no group in an app with no flagged item, and none on the rail', () => {
    const html = shell('/o/acme/tasks');
    expect(html).not.toContain('<span>Thêm</span>');
    expect(html).not.toContain('-more-list');
    // On the rail (an org screen with no app menu) there is no group either: the rail lists apps only.
    const railOnly = shell('/o/acme/overview');
    expect(railOnly).not.toContain('<span>Thêm</span>');
    expect(railOnly).not.toContain('href="/o/acme/journal"');
  });

  it('puts a dot on the closed button when a folded item has a count, and none once it is open', () => {
    const closed = shell('/o/acme/accounting', 'vi', 'sidebar', apps, { stock: 3 });
    expect(closed).toMatch(/<span>Thêm<\/span><span class="ml-auto size-2 rounded-full bg-primary"/);
    expect(shell('/o/acme/accounting')).not.toContain('ml-auto size-2');
    expect(shell('/o/acme/stock', 'vi', 'sidebar', apps, { stock: 3 })).not.toContain('ml-auto size-2');
  });

  it('says "More" in English', () => {
    const html = shell('/o/acme/accounting', 'en');
    expect(html).toContain('<span>More</span>');
    expect(enMessages.nav.groups.more).toBe('More');
    expect(viMessages.nav.groups.more).toBe('Thêm');
  });

  it('shows the items of an app whose only group is "Thêm" plain, with no toggle', () => {
    const onlyMore = [{ id: 'hr' as const, home: '/o/$slug/hr/recruiting' as const, groups: [{ id: 'more' as const, items: apps.find((a) => a.id === 'hr')!.groups.at(-1)!.items }] }];
    const html = shell('/o/acme/hr/recruiting', 'vi', 'sidebar', onlyMore);
    expect(html).toContain('href="/o/acme/hr/recruiting"');
    expect(html).not.toContain('-more-list');
    expect(html).not.toContain('hidden=""');
  });

  it('shows all 4 eSign screens directly in the left sidebar with no "Thêm" group (#7216)', () => {
    const envelopes = shell('/o/acme/sign/envelopes');
    expect(envelopes).toContain('href="/o/acme/sign/envelopes"');
    expect(envelopes).toContain('href="/o/acme/sign/templates"');
    expect(envelopes).toContain('href="/o/acme/sign/verify"');
    expect(envelopes).toContain('href="/o/acme/sign/settings"');
    expect(moreButton(envelopes)).toBe('');
    expect(envelopes).toMatch(/<a href="\/o\/acme\/sign\/envelopes"[^>]*aria-current="page"/);

    const templates = shell('/o/acme/sign/templates');
    expect(templates).toMatch(/<a href="\/o\/acme\/sign\/templates"[^>]*aria-current="page"/);
    expect(moreButton(templates)).toBe('');

    const verify = shell('/o/acme/sign/verify');
    expect(verify).toMatch(/<a href="\/o\/acme\/sign\/verify"[^>]*aria-current="page"/);
    expect(moreButton(verify)).toBe('');

    const settings = shell('/o/acme/sign/settings');
    expect(settings).toMatch(/<a href="\/o\/acme\/sign\/settings"[^>]*aria-current="page"/);
    expect(moreButton(settings)).toBe('');
  });
});

// Tài chính (lean nav F2, #4792): the menu names the money jobs, with the old screens as tabs and in Ctrl K.
describe('the Tài chính menu: Tổng quan, Chứng từ, Bán hàng, Mua hàng, Ngân hàng, Thuế, and "Thêm" (Hàng hóa, Sổ sách)', () => {
  const menuNames = (html: string) =>
    [...html.matchAll(/<section\b[\s\S]*?<\/section>/g)].flatMap((s) =>
      [...s[0].matchAll(/<span class="min-w-0 flex-1 truncate">([^<]*)<\/span>/g)].map((m) => m[1]),
    );

  it('draws one group of the jobs by name with 5 collapsible Finance trees collapsed by default (#7886), then "Thêm" with stock and books, and no group heading', () => {
    const html = shell('/o/acme/accounting');
    expect(menuNames(html)).toEqual(['Tổng quan tài chính', 'Chứng từ', 'Bán hàng', 'Mua hàng', 'Ngân hàng', 'Thuế', 'Hàng hóa', 'Sổ sách']);
    expect(html).not.toMatch(/<p id="[^"]*-(sell|buy|ledger)"/);
    expect(html).not.toContain('Sổ sách &amp; Thuế');
    for (const group of ['documents', 'sales', 'tax', 'stock', 'books']) {
      expect(html, group).toContain(`data-testid="sidebar-finance-${group}-toggle"`);
      expect(html, group).not.toContain(`data-testid="sidebar-finance-${group}-list"`);
    }
    for (const gone of ['customers', 'ledger', 'fixed-assets', 'payment-reminders', 'vouchers']) expect(html, gone).not.toContain(`href="/o/acme/${gone}"`);
    expect(Object.keys(viMessages.nav.groups).sort()).toEqual(['crm', 'inbox', 'marketing', 'more', 'reports']);
    expect(Object.keys(enMessages.nav.groups).sort()).toEqual(['crm', 'inbox', 'marketing', 'more', 'reports']);
  });

  it('names them in English too', () => {
    expect(menuNames(shell('/o/acme/accounting', 'en'))).toEqual(['Finance overview', 'Documents', 'Sales', 'Purchases', 'Bank', 'Tax', 'Stock', 'Ledgers']);
  });

  it('opens Bán hàng on the sales invoices and Sổ sách on the journal, and marks them current for every tab and screen under them', () => {
    const menu = (path: string) => currentMenuItem(`/o/acme/${path}`);
    for (const path of ['sales-invoices', 'sales-invoices/0190-abc', 'customers', 'customers/0190-abc', 'payment-reminders']) expect(menu(path), path).toBe('/o/$slug/sales-invoices');
    for (const path of ['journal', 'journal/opening-balances', 'ledger', 'fixed-assets', 'budgets']) expect(menu(path), path).toBe('/o/$slug/journal');
    // Phiếu thu chi is the third tab of Chứng từ (F3, #4793): the item stays current on it, and it keeps its address and its app.
    for (const path of ['inbox', 'documents', 'vouchers']) expect(menu(path), path).toBe('/o/$slug/inbox');
    expect(TAB_GROUPS.find((g) => g.menu === 'inbox')?.tabs.map((tab) => tab.path)).toEqual(['inbox', 'documents', 'vouchers']);
    expect(appOfPath('/o/acme/vouchers')).toBe('finance');
    expect(menu('vendors')).toBe('/o/$slug/vendors');
    expect(menu('bank')).toBe('/o/$slug/bank');
    expect(menu('bank/matched')).toBe('/o/$slug/bank');
    for (const [group, tabs] of [['sales-invoices', ['sales-invoices', 'customers', 'payment-reminders']], ['journal', ['journal', 'ledger', 'fixed-assets', 'budgets']]] as const) {
      expect(TAB_GROUPS.find((g) => g.menu === group)?.tabs.map((tab) => tab.path)).toEqual(tabs);
      for (const tab of tabs) expect(tabGroupOfPath(`/o/acme/${tab}`)?.menu, tab).toBe(group);
    }
    // The drawer shows the same menu, and the tab strip's links are the screens' own addresses.
    expect(menuNames(shell('/o/acme/customers', 'vi', 'drawer'))).toContain('Bán hàng');
  });

  it('finds every moved screen in Ctrl K by its old name, and the jobs by the new names', () => {
    const entriesIn = (messages: Record<string, string>) =>
      ALL_NAV.map((item) => ({ id: `go:${item.to}`, group: 'go' as const, label: paletteName(item.label, (key) => messages[key] ?? key), ...(NAV_KEYWORDS[item.label] ? { keywords: NAV_KEYWORDS[item.label] } : {}) }));
    const entries = entriesIn(viMessages.nav as unknown as Record<string, string>);
    const finds = (query: string) => filterPalette(entries, query).map((e) => e.id);
    expect(finds('phiếu thu chi')).toContain('go:/o/$slug/vouchers');
    expect(finds('khách hàng')).toContain('go:/o/$slug/customers');
    expect(finds('nhắc thu nợ')).toContain('go:/o/$slug/payment-reminders');
    expect(finds('nhà cung cấp')).toContain('go:/o/$slug/vendors');
    expect(finds('bút toán')).toContain('go:/o/$slug/journal');
    expect(finds('sổ sách')).toEqual(expect.arrayContaining(['go:/o/$slug/ledger', 'go:/o/$slug/journal']));
    expect(finds('tài sản')).toContain('go:/o/$slug/fixed-assets');
    expect(finds('hóa đơn bán ra')).toContain('go:/o/$slug/sales-invoices');
    expect(finds('sao kê')).toContain('go:/o/$slug/bank');
    expect(finds('ngân hàng')).toContain('go:/o/$slug/bank');
    expect(finds('bán hàng')).toContain('go:/o/$slug/sales-invoices');
    expect(finds('mua hàng')).toContain('go:/o/$slug/vendors');
    // The Settings page of the same name (Bán hàng, the deal board) does not take the first place from the menu item of that name, and the old English name still finds the bank.
    expect(finds('bán hàng')[0]).toBe('go:/o/$slug/sales-invoices');
    expect(finds('mua hàng')[0]).toBe('go:/o/$slug/vendors');
    expect(filterPalette(entriesIn(enMessages.nav as unknown as Record<string, string>), 'bank statements').map((e) => e.id)).toContain('go:/o/$slug/bank');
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

  it('draws four items, with no Việc của tôi or Việc nhóm link, and Việc current on both screens and in any case', () => {
    expect(menuNames(shell('/o/acme/tasks'))).toEqual(['Việc', 'Dự án', 'Ghi chú', 'Cuộc họp']);
    expect(menuNames(shell('/o/acme/tasks', 'en'))).toEqual(['Tasks', 'Projects', 'Notes', 'Meetings']);
    for (const path of ['tasks', 'tasks/0190-abc', 'my-work', 'MY-WORK', 'My-Work/']) expect(currentMenuItem(`/o/acme/${path}`), path).toBe('/o/$slug/tasks');
    expect(appOfPath('/o/acme/my-work')).toBe('teamwork');
    expect(TAB_GROUPS.find((g) => g.menu === 'tasks')?.tabs.map((tab) => tab.path)).toEqual(['tasks', 'my-work']);
    expect(shell('/o/acme/my-work')).not.toContain('href="/o/acme/my-work"');
  });

  it('finds both screens by their old names and by their tab names, in both languages', () => {
    const vi = viMessages.nav as unknown as Record<string, string>;
    const en = enMessages.nav as unknown as Record<string, string>;
    expect(finds(vi, 'việc nhóm')).toContain('go:/o/$slug/tasks');
    expect(finds(vi, 'cả nhóm')).toContain('go:/o/$slug/tasks');
    expect(finds(vi, 'việc của tôi')).toContain('go:/o/$slug/my-work');
    expect(finds(vi, 'của tôi')).toContain('go:/o/$slug/my-work');
    expect(finds(en, 'mine')).toContain('go:/o/$slug/my-work');
    expect(finds(en, 'my work')).toContain('go:/o/$slug/my-work');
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

  it('draws CRM (Hộp thư, CRM) and Marketing (Marketing, Báo cáo) grouped sections with headings and no Thêm fold', () => {
    const crmHtml = shell('/o/acme/social/inbox');
    const mktHtml = shell('/o/acme/social');
    expect(menuNames(crmHtml)).toEqual([
      'Hội thoại',
      'Mới',
      'Đang chờ',
      'Đã xong',
      'Liên hệ',
      'Người liên hệ',
      'Công ty',
      'Cơ hội',
      'Lịch hẹn',
    ]);
    expect(menuNames(mktHtml)).toEqual([
      'Bài đăng',
      'Lịch đăng',
      'Thông báo bài đăng',
      'Kênh đã kết nối',
      'Ý tưởng',
      'Trang bio',
      'Nguồn tin',
      'Quảng cáo',
      'Số liệu QC',
      'Chiến dịch QC',
      'Báo cáo',
    ]);
    expect(menuNames(shell('/o/acme/social/inbox', 'en'))).not.toContain('Engage');
    for (const group of ['inbox', 'crm']) {
      expect(crmHtml, group).toMatch(new RegExp(`<p id="[^"]*-${group}"`));
    }
    for (const group of ['marketing', 'reports']) {
      expect(mktHtml, group).toMatch(new RegExp(`<p id="[^"]*-${group}"`));
    }
    expect(moreButton(crmHtml)).toBe('');
    expect(moreButton(mktHtml)).toBe('');
    expect(crmHtml).toContain('href="/o/acme/companies"');
    expect(mktHtml).toContain('href="/o/acme/social/notifications"');
    expect(mktHtml).toContain('href="/o/acme/ads/campaigns"');
    expect(Object.keys(viMessages.nav.groups).sort()).toEqual(['crm', 'inbox', 'marketing', 'more', 'reports']);
  });

  it('marks Liên hệ and Bài đăng current on their tabs and sub-screens, and keeps all four groups visible', () => {
    for (const path of ['contacts', 'contacts/import', 'companies']) expect(currentMenuItem(`/o/acme/${path}`), path).toBe('/o/$slug/contacts');
    for (const path of ['social', 'social/new', 'social/notifications']) expect(currentMenuItem(`/o/acme/${path}`), path).toBe('/o/$slug/social');
    expect(currentMenuItem('/o/acme/social/inbox')).toBe('/o/$slug/social/inbox');
    expect(TAB_GROUPS.find((g) => g.menu === 'contacts')?.tabs.map((tab) => tab.path)).toEqual(['contacts', 'companies']);
    expect(TAB_GROUPS.find((g) => g.menu === 'social')?.tabs.map((tab) => tab.path)).toEqual(['social', 'social/notifications']);
    for (const path of ['/o/acme/bookings', '/o/acme/ads', '/o/acme/ads/campaigns', '/o/acme/reports']) expect(moreButton(shell(path)), path).toBe('');
    expect(appOfPath('/o/acme/companies')).toBe('crm');
    expect(appOfPath('/o/acme/social/notifications')).toBe('marketing');
  });

  it('keeps the dot on Marketing in the app list for unread post updates (#7972, #8777)', () => {
    const dot = (html: string) => html.split('size-2 shrink-0 rounded-full bg-primary').length - 1;
    expect(dot(shell('/o/acme/overview'))).toBe(0);
    expect(dot(shell('/o/acme/overview', 'vi', 'sidebar', apps, {}, { marketing: true }))).toBe(1);
  });

  it('finds every moved screen in Ctrl K by its old name', () => {
    expect(finds('người liên hệ')).toContain('go:/o/$slug/contacts');
    expect(finds('công ty')).toContain('go:/o/$slug/companies');
    expect(finds('cập nhật bài đăng')).toContain('go:/o/$slug/social/notifications');
    expect(finds('engage')).toContain('go:/o/$slug/social');
    expect(finds('bài đăng')).toContain('go:/o/$slug/social');
    expect(finds('lịch hẹn')).toContain('go:/o/$slug/bookings');
    expect(finds('quảng cáo')).toContain('go:/o/$slug/ads');
    expect(finds('báo cáo')).toContain('go:/o/$slug/reports');
  });
});

// Nhân sự (lean nav F6, #4796): Bảng kê khai báo is a tab of Bảng lương, and Tuyển dụng is in "Thêm"; Cổng nhân viên stays the one item a member sees.
describe('the Nhân sự menu: Nhân viên, Chấm công, Bảng lương, Cổng nhân viên, and "Thêm" (Tuyển dụng)', () => {
  const menuNames = (html: string) =>
    [...html.matchAll(/<section\b[\s\S]*?<\/section>/g)].flatMap((s) =>
      [...s[0].matchAll(/<span class="min-w-0 flex-1 truncate">([^<]*)<\/span>/g)].map((m) => m[1]),
    );
  const member = { manager: false, hrMember: true, showAiConnections: false };

  it('draws four items and Tuyển dụng under "Thêm" for a manager, and Cổng nhân viên alone for a member', () => {
    expect(menuNames(shell('/o/acme/hr/employees'))).toEqual(['Nhân viên', 'Chấm công', 'Bảng lương', 'Cổng nhân viên', 'Tuyển dụng']);
    expect(menuNames(shell('/o/acme/hr/my', 'vi', 'sidebar', visibleApps(apps, member)))).toEqual(['Cổng nhân viên']);
    expect(shell('/o/acme/hr/employees')).not.toContain('href="/o/acme/hr/declarations"');
    expect(moreButton(shell('/o/acme/hr/employees'))).toContain('aria-expanded="false"');
    expect(moreButton(shell('/o/acme/hr/recruiting'))).toContain('aria-expanded="true"');
  });

  it('marks Bảng lương current on its declarations and bank templates, and keeps the role filter on the tabs', () => {
    for (const path of ['hr/payroll', 'hr/declarations', 'hr/bank-templates']) expect(currentMenuItem(`/o/acme/${path}`), path).toBe('/o/$slug/hr/payroll');
    expect(TAB_GROUPS.find((g) => g.menu === 'hr/payroll')?.tabs.map((tab) => tab.path)).toEqual(['hr/payroll', 'hr/declarations', 'hr/bank-templates']);
    expect(appOfPath('/o/acme/hr/declarations')).toBe('hr');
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
    expect(filterPalette(entries, 'bảng kê khai báo').map((e) => e.id)).toContain('go:/o/$slug/hr/declarations');
    expect(filterPalette(entries, 'tuyển dụng').map((e) => e.id)).toContain('go:/o/$slug/hr/recruiting');
  });
});

// Ludy AI (#7771): 3 direct sidebar links (Đồng nghiệp AI, Ngân sách for managers, Kết nối AI when MCP is enabled).
describe('the Ludy AI menu: 3 direct sidebar links (#7771)', () => {
  const menuNames = (html: string) =>
    [...html.matchAll(/<section\b[\s\S]*?<\/section>/g)].flatMap((s) =>
      [...s[0].matchAll(/<span class="min-w-0 flex-1 truncate">([^<]*)<\/span>/g)].map((m) => m[1]),
    );
  const manager = { manager: true, hrMember: true, showAiConnections: true };
  const member = { manager: false, hrMember: true, showAiConnections: false };
  const labelsFor = (visibility: { manager: boolean; hrMember: boolean; showAiConnections: boolean }) => ALL_NAV.filter((item) => !isShellItemHidden(item, visibility)).map((item) => item.label as string);

  it('draws 3 direct sidebar links and maps each route to its own menu item in the ai app', () => {
    expect(menuNames(shell('/o/acme/agents'))).toEqual(['Đồng nghiệp AI', 'Ngân sách', 'Kết nối AI']);
    expect(shell('/o/acme/agents')).toContain('href="/o/acme/ai-usage"');
    expect(shell('/o/acme/agents')).toContain('href="/o/acme/ai-connections"');
    for (const path of ['agents', 'ai-usage', 'ai-connections']) expect(appOfPath(`/o/acme/${path}`), path).toBe('ai');
    expect(currentMenuItem('/o/acme/agents')).toBe('/o/$slug/agents');
    expect(currentMenuItem('/o/acme/ai-usage')).toBe('/o/$slug/ai-usage');
    expect(currentMenuItem('/o/acme/ai-connections')).toBe('/o/$slug/ai-connections');
    expect(TAB_GROUPS.find((g) => g.menu === 'agents')).toBeUndefined();
  });

  it('keeps the role and deployment rules: the budget tab is for managers, Kết nối AI follows the MCP setting', () => {
    expect(labelsFor(manager)).toEqual(expect.arrayContaining(['agents', 'aiUsage', 'aiConnections']));
    expect(labelsFor(member)).toContain('agents');
    expect(labelsFor(member)).not.toContain('aiUsage');
    expect(labelsFor(member)).not.toContain('aiConnections');
    expect(labelsFor({ ...manager, showAiConnections: false })).not.toContain('aiConnections');
    expect(labelsFor({ ...manager, showAiConnections: false })).toContain('aiUsage');
  });

  it('finds Ngân sách AI and Kết nối AI in Ctrl K by their names', () => {
    const entries = ALL_NAV.map((item) => ({ id: `go:${item.to}`, group: 'go' as const, label: (viMessages.nav as unknown as Record<string, string>)[item.label] ?? item.label }));
    expect(filterPalette(entries, 'ngân sách ai').map((e) => e.id)).toContain('go:/o/$slug/ai-usage');
    expect(filterPalette(entries, 'kết nối ai').map((e) => e.id)).toContain('go:/o/$slug/ai-connections');
  });
});
