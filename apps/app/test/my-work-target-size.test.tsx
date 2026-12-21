// SPDX-License-Identifier: AGPL-3.0-only
// Regression guard (#10927): My Work task, project, and note links must satisfy WCAG 2.2 AA
// target-size (>= 24px desktop via min-h-6) and Ludy's >= 44px mobile touch-target rule
// (PHONE_TARGET) without putting truncate directly on an inline-flex anchor.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  type MyWorkTask,
  type TodoSourceNote,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { PHONE_TARGET } from '../src/lib/touch-target.ts';

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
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

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        retryOnMount: false,
        staleTime: Infinity,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
    },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: testState.client,
    errorMessage: String,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      to,
      params,
      children,
      ...rest
    }: {
      to: string;
      params?: Record<string, string>;
      children?: ReactNode;
    } & Record<string, unknown>) => {
      const { activeOptions: _a, search: _s, ...anchor } = rest;
      let href = to.replace('$slug', params?.slug ?? '');
      if (params?.id) href = href.replace('$id', params.id);
      return createElement('a', { href, ...anchor }, children);
    },
    useParams: () => ({ slug: 'demo' }),
    useSearch: () => ({}),
    useLocation: () => ({ pathname: '/demo/my-work', searchStr: '' }),
    useNavigate: () => () => Promise.resolve(),
  };
});

const { TaskRow, TaskTableRow, TodoSourceBadge, TodoSourceDetail } = await import('../src/routes/my-work.tsx');

const PHONE_TARGET_TOKENS = PHONE_TARGET.split(/\s+/).filter(Boolean);

function extractAnchor(html: string, href: string): { classes: string[]; innerHtml: string } {
  const escapedHref = href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<a[^>]*href="${escapedHref}"[^>]*>([\\s\\S]*?)</a>`));
  const fullTag = match?.[0];
  const innerHtml = match?.[1];
  expect(fullTag, `expected anchor with href="${href}" in HTML`).toBeDefined();
  expect(innerHtml, `expected inner HTML on anchor href="${href}"`).toBeDefined();
  const classMatch = fullTag?.match(/class="([^"]*)"/);
  const classAttr = classMatch?.[1];
  expect(classAttr, `expected class attribute on anchor href="${href}"`).toBeDefined();
  return {
    classes: (classAttr ?? '').split(/\s+/).filter(Boolean),
    innerHtml: innerHtml ?? '',
  };
}

function assertTouchTargetLink(
  html: string,
  href: string,
  expectedText: string,
  expectedMinWidthClass: string,
) {
  const { classes, innerHtml } = extractAnchor(html, href);
  expect(classes).toContain('inline-flex');
  expect(classes).toContain(expectedMinWidthClass);
  expect(classes).toContain('max-w-full');
  expect(classes).toContain('items-center');
  expect(classes).toContain('min-h-6');
  for (const token of PHONE_TARGET_TOKENS) {
    expect(classes).toContain(token);
  }
  // Do not put truncate directly on an inline-flex anchor: ellipsis breaks and can cause 360px overflow.
  expect(classes).not.toContain('truncate');
  expect(innerHtml).toContain('<span class="truncate">');
  expect(innerHtml).toContain(expectedText);
}

const sampleTask: MyWorkTask = {
  id: 'task-1',
  title: 'Review quarterly workload heatmap for mobile viewport',
  status: 'in_progress',
  positionId: null,
  due: '2026-12-22T09:00:00.000Z',
  group: 'next7',
  overdue: false,
  tainted: false,
  project: {
    id: 'proj-1',
    name: 'Wave 29C Heatmap Project',
  },
};

const sampleSourceNote: TodoSourceNote = {
  id: 'note-1',
  title: 'Weekly standup notes',
  available: true,
};

function renderWithProviders(element: ReactNode): string {
  testState.client.setQueryData(['me', 'get'], {
    userId: 'u-1',
    email: 'owner@example.com',
    displayName: null,
    orgs: [{ orgId: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' }],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.client}>
      <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
        {element}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('My Work link touch-target sizing (#10927)', () => {
  it('applies min-h-6, PHONE_TARGET, and inner truncate span to TaskRow task and project links', () => {
    const html = renderWithProviders(
      <ul>
        <TaskRow task={sampleTask} slug="demo" chart={undefined} projectsActive={true} />
      </ul>,
    );

    assertTouchTargetLink(html, '/demo/tasks/task-1', sampleTask.title, 'min-w-[min(10rem,100%)]');
    assertTouchTargetLink(html, '/demo/projects/proj-1', sampleTask.project!.name, 'min-w-6');
    expect(html).toContain('data-testid="my-work-task-project"');
  });

  it('applies min-h-6, PHONE_TARGET, and inner truncate span to TaskTableRow task and project links', () => {
    const html = renderWithProviders(
      <div role="table">
        <TaskTableRow
          task={sampleTask}
          slug="demo"
          chart={undefined}
          projectsActive={true}
          tableGridClass="grid grid-cols-1 md:grid-cols-3"
        />
      </div>,
    );

    assertTouchTargetLink(html, '/demo/tasks/task-1', sampleTask.title, 'min-w-[min(10rem,100%)]');
    assertTouchTargetLink(html, '/demo/projects/proj-1', sampleTask.project!.name, 'min-w-6');
    expect(html).toContain('data-testid="my-work-task-project"');
  });

  it('applies min-h-6, PHONE_TARGET, and inner truncate span to source note links', () => {
    const badgeHtml = renderWithProviders(<TodoSourceBadge sourceNote={sampleSourceNote} slug="demo" />);
    assertTouchTargetLink(badgeHtml, '/demo/notes', sampleSourceNote.title!, 'min-w-6');

    const detailHtml = renderWithProviders(<TodoSourceDetail sourceNote={sampleSourceNote} slug="demo" />);
    assertTouchTargetLink(detailHtml, '/demo/notes', sampleSourceNote.title!, 'min-w-6');
  });
});
