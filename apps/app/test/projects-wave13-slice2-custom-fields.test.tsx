// SPDX-License-Identifier: AGPL-3.0-only
// UI and SSR unit checks for Wave 13 Slice 2 (#6620, Refs #6617): Project Custom Fields.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  isValidSafeHttpUrl,
  normalizeSafeHttpUrl,
  type ProjectColumn,
  type ProjectCustomField,
  type ProjectPortalPublicView,
  type ProjectSeat,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const authState = vi.hoisted(() => ({ modules: ['projects', 'notes'] as string[] }));
vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: authState.modules }),
}));

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { clientForOrg: () => node([]), orpc: node([]), queryClient: queryClientState.current, errorMessage: String };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v,
    time: (v: string) => v.slice(11, 16),
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `${v} VND`,
    aiAmount: (v: string) => v,
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({}),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; 'data-testid'?: string; className?: string }) =>
      createElement('a', { href: to, 'data-testid': rest['data-testid'], className: rest.className }, children),
  };
});

const { ProjectBoardView } = await import('../src/components/project-board.tsx');
const {
  formatCustomFieldMoneyDisplay,
  emptyCustomFieldInputDraft,
  validateCustomFieldDraft,
} = await import('../src/components/project-custom-fields-dialog.tsx');
const {
  normalizeProjectSavedViewFilters,
  sameProjectSavedViewFilters,
} = await import('../src/components/project-saved-views-bar.tsx');
const {
  INITIAL_BULK_DRAFT,
  ProjectBulkActionBar,
  buildBulkUpdatePayload,
} = await import('../src/components/project-bulk-action-bar.tsx');
const {
  buildProjectBoardInput,
  buildProjectSavedViewFilters,
} = await import('../src/routes/projects.tsx');
const { PublicPortalView } = await import('../src/routes/portal.$token.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const FIELD_MONEY: ProjectCustomField = {
  id: '60000000-0000-4000-8000-000000000001',
  projectId: PROJECT_ID,
  key: 'budget',
  name: 'Budget',
  fieldType: 'money',
  options: null,
  showOnCard: true,
  showInPortal: true,
  position: 0,
  archivedAt: null,
  createdAt: '2026-11-10T00:00:00.000Z',
  updatedAt: '2026-11-10T00:00:00.000Z',
};
const FIELD_HIDDEN_URL: ProjectCustomField = {
  id: '60000000-0000-4000-8000-000000000002',
  projectId: PROJECT_ID,
  key: 'internal_url',
  name: 'Internal Link',
  fieldType: 'url',
  options: null,
  showOnCard: false,
  showInPortal: false,
  position: 1,
  archivedAt: null,
  createdAt: '2026-11-10T00:00:00.000Z',
  updatedAt: '2026-11-10T00:00:00.000Z',
};
const SEAT: ProjectSeat = {
  id: '20000000-0000-4000-8000-000000000001',
  title: 'Tech Lead',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u1', displayName: 'Minh', email: 'minh@example.com' },
};
const COLUMNS: ProjectColumn[] = [
  {
    id: '50000000-0000-4000-8000-000000000001',
    projectId: PROJECT_ID,
    name: 'Todo',
    taskStatus: 'todo',
    color: 'neutral',
    wipLimit: null,
    sortKey: 'a0',
    createdAt: '2026-11-10T00:00:00.000Z',
    updatedAt: '2026-11-10T00:00:00.000Z',
  },
];

const TASK: ProjectTaskCard = {
  id: '10000000-0000-4000-8000-000000000001',
  title: 'Build payment checkout',
  description: null,
  status: 'todo',
  columnId: COLUMNS[0]!.id,
  assigneePositionId: SEAT.id,
  due: null,
  checklist: [],
  tainted: false,
  checkedOut: false,
  commentCount: 0,
  createdAt: '2026-11-10T00:00:00.000Z',
  addedAt: '2026-11-10T00:00:00.000Z',
  priority: 'high',
  issueType: 'feature',
  milestoneId: null,
  milestoneName: null,
  labels: [],
  customFields: [
    {
      fieldId: FIELD_MONEY.id,
      key: 'budget',
      name: 'Budget',
      fieldType: 'money',
      showOnCard: true,
      showInPortal: true,
      textValue: null,
      numericValue: '1500000.5',
      currencyCode: 'VND',
      dateValue: null,
      boolValue: null,
      optionKeys: null,
    },
    {
      fieldId: FIELD_HIDDEN_URL.id,
      key: 'internal_url',
      name: 'Internal Link',
      fieldType: 'url',
      showOnCard: false,
      showInPortal: false,
      textValue: 'https://ludy.vn/internal-doc',
      numericValue: null,
      currencyCode: null,
      dateValue: null,
      boolValue: null,
      optionKeys: null,
    },
  ],
};

