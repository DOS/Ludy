// SPDX-License-Identifier: AGPL-3.0-only
// Stage 37 S37-4 (#9730): Cross-channel Web regression verification covering:
//   - Web notification bell HR filter + all 5 hr.* kinds + mute preferences
//   - Vy-only /hr/my Q&A/draft card (zero "Hoi Ly" / "Cong su nhan su Ly" chatbot framing)
//   - VyTasksRail HR watches 1-click validated internal /hr/... navigation and viewer empty state
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrActionFeedItem } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  filterNotifications,
  kindKey,
  notificationApp,
  notificationKinds,
  notificationTarget,
} from '../src/lib/notifications.ts';

const HR_KINDS = [
  'hr.approval_waiting',
  'hr.attendance_reminder',
  'hr.timesheet_published',
  'hr.shift_published',
  'hr.payslip_published',
] as const;

const PERIOD_ID = '00000000-0000-7000-8000-000000005101';
const RUN_ID = '00000000-0000-7000-8000-000000005202';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'finance', 'hr'] as string[],
  search: {} as Record<string, unknown>,
  desktop: true,
  canUseVy: true,
  navigated: [] as Array<{ to?: string; href?: string; params?: Record<string, string>; search?: unknown }>,
  hrActionFeed: { items: [] as HrActionFeedItem[] } as { items: HrActionFeedItem[] } | null,
  tasksList: [] as Array<{ id: string; title: string; status: string; createdAt?: string }>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'hoa-mai' }),
    useSearch: () => state.search,
    useNavigate: () => (opts: { to?: string; href?: string; params?: Record<string, string>; search?: unknown }) => {
      state.navigated.push(opts);
    },
    Link: ({
      children,
      to,
      params,
      search,
      hash,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      hash?: string;
      className?: string;
      [k: string]: unknown;
    }) => {
      const base = to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '');
      const entries = search ? Object.entries(search).filter(([, v]) => v !== undefined && v !== '') : [];
      const query = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : '';
      return createElement('a', { href: `${base}${query}${hash ? `#${hash}` : ''}`, className, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/media.ts')>();
  return {
    ...actual,
    useMediaQuery: (query: string) => (query === '(min-width: 64rem)' ? state.desktop : actual.useMediaQuery(query)),
  };
});

vi.mock('../src/lib/permissions.ts', () => ({
  useOrgPermissions: () => ({ orgDetail: { isSuccess: true }, canUseVy: state.canUseVy }),
}));

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, mailEnabled: true }),
}));

vi.mock('../src/lib/coworker-chat.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/coworker-chat.ts')>();
  return {
    ...actual,
    listCoworkers: vi.fn(async () => ({
      enabled: true,
      coworkers: [
        {
          id: 'ent-gm',
          coworkerKey: 'gm' as const,
          status: 'active' as const,
          externalAgentId: 'ext-gm',
          externalGrantId: 'grant-gm',
          updatedAt: '2026-12-17T00:00:00Z',
          updatedBy: null,
        },
      ],
    })),
    listThreads: vi.fn(async () => ({ threads: [] })),
    listEvents: vi.fn(async () => ({ events: [] })),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => {
            const queryKey = options?.input === undefined ? path : [...path, options.input];
            return {
              queryKey,
              queryFn: () => {
                const key = path.join('.');
                if (key === 'me.get') {
                  return Promise.resolve({ orgs: [{ slug: 'hoa-mai', orgId: 'org-hoa-mai' }] });
                }
                if (key === 'ai.meter') {
                  return Promise.resolve({
                    aiOn: true,
                    percent: 20,
                    state: 'ok',
                    scope: 'org',
                    resetAt: '2026-12-31T00:00:00Z',
                  });
                }
                if (key === 'chart.get') return Promise.resolve({ agents: [] });
                if (key === 'chart.templates') return Promise.resolve([]);
                if (key === 'tasks.list') return Promise.resolve(state.tasksList);
                if (key === 'hr.today.actionFeed') {
                  if (state.hrActionFeed === null) return Promise.reject(new Error('FORBIDDEN'));
                  return Promise.resolve(state.hrActionFeed);
                }
                const cached = state.qc.getQueryData(queryKey);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${key}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      notifications: {
        read: vi.fn(async () => ({ read: 1 })),
        mute: vi.fn(async (input: { kind: string; muted: boolean }) => ({ muted: input.muted })),
      },
      hr: {
        self: {
          requestDraft: vi.fn(),
          policyQa: vi.fn(),
        },
      },
    },
    getCurrentOrg: () => 'hoa-mai',
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
  };
});

