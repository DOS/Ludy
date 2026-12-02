// SPDX-License-Identifier: AGPL-3.0-only
// SSR & client helper tests for Projects Client Portals Slice 1 (Refs #5893, ADR-0062):
// verifies EN/VI rendering, zero internal chrome/links, OTP-required fail-closed view,
// conditional due date display, >= 44px touch targets, and POST-only fetch helper.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ProjectPortalLinkListResult, ProjectTaskCard } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicPortalState } from '../src/routes/portal.$token.tsx';

vi.stubGlobal('window', {
  location: { origin: 'https://app.ludy.test' },
  navigator: { clipboard: { writeText: async () => undefined } },
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const { ProjectPortalPanelView } = await import('../src/components/project-portal-panel.tsx');
const { loadProjectPortalView, portalShareUrl } = await import('../src/lib/project-portal.ts');
const { PublicPortalView } = await import('../src/routes/portal.$token.tsx');

const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const LINK_1 = '00000000-0000-4000-8000-000000000101';
const TASK_1 = '00000000-0000-4000-8000-000000000201';
const TASK_2 = '00000000-0000-4000-8000-000000000202';
const PTASK_1 = '00000000-0000-4000-8000-000000000301';

function renderWithIntl(locale: 'vi' | 'en', node: React.ReactElement): string {
  const queryClient = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Projects Client Portal public & internal UI (#5893)', () => {
  it('renders public portal view cleanly with conditional due dates, zero internal links, and XSS escaping', () => {
    const openState: PublicPortalState = {
      kind: 'ok',
      view: {
        requiresEmailOtp: false,
        org: 'Studio Sáng Tạo',
        brand: null,
        portalLabel: 'Acme Q4 Deliverables',
        expiresAt: '2026-12-31T00:00:00.000Z',
        showDueDate: true,
        allowClientFeedback: false,
        tasks: [
          {
            id: PTASK_1,
            title: 'Landing page <script>alert(1)</script>',
            summary: 'Desktop & mobile responsive mockups',
            status: 'in_progress',
            due: '2026-12-20T00:00:00.000Z',
          },
        ],
      },
    };

    const htmlEn = renderWithIntl('en', <PublicPortalView state={openState} />);
    expect(htmlEn).toContain('Acme Q4 Deliverables');
    expect(htmlEn).toContain('Studio Sáng Tạo');
    expect(htmlEn).toContain('Desktop &amp; mobile responsive mockups');
    expect(htmlEn).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(htmlEn).not.toContain('<script>alert(1)</script>');
    expect(htmlEn).toContain(`portal-task-due-${PTASK_1}`);
    expect(htmlEn).not.toContain('/o/');

    const hiddenDueState: PublicPortalState = {
      kind: 'ok',
      view: {
        requiresEmailOtp: false,
        org: 'Studio Sáng Tạo',
        brand: null,
        portalLabel: 'Acme Q4 Deliverables',
        expiresAt: '2026-12-31T00:00:00.000Z',
        showDueDate: false,
        allowClientFeedback: false,
        tasks: [
          {
            id: PTASK_1,
            title: 'Design deliverable',
            summary: null,
            status: 'done',
            due: null,
          },
        ],
      },
    };
    const htmlNoDue = renderWithIntl('vi', <PublicPortalView state={hiddenDueState} />);
    expect(htmlNoDue).not.toContain(`portal-task-due-${PTASK_1}`);

    const otpState: PublicPortalState = {
      kind: 'ok',
      view: {
        requiresEmailOtp: true,
        org: 'Studio Sáng Tạo',
        brand: null,
        expiresAt: '2026-12-31T00:00:00.000Z',
      },
    };
    const htmlOtp = renderWithIntl('vi', <PublicPortalView state={otpState} />);
    expect(htmlOtp).toContain('client-portal-otp-required');
    expect(htmlOtp).not.toContain('Acme Q4 Deliverables');

    const invalidHtml = renderWithIntl('vi', <PublicPortalView state={{ kind: 'invalid' }} />);
    expect(invalidHtml).toContain('client-portal-invalid');
    expect(invalidHtml).toContain(catalog('vi').projects.portal.public.invalid);

    const rateLimitedHtml = renderWithIntl('en', <PublicPortalView state={{ kind: 'rateLimited' }} onRetry={() => {}} />);
    expect(rateLimitedHtml).toContain('client-portal-rate-limited');
    expect(rateLimitedHtml).toContain('min-h-11');
  });

  it('renders internal ProjectPortalPanelView with >= 44px touch targets and role-gated actions', () => {
    const tasks: ProjectTaskCard[] = [
      {
        id: TASK_1,
        title: 'Internal task 1',
        description: null,
        status: 'in_progress',
        columnId: null,
        assigneePositionId: null,
        startOn: null,
        due: null,
        checklist: [],
        revision: 1,
        tainted: false,
        checkedOut: false,
        commentCount: 0,
        createdAt: '2026-12-01T00:00:00.000Z',
        addedAt: '2026-12-01T00:00:00.000Z',
        cycleId: null,
        storyPoints: null,
        estimatedMinutes: null,
        openBlockerCount: 0,
        blockingCount: 0,
        taskNumber: 1,
        taskKey: 'PRJ-1',
        githubLinkCount: 0,
      },
      {
        id: TASK_2,
        title: 'Internal task 2',
        description: null,
        status: 'todo',
        columnId: null,
        assigneePositionId: null,
        startOn: null,
        due: null,
        checklist: [],
        revision: 1,
        tainted: false,
        checkedOut: false,
        commentCount: 0,
        createdAt: '2026-12-01T00:00:00.000Z',
        addedAt: '2026-12-01T00:00:00.000Z',
        cycleId: null,
        storyPoints: null,
        estimatedMinutes: null,
        openBlockerCount: 0,
        blockingCount: 0,
        taskNumber: 2,
        taskKey: 'PRJ-2',
        githubLinkCount: 0,
      },
    ];

    const listData: ProjectPortalLinkListResult = {
      projectId: PROJECT_1,
      canWrite: true,
      canManage: true,
      links: [
        {
          id: LINK_1,
          projectId: PROJECT_1,
          label: 'Portal Khách hàng A',
          allowedEmails: null,
          allowClientFeedback: false,
          showDueDate: true,
          state: 'live',
          expiresAt: '2026-12-31T00:00:00.000Z',
          revokedAt: null,
          createdBy: '00000000-0000-4000-8000-000000000099',
          createdByName: 'Minh',
          canManage: true,
          tasks: [
            {
              id: PTASK_1,
              portalLinkId: LINK_1,
              projectId: PROJECT_1,
              taskId: TASK_1,
              clientTitle: 'Client Deliverable 1',
              clientSummary: 'Ready for review',
              sortOrder: 0,
              addedBy: '00000000-0000-4000-8000-000000000099',
              taskTitle: 'Internal task 1',
              taskStatus: 'in_progress',
              taskDue: null,
              hiddenByLegalEntity: false,
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    };

    const htmlWriter = renderWithIntl(
      'vi',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="active"
        data={listData}
        isPending={false}
        error={null}
        tasks={tasks}
      />,
    );
    expect(htmlWriter).toContain('Portal Khách hàng A');
    expect(htmlWriter).toContain('Client Deliverable 1');
    expect(htmlWriter).toContain('portal-create-link-btn');
    expect(htmlWriter).toContain('portal-rotate-btn');
    expect(htmlWriter).toContain('portal-revoke-btn');
    expect(htmlWriter).toContain('min-h-11');

    const archivedHtml = renderWithIntl(
      'vi',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="archived"
        data={listData}
        isPending={false}
        error={null}
        tasks={tasks}
      />,
    );
    expect(archivedHtml).not.toContain('portal-create-link-btn');
    expect(archivedHtml).not.toContain('portal-rotate-btn');
    expect(archivedHtml).toContain('portal-revoke-btn');

    const viewerData: ProjectPortalLinkListResult = {
      ...listData,
      canWrite: false,
      canManage: false,
      links: listData.links.map((l) => ({ ...l, canManage: false })),
    };
    const htmlViewer = renderWithIntl(
      'en',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="active"
        data={viewerData}
        isPending={false}
        error={null}
        tasks={tasks}
      />,
    );
    expect(htmlViewer).toContain('Portal Khách hàng A');
    expect(htmlViewer).not.toContain('portal-create-link-btn');
    expect(htmlViewer).not.toContain('portal-rotate-btn');
    expect(htmlViewer).not.toContain('portal-revoke-btn');

    const nonManagerWriterData: ProjectPortalLinkListResult = {
      ...listData,
      canWrite: true,
      canManage: false,
      links: listData.links.map((l) => ({ ...l, canManage: false })),
    };
    const htmlNonManagerWriter = renderWithIntl(
      'vi',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="active"
        data={nonManagerWriterData}
        isPending={false}
        error={null}
        tasks={tasks}
      />,
    );
    expect(htmlNonManagerWriter).toContain('portal-create-link-btn');
    expect(htmlNonManagerWriter).not.toContain('portal-rotate-btn');
    expect(htmlNonManagerWriter).not.toContain('portal-revoke-btn');
    expect(htmlNonManagerWriter).not.toContain('portal-add-task-btn');
    expect(htmlNonManagerWriter).not.toContain(`portal-task-edit-${PTASK_1}`);
    expect(htmlNonManagerWriter).not.toContain(`portal-task-remove-${PTASK_1}`);
    expect(htmlNonManagerWriter).not.toContain(`portal-task-up-${PTASK_1}`);
    expect(htmlNonManagerWriter).not.toContain(`portal-task-down-${PTASK_1}`);
  });

  it('sends capability token strictly in POST body with no-referrer and handles 404/429 uniformly', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    expect(await loadProjectPortalView('too-short', fetchMock)).toEqual({ kind: 'invalid' });
    expect(fetchMock).not.toHaveBeenCalled();

    const validToken = 'B'.repeat(43);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await loadProjectPortalView(validToken, fetchMock)).toEqual({ kind: 'invalid' });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/projects/portal/view'),
      expect.objectContaining({
        method: 'POST',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        body: JSON.stringify({ token: validToken }),
      }),
    );

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect(await loadProjectPortalView(validToken, fetchMock)).toEqual({ kind: 'rateLimited' });

    expect(portalShareUrl('https://app.ludy.vn/', `/-/portal/${validToken}`)).toBe(
      `https://app.ludy.vn/-/portal/${validToken}`,
    );
  });
});
