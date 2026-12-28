// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 0B (#7771): PageCanvas, upgraded PageHeader, EntityHeaderBar, AppSidebarTree store,
// TooltipProvider mount in OrgLayout, and raw <dialog> retirement.
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppSidebarTree,
  SIDEBAR_TREE_STORAGE_KEY,
  getSidebarTreeExpanded,
  setSidebarTreeExpanded,
} from '../src/components/app-sidebar-tree.tsx';
import { EntityHeaderBar } from '../src/components/entity-header-bar.tsx';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

const { PageCanvas, PageHeader } = await import('../src/components/ui.tsx');

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Wave 0B unified shell components (#7771)', () => {
  it('renders PageCanvas variants with standardized outer rhythm and widths', () => {
    const def = renderToStaticMarkup(<PageCanvas>Body</PageCanvas>);
    expect(def).toContain('data-slot="page-canvas"');
    expect(def).toContain('data-variant="default"');
    expect(def).toContain('w-full space-y-6');

    const narrow = renderToStaticMarkup(<PageCanvas variant="narrow">Body</PageCanvas>);
    expect(narrow).toContain('max-w-3xl');

    const wide = renderToStaticMarkup(<PageCanvas variant="wide">Body</PageCanvas>);
    expect(wide).toContain('max-w-7xl');

    const full = renderToStaticMarkup(<PageCanvas variant="full">Body</PageCanvas>);
    expect(full).toContain('h-full w-full');
  });

  it('upgrades PageHeader with items-start, InfoPopover deduplication, optional inlineSubtitle, and breadcrumb (#7771, #13506)', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <PageHeader
          title="Hóa đơn bán ra"
          subtitle="Quản lý danh sách hóa đơn phát hành cho khách hàng."
          inlineSubtitle="Kỳ 12/2026"
          breadcrumb={<span>Tài chính / Bán hàng</span>}
          info="Hướng dẫn ngắn"
          infoLabel="Thông tin hóa đơn"
          actions={<button type="button">Tạo mới</button>}
        />
      </IntlProvider>,
    );
    expect(html).toContain('items-start');
    expect(html).not.toContain('items-end');
    expect(html).toContain('max-w-2xl');
    expect(html).toContain('Kỳ 12/2026');
    expect(html).not.toContain('Quản lý danh sách hóa đơn phát hành cho khách hàng.');
    expect(html).toContain('Tài chính / Bán hàng');
    expect(html).toContain('data-slot="info-popover-trigger"');
    expect(html).toContain('aria-label="Thông tin hóa đơn"');
    expect(html).toContain('Tạo mới');
  });

  it('renders EntityHeaderBar sticky single-row header with back, icon, title, badge, tabs, and actions', () => {
    const html = renderToStaticMarkup(
      <EntityHeaderBar
        back={<a href="/back">Back</a>}
        icon={<span data-testid="icon" />}
        title="Dự án Alpha"
        badge={<span>Đang chạy</span>}
        tabs={<nav aria-label="tabs">Board</nav>}
        actions={<button type="button">Chia sẻ</button>}
      />,
    );
    expect(html).toContain('data-slot="entity-header-bar"');
    expect(html).toContain('sticky top-0 z-20 flex min-h-14');
    expect(html).toContain('backdrop-blur-sm');
    expect(html).toContain('Dự án Alpha');
    expect(html).toContain('Đang chạy');
    expect(html).toContain('Board');
    expect(html).toContain('Chia sẻ');
  });

  it('persists AppSidebarTree expand state in a single localStorage map and renders ChevronRight + guide line', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    });

    expect(getSidebarTreeExpanded('demo:tree')).toBe(true);
    setSidebarTreeExpanded('demo:tree', false);
    expect(getSidebarTreeExpanded('demo:tree')).toBe(false);
    expect(JSON.parse(store.get(SIDEBAR_TREE_STORAGE_KEY) ?? '{}')).toEqual({ 'demo:tree': false });

    const html = renderToStaticMarkup(
      <AppSidebarTree
        treeId="demo:open"
        expanded
        toggleLabel="Toggle demo"
        toggleTestId="demo-toggle"
        listTestId="demo-list"
        trigger={<a href="/demo">Demo</a>}
      >
        <li>Child</li>
      </AppSidebarTree>,
    );
    expect(html).toContain('data-testid="demo-toggle"');
    expect(html).toContain('rotate-90');
    expect(html).toContain('data-testid="demo-list"');
    expect(html).toContain('ml-4 flex flex-col gap-0.5 border-l border-sidebar-border pl-2');
    expect(html).toContain('Child');
  });

  it('mounts TooltipProvider in OrgLayout and retires raw <dialog> from app-nav and command-palette', () => {
    const orgLayout = readFileSync(new URL('../src/routes/org-layout.tsx', import.meta.url), 'utf8');
    expect(orgLayout).toContain("from '@ludy/ui/components/tooltip'");
    expect(orgLayout).toContain('<TooltipProvider>');

    const appNav = readFileSync(new URL('../src/components/app-nav.tsx', import.meta.url), 'utf8');
    expect(appNav).toContain("from '@ludy/ui/components/sheet'");
    expect(appNav).not.toContain('<dialog');

    const palette = readFileSync(new URL('../src/components/command-palette.tsx', import.meta.url), 'utf8');
    expect(palette).toContain("from '@ludy/ui/components/dialog'");
    expect(palette).not.toContain('<dialog');
  });
});