describe('Wave 13 Slice 2: Project Custom Fields UI helpers and SSR (#6620)', () => {
  it('validates safe HTTP(S) URLs and formats decimal money strings cleanly without JS floats', () => {
    expect(isValidSafeHttpUrl('https://ludy.vn/path?a=1')).toBe(true);
    expect(isValidSafeHttpUrl('http://localhost:3000')).toBe(true);
    expect(isValidSafeHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isValidSafeHttpUrl('data:text/html,hi')).toBe(false);
    expect(isValidSafeHttpUrl('vbscript:msgbox(1)')).toBe(false);
    expect(isValidSafeHttpUrl('https:example.com')).toBe(false);
    expect(normalizeSafeHttpUrl('https://user:pass@ludy.vn')).toBeNull();

    expect(formatCustomFieldMoneyDisplay('1500000.2500', 'VND')).toBe('1,500,000.25 VND');
    expect(formatCustomFieldMoneyDisplay('99999999999999.1234', 'USD')).toBe('99,999,999,999,999.1234 USD');

    const badUrlDraft = { ...emptyCustomFieldInputDraft(), textValue: 'javascript:alert(1)' };
    expect(validateCustomFieldDraft('url', badUrlDraft)).toBe('url');
  });

  it('renders showOnCard pills on Kanban cards and all active custom field columns on List view', () => {
    const boardHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="board"
          tasks={[TASK]}
          seats={[SEAT]}
          columns={COLUMNS}
          customFields={[FIELD_MONEY, FIELD_HIDDEN_URL]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(boardHtml).toContain(`data-testid="task-custom-field-pill-${FIELD_MONEY.id}"`);
    expect(boardHtml).toContain('Budget: 1,500,000.5 VND');
    expect(boardHtml).not.toContain(`data-testid="task-custom-field-pill-${FIELD_HIDDEN_URL.id}"`);

    const listHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="list"
          tasks={[TASK]}
          seats={[SEAT]}
          columns={COLUMNS}
          customFields={[FIELD_MONEY, FIELD_HIDDEN_URL]}
          canEdit
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(listHtml).toContain(`data-testid="list-custom-fields-header"`);
    expect(listHtml).toContain(`data-testid="list-custom-field-val-${TASK.id}-${FIELD_MONEY.id}"`);
    expect(listHtml).toContain(`data-testid="list-custom-field-val-${TASK.id}-${FIELD_HIDDEN_URL.id}"`);
    expect(listHtml).toContain('https://ludy.vn/internal-doc');
  });

  it('normalizes filters.customFields across Saved Views & builds atomic bulk_update customFieldUpdates payload', () => {
    const cfFilters = [
      { fieldId: FIELD_MONEY.id, op: 'gte' as const, value: '1000000' },
      { fieldId: FIELD_HIDDEN_URL.id, op: 'is_not_empty' as const },
    ];
    const saved = buildProjectSavedViewFilters({
      priorityFilters: [],
      issueTypeFilters: [],
      labelFilters: [],
      milestoneFilter: '',
      cycleFilter: { mode: 'all' },
      customFieldFilters: cfFilters,
      positionId: '',
      includeCancelled: false,
      filters: { v: 1, all: [] },
    });
    expect(saved.customFields).toHaveLength(2);
    expect(sameProjectSavedViewFilters(saved, normalizeProjectSavedViewFilters(saved))).toBe(true);

    const boardInput = buildProjectBoardInput({
      projectId: PROJECT_ID,
      positionId: '',
      includeCancelled: false,
      cycleFilter: { mode: 'all' },
      customFieldFilters: cfFilters,
      filters: { v: 1, all: [] },
      sort: null,
    });
    expect(boardInput.customFields).toEqual(cfFilters);

    const payload = buildBulkUpdatePayload(PROJECT_ID, [TASK.id], {
      ...INITIAL_BULK_DRAFT,
      customFieldUpdates: {
        [FIELD_MONEY.id]: {
          action: 'set',
          fieldType: 'money',
          draft: { ...emptyCustomFieldInputDraft(), numericValue: '2500000', currencyCode: 'VND' },
        },
      },
    });
    expect(payload?.customFieldUpdates).toEqual([
      { fieldId: FIELD_MONEY.id, value: { numericValue: '2500000', currencyCode: 'VND' } },
    ]);

    const bulkHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectBulkActionBar
          slug="demo-org"
          projectId={PROJECT_ID}
          selectedTaskIds={[TASK.id]}
          columns={COLUMNS}
          seats={[SEAT]}
          milestones={[]}
          cycles={[]}
          labels={[]}
          customFields={[FIELD_MONEY]}
          cyclesEnabled={false}
          onClearSelection={() => undefined}
        />,
      ),
    );
    expect(bulkHtml).toContain('data-testid="bulk-custom-field-trigger"');
  });

  it('renders show_in_portal custom fields read-only on PublicPortalView without unsafe links', () => {
    const view: ProjectPortalPublicView = {
      requiresEmailOtp: false,
      org: 'Acme Co',
      brand: null,
      portalLabel: 'Client Portal',
      expiresAt: '2026-12-31T00:00:00.000Z',
      showDueDate: true,
      allowClientFeedback: false,
      tasks: [
        {
          id: '70000000-0000-4000-8000-000000000001',
          title: 'Milestone 1',
          summary: null,
          status: 'in_progress',
          due: null,
          customFields: [
            {
              fieldId: FIELD_MONEY.id,
              key: 'budget',
              name: 'Budget',
              fieldType: 'money',
              textValue: null,
              numericValue: '120000000',
              currencyCode: 'VND',
              dateValue: null,
              boolValue: null,
              selectedOptions: null,
            },
            {
              fieldId: FIELD_HIDDEN_URL.id,
              key: 'bad_url',
              name: 'Unsafe Link',
              fieldType: 'url',
              textValue: 'javascript:alert(1)',
              numericValue: null,
              currencyCode: null,
              dateValue: null,
              boolValue: null,
              selectedOptions: null,
            },
          ],
        },
      ],
      updates: [],
      feedback: [],
    };
    const html = renderToStaticMarkup(
      wrap('en', <PublicPortalView state={{ kind: 'ok', view }} token={'0'.repeat(64)} />),
    );
    expect(html).toContain('Budget: 120,000,000 VND');
    expect(html).not.toContain('javascript:alert(1)');
  });
});
