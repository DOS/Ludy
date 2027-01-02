// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11740 & #12674: unified 224px desktop sub-sidebar width across Messenger, Teamwork,
// Settings, Finance, CRM, Marketing, HR, and eSign, plus Settings non-clipping layout constraints.
import { readFileSync } from 'node:fs';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { ALL_NAV, SETTINGS_ITEMS, installedApps } from '../src/lib/apps.ts';
import {
  DESKTOP_SUB_SIDEBAR_DEFAULT_WIDTH,
  DESKTOP_SUB_SIDEBAR_LG_WIDTH_CLASS,
  DESKTOP_SUB_SIDEBAR_WIDTH_CLASS,
} from '../src/lib/sidebar-rail.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const loc = vi.hoisted(() => ({ pathname: '/acme/settings', hash: '' }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve(undefined) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: client.current, errorMessage: (e: unknown) => String(e), isStepUpRequired: () => false, apiFetch: () => undefined };
});
vi.mock('../src/lib/auth.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), getConfig: () => ({ mcpEnabled: false }) }));
vi.mock('../src/lib/api-base.ts', () => ({ serverOrigin: () => 'https://app.ludy.vn' }));
vi.mock('../src/lib/org-modules.ts', () => ({ installedModules: () => ['kernel', 'finance', 'social', 'crm', 'meetings', 'projects', 'notes', 'hr', 'sign'], useModulesVersion: () => 0 }));
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useLocation: () => ({ pathname: loc.pathname, hash: loc.hash, searchStr: '' }),
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => ({}),
  useNavigate: () => () => Promise.resolve(),
  Link: ({ to, children, className }: { to: string; children: unknown; className?: string }) => (
    <a href={to} className={className}>
      {children as never}
    </a>
  ),
}));
vi.mock('../src/routes/legal-entities.tsx', () => ({ LegalEntitiesCard: () => <div data-card="legal-entities" /> }));
vi.mock('../src/routes/settings/tax-lookup-switch-card.tsx', () => ({ TaxLookupSwitchCard: () => <div data-card="tax-lookup-switch" /> }));

const { ShellNav } = await import('../src/components/app-nav.tsx');
const { SettingsOrgPage } = await import('../src/routes/settings/pages.tsx');