// Install a scoped DOM before loading react-dom/client so React 19 tracks events cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { NotificationsPage } = await import('../src/routes/notifications.tsx');
const { NotificationTargetLink } = await import('../src/components/notification-detail.tsx');
const { NotificationPreferences } = await import('../src/routes/settings/notifications-card.tsx');
const { HrSelfCoworkerCard } = await import('../src/components/hr-self-coworker-card.tsx');
const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

type NotificationItem = {
  id: string;
  kind: string;
  subjectType?: string | null;
  subjectId: string | null;
  detail: Record<string, string>;
  read: boolean;
  createdAt: string;
};

function makeHrNotifications(): NotificationItem[] {
  return [
    {
      id: '00000000-0000-7000-8000-000000006001',
      kind: 'hr.approval_waiting',
      subjectType: 'hr.leave_request',
      subjectId: '00000000-0000-7000-8000-000000006101',
      detail: {},
      read: false,
      createdAt: '2026-12-18T08:05:00.000Z',
    },
    {
      id: '00000000-0000-7000-8000-000000006002',
      kind: 'hr.attendance_reminder',
      subjectType: null,
      subjectId: null,
      detail: {},
      read: false,
      createdAt: '2026-12-18T08:04:00.000Z',
    },
    {
      id: '00000000-0000-7000-8000-000000006003',
      kind: 'hr.timesheet_published',
      subjectType: 'hr.timesheet_period',
      subjectId: PERIOD_ID,
      detail: {},
      read: false,
      createdAt: '2026-12-18T08:03:00.000Z',
    },
    {
      id: '00000000-0000-7000-8000-000000006004',
      kind: 'hr.shift_published',
      subjectType: null,
      subjectId: null,
      detail: {},
      read: false,
      createdAt: '2026-12-18T08:02:00.000Z',
    },
    {
      id: '00000000-0000-7000-8000-000000006005',
      kind: 'hr.payslip_published',
      subjectType: 'hr.payroll_run',
      subjectId: RUN_ID,
      detail: {},
      read: false,
      createdAt: '2026-12-18T08:01:00.000Z',
    },
  ];
}

