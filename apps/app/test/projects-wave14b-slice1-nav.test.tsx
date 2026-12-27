// SPDX-License-Identifier: AGPL-3.0-only
// Wave 14B Slice 1 (#6946): opt-in full-bleed workspace helper, nested Projects sidebar under Dự án,
// and Plane-style Customize navigation (Tabbed vs Accordion sidebar mode).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { installedApps } from '../src/lib/apps.ts';
import {
  activeProjectIdFromPath,
  isFullBleedWorkspacePath,
} from '../src/lib/project-nav-prefs.ts';
import { parseProjectViewParam } from '../src/lib/projects.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  pathname: '/acme/projects/p-1',
  searchStr: '',
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: Object.keys(MODULE_SCREENS),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children: React.ReactNode;
  } & Record<string, unknown>) => {
    const { activeOptions: _a, search: _s, ...anchor } = rest;
    let href = to.replace('$slug', params?.slug ?? '');
    if (params?.id) href = href.replace('$id', params.id);
    return (
      <a href={href} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: state.pathname, searchStr: state.searchStr }),
  useNavigate: () => () => Promise.resolve(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: String,
  };
});

const { ShellNav, isProjectWorkItemsView } = await import('../src/components/app-nav.tsx');

describe('Wave 14B Slice 1: full-bleed path & nested Projects sidebar', () => {
  it('enables full-bleed on Teamwork list/workspace routes and keeps detail and non-Teamwork routes capped', () => {
    expect(isFullBleedWorkspacePath('/acme/projects/11111111-1111-4111-8111-111111111111')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/projects/p-1/')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/projects')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/projects/')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/tasks')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/meetings')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/tasks/task-1')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/meetings/m-1')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/overview')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/settings')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/accounting')).toBe(false);
  });

  it('extracts activeProjectIdFromPath and parses view query params', () => {
    expect(activeProjectIdFromPath('/acme/projects/proj-42')).toBe('proj-42');
    expect(activeProjectIdFromPath('/acme/projects')).toBeNull();
    expect(activeProjectIdFromPath('/acme/tasks/task-1')).toBeNull();

    expect(parseProjectViewParam('board')).toBe('board');
    expect(parseProjectViewParam('list')).toBe('list');
    expect(parseProjectViewParam('table')).toBe('table');
    expect(parseProjectViewParam('calendar')).toBe('calendar');
    expect(parseProjectViewParam('timeline')).toBe('timeline');
    expect(parseProjectViewParam('triage')).toBe('triage');
    expect(parseProjectViewParam('notes')).toBe('notes');
    expect(parseProjectViewParam('time')).toBe('time');
    expect(parseProjectViewParam('analytics')).toBe('analytics');
    expect(parseProjectViewParam('portal')).toBe('portal');
    expect(parseProjectViewParam('unknown')).toBeUndefined();
    expect(parseProjectViewParam(null)).toBeUndefined();

    expect(isProjectWorkItemsView(null)).toBe(true);
    expect(isProjectWorkItemsView('board')).toBe(true);
    expect(isProjectWorkItemsView('list')).toBe(true);
    expect(isProjectWorkItemsView('table')).toBe(true);
    expect(isProjectWorkItemsView('calendar')).toBe(true);
    expect(isProjectWorkItemsView('timeline')).toBe(true);
    expect(isProjectWorkItemsView('analytics')).toBe(false);
    expect(isProjectWorkItemsView('comms')).toBe(false);

    expect(renderToStaticMarkup(<ProjectIcon name="table" />)).toContain('data-slot="project-icon"');
    expect(renderToStaticMarkup(<ProjectIcon name="gantt" />)).toContain('data-slot="project-icon"');
  });

  it('renders active projects nested directly under Dự án and Customize navigation trigger in Ludy Cộng tác', () => {
    // The English copy is asserted below, so the locale is pinned rather than read from the runtime's navigator.languages (Bun has none, #2872).
    setActiveLocale('en');
    state.pathname = '/acme/projects/p-1';
    const apps = installedApps(Object.keys(MODULE_SCREENS) as Array<keyof typeof MODULE_SCREENS>);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <ShellNav
            slug="acme"
            apps={apps}
            app="teamwork"
            badges={{}}
            sidebarProjects={[
              { id: 'p-1', name: 'Quyết toán Quý IV' },
              { id: 'p-2', name: 'Triển khai Website' },
            ]}
            notesEnabled={true}
            orgs={[{ orgId: 'org-1', slug: 'acme', name: 'Acme' }]}
            email="owner@example.com"
            onOpenPalette={() => {}}
            paletteKeys="⌘ K"
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="sidebar-projects-toggle"');
    expect(html).toContain('data-testid="sidebar-projects-list"');
    expect(html).toContain('data-testid="sidebar-project-item-p-1"');
    expect(html).toContain('Quyết toán Quý IV');
    expect(html).toContain('data-testid="sidebar-project-item-p-2"');
    expect(html).toContain('Triển khai Website');
    expect(html).toContain('data-testid="project-nav-customize-trigger"');
    expect(html).toContain('Customize navigation');
    // Default mode is tabbed: accordion sub-items are not rendered under projects yet.
    expect(html).not.toContain('data-testid="sidebar-project-accordion-p-1"');
  });
});