describe('Unified desktop sub-sidebar width and Settings non-clipping (#11740, #12674)', () => {
  it('shares the exact 224px default desktop sub-sidebar width between org-layout and Messenger with bounded resize handles (#11740, #12674, #14472)', () => {
    expect(DESKTOP_SUB_SIDEBAR_DEFAULT_WIDTH).toBe(224);
    expect(DESKTOP_SUB_SIDEBAR_WIDTH_CLASS).toBe('w-56');
    expect(DESKTOP_SUB_SIDEBAR_LG_WIDTH_CLASS).toBe('lg:w-56');

    const orgLayout = readFileSync(new URL('../src/routes/org-layout.tsx', import.meta.url), 'utf8');
    expect(orgLayout).toContain('DESKTOP_SUB_SIDEBAR_DEFAULT_WIDTH');
    expect(orgLayout).toContain('SidebarResizeHandle');
    expect(orgLayout).not.toContain('w-48 border-r border-sidebar-border');
    expect(orgLayout).not.toContain('flex min-h-0 w-48 flex-1 flex-col');
    expect(orgLayout).toContain('mx-auto w-full min-w-0 flex-1');

    const messenger = readFileSync(new URL('../src/routes/messenger.tsx', import.meta.url), 'utf8');
    expect(messenger).toContain('DESKTOP_SUB_SIDEBAR_DEFAULT_WIDTH');
    expect(messenger).toContain('SidebarResizeHandle');
    expect(messenger).not.toContain('lg:w-72');
    // Mobile touch targets and pane toggling remain intact.
    expect(messenger).toContain('min-h-11');
    expect(messenger).toContain("effectiveMobilePane === 'channels' ? 'block' : 'hidden'");

    // Vy drawer docked geometry stays independent and unaffected.
    const vyDrawer = readFileSync(new URL('../src/components/vy-drawer.tsx', import.meta.url), 'utf8');
    expect(vyDrawer).toContain('w-[380px] xl:w-[420px]');
  });

  it('renders full Vietnamese Settings and Teamwork navigation labels inside ShellNav', () => {
    const allApps = installedApps(['kernel', 'finance', 'social', 'crm', 'meetings', 'projects', 'notes', 'hr', 'sign']);
    const qc = client.current;
    qc.clear();

    loc.pathname = '/acme/settings';
    const settingsHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <ShellNav
            slug="acme"
            apps={allApps}
            app={null}
            settingsItems={SETTINGS_ITEMS}
            visibleNav={ALL_NAV}
            badges={{}}
            mode="sidebar"
            orgs={[]}
            email={undefined}
            onOpenPalette={() => {}}
            paletteKeys="⌘K"
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(settingsHtml).toContain('Thành viên &amp; quyền');
    expect(settingsHtml).toContain('Dữ liệu &amp; quyền riêng tư');
    expect(settingsHtml).toContain('Chung &amp; Giao diện');
    expect(settingsHtml).toContain('Phím tắt &amp; Giới thiệu');

    loc.pathname = '/acme/tasks';
    const workHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <ShellNav
            slug="acme"
            apps={allApps}
            app="work"
            settingsItems={SETTINGS_ITEMS}
            visibleNav={ALL_NAV}
            badges={{}}
            mode="sidebar"
            orgs={[]}
            email={undefined}
            onOpenPalette={() => {}}
            paletteKeys="⌘K"
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(workHtml).toContain('Việc');
    expect(workHtml).toContain('Dự án');
    expect(workHtml).toContain('Tùy chỉnh điều hướng');
    // Desktop nav rows use 36px height (md:min-h-9) while keeping 44px mobile targets (min-h-11) and crisp active pill (#12674).
    expect(workHtml).toContain('md:min-h-9');
    expect(workHtml).toContain('min-h-11');
    expect(workHtml).toContain('bg-primary/10 font-medium text-primary hover:bg-primary/15 hover:text-primary dark:bg-foreground/10 dark:text-foreground');
  });

  it('applies single-column min-w-0 grid constraints and text wrapping on /{org}/settings', () => {
    loc.pathname = '/acme/settings';
    const qc = client.current;
    qc.clear();
    qc.setQueryData(['org', 'get'], {
      slug: 'acme-very-long-organization-slug-example',
      name: 'Công ty TNHH Giải pháp Công nghệ và Dịch vụ Số Acme Việt Nam',
      role: 'owner',
      countryCode: 'VN',
      localizationPack: 'vn',
      baseCurrency: 'VND',
      members: [{ userId: 'u1', email: 'owner@example.com', displayName: 'An', role: 'owner' }],
      address: 'Tầng 12, Tòa nhà Vietcombank, 198 Trần Quang Khải, Hoàn Kiếm, Hà Nội',
      contactEmail: 'accounting.department.invoices@example.com',
      inboundAddress: 'invoices+acme-very-long-organization-slug-example@example.com',
      inboundDroppedCount: 0,
      taxCode: '0101234567',
      vatFilingPeriod: 'quarter',
      approvalPreset: 'founder',
    });
    qc.setQueryData(['me', 'get'], { userId: 'u1', orgs: [] });
    qc.setQueryData(['org', 'taxProfile'], { obligations: ['vat_return', 'pit_withholding'], pitFilingPeriod: 'month', fiscalYearEndMonth: 12 });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SettingsOrgPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-slot="page-canvas"');
    expect(html).toContain('min-w-0 w-full space-y-6');
    expect(html).toContain('grid w-full min-w-0 max-w-4xl grid-cols-1 gap-6 *:min-w-0');
    expect(html).toContain('break-words');
    expect(html).toContain('break-all');
  });
});