function renderStatic(
  node: ReactNode,
  seed: { items?: NotificationItem[]; muted?: string[]; orgRole?: string } = {},
  locale: 'vi' | 'en' = 'vi',
): string {
  state.qc.clear();
  if (seed.orgRole) {
    state.qc.setQueryData(['org', 'get'], { role: seed.orgRole });
  }
  state.qc.setQueryData(['notifications', 'list', {}], {
    items: seed.items ?? [],
    unread: (seed.items ?? []).filter((n) => !n.read).length,
    unreadWork: 0,
    muted: seed.muted ?? [],
  });
  state.qc.setQueryData(['today', 'mail', 'get'], { enabled: false });
  vi.stubGlobal('window', { location: { search: '' } });
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

describe('HR Stage 37 S37-4 cross-channel Web verification (#9730)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.modules = ['kernel', 'finance', 'hr'];
    state.search = {};
    state.desktop = true;
    state.canUseVy = true;
    state.navigated = [];
    state.hrActionFeed = { items: [] };
    state.tasksList = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.unstubAllGlobals();
    setActiveLocale('vi');
  });

  it('filters all 5 hr.* kinds under the HR bell filter, renders content-free deep-link actions, and reflects per-kind mute switches', () => {
    const hrItems = makeHrNotifications();
    const financeItem: NotificationItem = {
      id: '00000000-0000-7000-8000-000000006999',
      kind: 'finance.bank_attention',
      subjectId: null,
      detail: { bankAccount: '1121', lines: '2' },
      read: false,
      createdAt: '2026-12-18T08:10:00.000Z',
    };
    const mixed = [financeItem, ...hrItems];

    // All 5 hr.* kinds belong to the 'hr' app and filter cleanly without finance/kernel leakage.
    for (const kind of HR_KINDS) {
      expect(notificationApp(kind)).toBe('hr');
    }
    const onlyHr = filterNotifications(mixed, { app: 'hr' });
    expect(onlyHr.map((n) => n.kind)).toEqual([...HR_KINDS]);

    // Notification preferences expose all 5 Stage 37 hr.* kinds plus Stage 47 certificate renewal kind when HR is installed.
    expect(notificationKinds(['hr']).slice(-6)).toEqual([...HR_KINDS, 'hr.certificate_renewal_due']);
    for (const kind of HR_KINDS) {
      expect(notificationKinds(['finance'])).not.toContain(kind);
    }

    const expectedHrefs: Readonly<Record<(typeof HR_KINDS)[number], string>> = {
      'hr.approval_waiting': '/hoa-mai/hr/attendance?tab=approvals',
      'hr.attendance_reminder': '/hoa-mai/hr/my?tab=checkin',
      'hr.timesheet_published': `/hoa-mai/hr/my?tab=timesheet&amp;timesheetPeriodId=${PERIOD_ID}`,
      'hr.shift_published': '/hoa-mai/hr/my?tab=shifts',
      'hr.payslip_published': `/hoa-mai/hr/my?tab=payslips&amp;runId=${RUN_ID}`,
    };

    const hrTextKeys = {
      'hr.approval_waiting': 'hr_approval_waiting',
      'hr.attendance_reminder': 'hr_attendance_reminder',
      'hr.timesheet_published': 'hr_timesheet_published',
      'hr.shift_published': 'hr_shift_published',
      'hr.payslip_published': 'hr_payslip_published',
    } as const satisfies Record<
      (typeof HR_KINDS)[number],
      keyof typeof viMessages.notifications.text & keyof typeof enMessages.notifications.text
    >;

    const escHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll("'", '&#x27;');

    for (const item of hrItems) {
      const hrKind = item.kind as (typeof HR_KINDS)[number];
      const textKey = hrTextKeys[hrKind];
      state.search = { app: 'hr', selected: item.id };
      const viHtml = renderStatic(<NotificationsPage />, { items: mixed }, 'vi');
      const enHtml = renderStatic(<NotificationsPage />, { items: mixed }, 'en');

      expect(viHtml).toContain(escHtml(viMessages.notifications.text[textKey]));
      expect(enHtml).toContain(escHtml(enMessages.notifications.text[textKey]));
      expect(viHtml).toContain(`href="${expectedHrefs[hrKind]}"`);
      expect(viHtml).not.toContain('1121'); // finance notice excluded under app=hr filter
      expect(notificationTarget(item)).not.toBeNull();
    }

    // Muting hr.attendance_reminder and hr.payslip_published reflects unchecked switches in NotificationPreferences.
    const mutedKinds = ['hr.attendance_reminder', 'hr.payslip_published'];
    const prefsHtmlVi = renderStatic(<NotificationPreferences />, { muted: mutedKinds }, 'vi');
    const prefsHtmlEn = renderStatic(<NotificationPreferences />, { muted: mutedKinds }, 'en');
    for (const kind of HR_KINDS) {
      expect(prefsHtmlVi).toContain(viMessages.notifications.kinds[kindKey(kind)]);
      expect(prefsHtmlEn).toContain(enMessages.notifications.kinds[kindKey(kind)]);
    }
    const prefsCardStart = prefsHtmlVi.indexOf('data-testid="notification-preferences"');
    expect(prefsCardStart).toBeGreaterThan(-1);
    const prefsFieldsetMatch = prefsHtmlVi.slice(prefsCardStart).match(/<fieldset[\s\S]*?<\/fieldset>/);
    expect(prefsFieldsetMatch).not.toBeNull();
    const prefsFieldsetHtml = prefsFieldsetMatch![0];
    // Scoped to data-testid="notification-preferences": exactly the 2 muted HR kinds are unchecked.
    expect(prefsFieldsetHtml.match(/aria-checked="false"/g)?.length).toBe(mutedKinds.length);
    const labelRows = [...prefsFieldsetHtml.matchAll(/<label\b[\s\S]*?<\/label>/g)].map((m) => m[0]);
    expect(labelRows).toHaveLength(notificationKinds(state.modules).length);
    for (const kind of HR_KINDS) {
      const labelText = viMessages.notifications.kinds[kindKey(kind)];
      const row = labelRows.find((html) => html.includes(labelText));
      expect(row, `missing preference row for ${kind}`).toBeDefined();
      expect(row, `${kind} mute state`).toContain(`aria-checked="${mutedKinds.includes(kind) ? 'false' : 'true'}"`);
    }
  });

  it('keeps /hr/my strictly Vy-only with zero "Hoi Ly" or "Cong su nhan su Ly" chatbot framing', () => {
    for (const locale of ['vi', 'en'] as const) {
      const messages = locale === 'vi' ? viMessages : enMessages;
      const expectedVyTitle = messages.hrMy.coworker.title.replaceAll('{gm}', 'Vy');
      const linkedHtml = renderStatic(
        <HrSelfCoworkerCard linked onApplyLeave={() => undefined} onApplyOvertime={() => undefined} />,
        {},
        locale,
      );
      const unlinkedHtml = renderStatic(
        <HrSelfCoworkerCard linked={false} onApplyLeave={() => undefined} onApplyOvertime={() => undefined} />,
        {},
        locale,
      );
      for (const html of [linkedHtml, unlinkedHtml]) {
        expect(html).toContain('data-testid="hr-my-ly-card"');
        expect(html).toContain(expectedVyTitle);
        expect(html).not.toMatch(/Hỏi Ly|Ask Ly|Cộng sự nhân sự Ly|HR coworker Ly|chatbot|trợ lý Ly/i);
      }
    }

    const appRoot = join(import.meta.dirname, '..');
    const hrMySrc = readFileSync(join(appRoot, 'src', 'routes', 'hr-my.tsx'), 'utf8');
    const cardSrc = readFileSync(join(appRoot, 'src', 'components', 'hr-self-coworker-card.tsx'), 'utf8');
    for (const src of [hrMySrc, cardSrc]) {
      expect(src).not.toMatch(/Hỏi Ly|Ask Ly|Cộng sự nhân sự Ly|HR coworker Ly/);
    }
  });

  it('navigates 1-click from VyTasksRail HR watches to validated internal /hr/... paths and drops unsafe links', async () => {
    state.hrActionFeed = {
      items: [
        {
          id: 'pending-approvals',
          category: 'pending_approvals',
          bucket: 'attention',
          count: 4,
          dueDate: null,
          daysRemaining: null,
          href: '/hr/attendance?tab=approvals',
          severity: 'warn',
        },
        {
          id: 'draft-payroll-runs',
          category: 'draft_payroll_runs',
          bucket: 'attention',
          count: 1,
          dueDate: '2026-12-25',
          daysRemaining: 7,
          href: '/hr/payroll',
          severity: 'info',
        },
        {
          id: 'certificates-overdue',
          category: 'certificates',
          bucket: 'overdue',
          count: 2,
          dueDate: '2026-12-01',
          daysRemaining: -10,
          href: '//evil.example/hr/steal',
          severity: 'critical',
        },
        {
          id: 'probation-upcoming',
          category: 'probation',
          bucket: 'within_7d',
          count: 1,
          dueDate: '2026-12-20',
          daysRemaining: 2,
          href: '/hr/../settings',
          severity: 'warn',
        },
      ],
    };

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    for (let i = 0; i < 30; i += 1) {
      if (container.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 2) break;
      await act(async () => {
        await Promise.resolve();
      });
    }

    const watchButtons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(watchButtons).toHaveLength(2);
    expect(container.textContent).not.toContain('Ly chuẩn bị');
    expect(container.textContent).not.toContain('evil.example');

    // 1-click opens the validated internal /hoa-mai/hr/... screen directly (never /tasks/$id).
    await act(async () => {
      watchButtons[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(state.navigated).toEqual([{ href: '/hoa-mai/hr/attendance?tab=approvals' }]);
  });

  it('shows VyTasksRail empty state for a viewer with zero HR watches', async () => {
    state.canUseVy = false;
    state.hrActionFeed = null; // viewer is refused by hr.today.actionFeed server-side
    state.tasksList = [];

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    for (let i = 0; i < 20; i += 1) {
      if ((container.textContent || '').includes(viMessages.vyWorkspace.tasksRail.empty)) break;
      await act(async () => {
        await Promise.resolve();
      });
    }

    expect(container.querySelectorAll('[data-testid="vy-rail-hr-watch"]')).toHaveLength(0);
    expect(container.textContent).toContain(viMessages.vyWorkspace.tasksRail.empty);
  });

  it('routes hr.certificate_renewal_due target by role (managers to /hr/employees, members to /hr/my)', () => {
    for (const [role, expectedHref] of [
      ['owner', '/hoa-mai/hr/employees'],
      ['admin', '/hoa-mai/hr/employees'],
      ['member', '/hoa-mai/hr/my'],
    ] as const) {
      const html = renderStatic(
        <NotificationTargetLink slug="hoa-mai" target={{ to: 'hrCertificates' }} detail={{}}>
          Open
        </NotificationTargetLink>,
        { orgRole: role },
        'en',
      );
      expect(html).toContain(`href="${expectedHref}"`);
    }
  });
});
