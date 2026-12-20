// SPDX-License-Identifier: AGPL-3.0-only
// SSR & client helper tests for Projects Client Portals (#5893 Slice 1, #5894 Slice 2, ADR-0062):
// verifies EN/VI rendering, zero internal chrome/links, 2-step OTP prompt, published updates (zero raw HTML),
// opt-in tainted client feedback + team replies, Vy status draft UI, >= 44px touch targets, and POST-only helpers.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PORTAL_SESSION_HEADER, type NotebookSummary, type ProjectPortalLinkListResult, type ProjectTaskCard } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicPortalState } from '../src/routes/portal.$token.tsx';

vi.stubGlobal('window', {
  location: { origin: 'https://app.ludy.test', hash: '' },
  navigator: { clipboard: { writeText: async () => undefined } },
});
afterAll(() => {
  vi.unstubAllGlobals();
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: ({ children, open }: { children?: ReactNode | undefined; open?: boolean | undefined }) =>
      open === false ? null : createElement('div', null, children),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
    DialogTrigger: wrap('div'),
  };
});

const { ProjectPortalPanelView } = await import('../src/components/project-portal-panel.tsx');
const {
  loadProjectPortalView,
  parsePortalAllowedEmailsText,
  portalShareUrl,
  portalTokenOfHash,
  requestProjectPortalOtp,
  submitProjectPortalFeedback,
  verifyProjectPortalOtp,
} = await import('../src/lib/project-portal.ts');
const { PublicPortalHashPage, PublicPortalView } = await import('../src/routes/portal.$token.tsx');

const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const LINK_1 = '00000000-0000-4000-8000-000000000101';
const TASK_1 = '00000000-0000-4000-8000-000000000201';
const TASK_2 = '00000000-0000-4000-8000-000000000202';
const PTASK_1 = '00000000-0000-4000-8000-000000000301';
const UPDATE_DRAFT_1 = '00000000-0000-4000-8000-000000000401';
const UPDATE_PUB_1 = '00000000-0000-4000-8000-000000000402';
const FEEDBACK_1 = '00000000-0000-4000-8000-000000000501';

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

describe('Projects Client Portal public & internal UI (#5893, #5894)', () => {
  it('renders public portal view cleanly with updates, opt-in feedback, OTP prompt, zero internal links, and XSS escaping', () => {
    const openState: PublicPortalState = {
      kind: 'ok',
      view: {
        requiresEmailOtp: false,
        org: 'Studio Sáng Tạo',
        brand: null,
        portalLabel: 'Acme Q4 Deliverables',
        expiresAt: '2026-12-31T00:00:00.000Z',
        showDueDate: true,
        allowClientFeedback: true,
        tasks: [
          {
            id: PTASK_1,
            title: 'Landing page <script>alert(1)</script>',
            summary: 'Desktop & mobile responsive mockups',
            status: 'in_progress',
            due: '2026-12-20T00:00:00.000Z',
          },
        ],
        updates: [
          {
            id: UPDATE_PUB_1,
            title: 'Week 2 Progress <img src=x onerror=alert(1)>',
            bodyMd: '1 deliverable in progress.\nMockups ready for client review.',
            aiAssisted: true,
            publishedAt: '2026-12-10T09:00:00.000Z',
          },
        ],
        feedback: [
          {
            id: FEEDBACK_1,
            portalTaskId: PTASK_1,
            verdict: 'changes_requested',
            authorName: 'Lan Anh',
            body: 'Please widen the footer spacing',
            tainted: true,
            replyBody: 'Updated in our next sprint',
            repliedAt: '2026-12-11T10:00:00.000Z',
            createdAt: '2026-12-10T11:00:00.000Z',
          },
        ],
      },
    };

    const htmlEn = renderWithIntl('en', <PublicPortalView state={openState} token={'A'.repeat(43)} />);
    expect(htmlEn).toContain('Acme Q4 Deliverables');
    expect(htmlEn).toContain('Studio Sáng Tạo');
    expect(htmlEn).toContain('Desktop &amp; mobile responsive mockups');
    expect(htmlEn).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(htmlEn).not.toContain('<script>alert(1)</script>');
    expect(htmlEn).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(htmlEn).not.toContain('<img src=x');
    expect(htmlEn).toContain('client-portal-updates-section');
    expect(htmlEn).toContain(`portal-public-update-${UPDATE_PUB_1}`);
    expect(htmlEn).toContain('client-portal-feedback-section');
    expect(htmlEn).toContain('client-portal-feedback-form');
    expect(htmlEn).toContain(`portal-public-feedback-${FEEDBACK_1}`);
    expect(htmlEn).toContain(`portal-public-feedback-reply-${FEEDBACK_1}`);
    expect(htmlEn).toContain('Please widen the footer spacing');
    expect(htmlEn).toContain('Updated in our next sprint');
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
        updates: [],
        feedback: [],
      },
    };
    const htmlNoDue = renderWithIntl('vi', <PublicPortalView state={hiddenDueState} />);
    expect(htmlNoDue).not.toContain(`portal-task-due-${PTASK_1}`);
    expect(htmlNoDue).not.toContain('client-portal-feedback-form');

    const otpState: PublicPortalState = {
      kind: 'ok',
      view: {
        requiresEmailOtp: true,
        org: 'Studio Sáng Tạo',
        brand: null,
        expiresAt: '2026-12-31T00:00:00.000Z',
      },
    };
    const htmlOtp = renderWithIntl('vi', <PublicPortalView state={otpState} token={'A'.repeat(43)} />);
    expect(htmlOtp).toContain('client-portal-otp-required');
    expect(htmlOtp).toContain('portal-otp-request-form');
    expect(htmlOtp).toContain('portal-otp-email-input');
    expect(htmlOtp).toContain('portal-otp-send-btn');
    expect(htmlOtp).toContain('min-h-11');
    expect(htmlOtp).not.toContain('Acme Q4 Deliverables');

    const invalidHtml = renderWithIntl('vi', <PublicPortalView state={{ kind: 'invalid' }} />);
    expect(invalidHtml).toContain('client-portal-invalid');
    expect(invalidHtml).toContain(catalog('vi').projects.portal.public.invalid);

    const rateLimitedHtml = renderWithIntl('en', <PublicPortalView state={{ kind: 'rateLimited' }} onRetry={() => {}} />);
    expect(rateLimitedHtml).toContain('client-portal-rate-limited');
    expect(rateLimitedHtml).toContain('min-h-11');
  });

  it('renders internal ProjectPortalPanelView with OTP allowlist, Vy update draft, feedback taint badge, and role-gated actions', () => {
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
          brand: null,
          wikiNotebookId: null,
          showPaymentStrip: false,
          paymentBankAccountId: null,
          showRetainerStatement: false,
          allowHandoverCsat: false,
          allowedEmails: ['client@example.com'],
          allowClientFeedback: true,
          showDueDate: true,
          state: 'live',
          expiresAt: '2026-12-31T00:00:00.000Z',
          revokedAt: null,
          createdBy: '00000000-0000-4000-8000-000000000099',
          createdByName: 'Minh',
          canManage: true,
          approvalSummary: { total: 1, approved: 1, changesRequested: 0, pending: 0 },
          tasks: [
            {
              id: PTASK_1,
              portalLinkId: LINK_1,
              projectId: PROJECT_1,
              taskId: TASK_1,
              clientTitle: 'Client Deliverable 1',
              clientSummary: 'Ready for review',
              approvalRequired: true,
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
          updates: [
            {
              id: UPDATE_DRAFT_1,
              portalLinkId: LINK_1,
              projectId: PROJECT_1,
              title: 'Draft update by Vy',
              bodyMd: '1 deliverable in progress.',
              status: 'draft',
              aiAssisted: true,
              publishedAt: null,
              publishedBy: null,
              publishedByName: null,
              createdBy: '00000000-0000-4000-8000-000000000099',
              createdAt: '2026-12-09T09:00:00.000Z',
              updatedAt: '2026-12-09T09:00:00.000Z',
            },
            {
              id: UPDATE_PUB_1,
              portalLinkId: LINK_1,
              projectId: PROJECT_1,
              title: 'Published milestone note',
              bodyMd: 'Design signed off.',
              status: 'published',
              aiAssisted: false,
              publishedAt: '2026-12-08T09:00:00.000Z',
              publishedBy: '00000000-0000-4000-8000-000000000099',
              publishedByName: 'Minh',
              createdBy: '00000000-0000-4000-8000-000000000099',
              createdAt: '2026-12-08T08:00:00.000Z',
              updatedAt: '2026-12-08T09:00:00.000Z',
            },
          ],
          feedback: [
            {
              id: FEEDBACK_1,
              portalLinkId: LINK_1,
              projectId: PROJECT_1,
              portalTaskId: PTASK_1,
              verdict: 'approved',
              authorName: 'Khách Acme',
              body: 'Approved for phase 1',
              tainted: true,
              replyBody: null,
              repliedBy: null,
              repliedByName: null,
              repliedAt: null,
              replyCount: 0,
              replyUpdatedAt: null,
              resolutionStatus: 'open',
              resolvedBy: null,
              resolvedByName: null,
              resolvedAt: null,
              resolutionNote: null,
              linkedTaskId: null,
              linkedTaskKey: null,
              createdAt: '2026-12-10T10:00:00.000Z',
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
    expect(htmlWriter).toContain('portal-allow-feedback-toggle');
    expect(htmlWriter).toContain('portal-allowed-emails-form');
    expect(htmlWriter).toContain('client@example.com');
    expect(htmlWriter).toContain('portal-save-allowed-emails-btn');
    expect(htmlWriter).toContain('portal-updates-card');
    expect(htmlWriter).toContain('portal-vy-draft-btn');
    expect(htmlWriter).toContain(`portal-update-publish-${UPDATE_DRAFT_1}`);
    expect(htmlWriter).not.toContain(`portal-update-publish-${UPDATE_PUB_1}`);
    expect(htmlWriter).toContain('Vy gợi ý · AI');
    expect(htmlWriter).toContain('portal-feedback-card');
    expect(htmlWriter).toContain(`portal-feedback-tainted-${FEEDBACK_1}`);
    expect(htmlWriter).toContain(`portal-feedback-reply-input-${FEEDBACK_1}`);
    expect(htmlWriter).toContain(`portal-feedback-reply-btn-${FEEDBACK_1}`);
    expect(htmlWriter).toContain(`portal-feedback-share-comms-${FEEDBACK_1}`);
    expect(htmlWriter).toContain('Đưa vào Bình luận');
    expect(htmlWriter).not.toContain('Đưa vào Trao đổi');
    expect(catalog('vi').projects.portal.admin.feedbackShareToCommsSuccessToast).toBe(
      'Đã đưa phản hồi vào mục Thảo luận của dự án.',
    );
    expect(htmlWriter).toContain(`portal-feedback-convert-task-${FEEDBACK_1}`);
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
    expect(archivedHtml).not.toContain('portal-vy-draft-btn');
    expect(archivedHtml).not.toContain(`portal-feedback-reply-btn-${FEEDBACK_1}`);
    expect(archivedHtml).not.toContain(`portal-feedback-share-comms-${FEEDBACK_1}`);
    expect(archivedHtml).not.toContain(`portal-feedback-convert-task-${FEEDBACK_1}`);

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
    expect(htmlViewer).not.toContain('portal-save-allowed-emails-btn');
    expect(htmlViewer).not.toContain('portal-vy-draft-btn');
    expect(htmlViewer).not.toContain(`portal-feedback-reply-btn-${FEEDBACK_1}`);
    expect(htmlViewer).not.toContain(`portal-feedback-share-comms-${FEEDBACK_1}`);
    expect(htmlViewer).not.toContain(`portal-feedback-convert-task-${FEEDBACK_1}`);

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
    expect(htmlNonManagerWriter).not.toContain('portal-vy-draft-btn');
    expect(htmlNonManagerWriter).not.toContain(`portal-update-publish-${UPDATE_DRAFT_1}`);
    expect(htmlNonManagerWriter).not.toContain(`portal-feedback-reply-btn-${FEEDBACK_1}`);
    expect(htmlNonManagerWriter).toContain(`portal-feedback-share-comms-${FEEDBACK_1}`);
    expect(htmlNonManagerWriter).toContain(`portal-feedback-convert-task-${FEEDBACK_1}`);
  });

  it('sends capability token strictly in POST body with split-origin session header and handles OTP/feedback errors', async () => {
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
        referrerPolicy: 'no-referrer',
        body: JSON.stringify({ token: validToken }),
      }),
    );

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect(await loadProjectPortalView(validToken, fetchMock)).toEqual({ kind: 'rateLimited' });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ sent: true }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    expect(await requestProjectPortalOtp(validToken, 'Client@Example.Com ', fetchMock)).toEqual({ kind: 'sent' });
    expect(await requestProjectPortalOtp(validToken, 'not-an-email', fetchMock)).toEqual(
      expect.objectContaining({ kind: 'validationError' }),
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ verified: false, reason: 'invalid' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(await verifyProjectPortalOtp(validToken, 'client@example.com', '123456', fetchMock)).toEqual({
      kind: 'invalidCode',
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ verified: true, sessionToken: 'pp1.payload.sig' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(await verifyProjectPortalOtp(validToken, 'client@example.com', '654321', fetchMock)).toEqual({
      kind: 'verified',
    });

    // Subsequent /view and /feedback send PORTAL_SESSION_HEADER from memory.
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          requiresEmailOtp: false,
          org: 'Acme',
          brand: null,
          portalLabel: 'Acme Q4',
          expiresAt: '2027-12-31T00:00:00.000Z',
          showDueDate: true,
          allowClientFeedback: true,
          tasks: [],
          updates: [],
          feedback: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    expect(await loadProjectPortalView(validToken, fetchMock)).toMatchObject({ kind: 'ok' });
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/projects/portal/view'),
      expect.objectContaining({
        headers: expect.objectContaining({ [PORTAL_SESSION_HEADER]: 'pp1.payload.sig' }),
      }),
    );

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'PORTAL_FEEDBACK_LIMIT', message: 'limit' }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(
      await submitProjectPortalFeedback(
        { token: validToken, verdict: 'approved', authorName: 'Client A', portalTaskId: PTASK_1 },
        fetchMock,
      ),
    ).toEqual({ kind: 'limitReached' });
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/projects/portal/feedback'),
      expect.objectContaining({
        headers: expect.objectContaining({ [PORTAL_SESSION_HEADER]: 'pp1.payload.sig' }),
      }),
    );

    // 401 clears stored sessionToken so subsequent /view omits PORTAL_SESSION_HEADER.
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'PORTAL_OTP_REQUIRED', message: 'otp' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(
      await submitProjectPortalFeedback(
        { token: validToken, verdict: 'comment', authorName: 'Client A', body: 'Looks good' },
        fetchMock,
      ),
    ).toEqual({ kind: 'otpRequired' });

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          requiresEmailOtp: true,
          org: 'Acme',
          brand: null,
          expiresAt: '2027-12-31T00:00:00.000Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    await loadProjectPortalView(validToken, fetchMock);
    const lastViewCall = fetchMock.mock.calls.at(-1)?.[1];
    expect((lastViewCall?.headers as Record<string, string> | undefined)?.[PORTAL_SESSION_HEADER]).toBeUndefined();

    expect(parsePortalAllowedEmailsText('User1@Example.com, user1@example.com\nUser2@Example.com')).toEqual({
      ok: true,
      emails: ['user1@example.com', 'user2@example.com'],
    });
    expect(parsePortalAllowedEmailsText('bad-email')).toEqual({ ok: false });
    expect(
      parsePortalAllowedEmailsText(Array.from({ length: 11 }, (_, i) => `u${i}@example.com`).join(',')),
    ).toEqual({ ok: false });

    expect(portalShareUrl('https://app.ludy.vn/', `/-/portal/${validToken}`)).toBe(
      `https://app.ludy.vn/-/portal/${validToken}`,
    );

    // Fragment routing parity (/-/portal#<token>, #6284): validates 43-char fragment tokens cleanly.
    expect(portalTokenOfHash(`#${validToken}`)).toBe(validToken);
    expect(portalTokenOfHash(`  #${validToken}  `)).toBe(validToken);
    expect(portalTokenOfHash('#short-bad')).toBeNull();
    expect(portalTokenOfHash('')).toBeNull();
    const invalidFragmentHtml = renderWithIntl('vi', <PublicPortalHashPage />);
    expect(invalidFragmentHtml).toContain('client-portal-invalid');
  });

  it('wires aria-invalid and aria-describedby to error/hint IDs on allowed-email Textarea controls (#6284)', () => {
    const listData: ProjectPortalLinkListResult = {
      projectId: PROJECT_1,
      canWrite: true,
      canManage: true,
      links: [
        {
          id: LINK_1,
          projectId: PROJECT_1,
          label: 'Portal A11y',
          brand: null,
          wikiNotebookId: null,
          showPaymentStrip: false,
          paymentBankAccountId: null,
          showRetainerStatement: false,
          allowHandoverCsat: false,
          allowedEmails: ['client@example.com'],
          allowClientFeedback: false,
          showDueDate: true,
          state: 'live',
          expiresAt: '2026-12-31T00:00:00.000Z',
          revokedAt: null,
          createdBy: '00000000-0000-4000-8000-000000000099',
          createdByName: 'Minh',
          canManage: true,
          approvalSummary: { total: 0, approved: 0, changesRequested: 0, pending: 0 },
          tasks: [],
          feedback: [],
          updates: [],
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    };

    const cleanHtml = renderWithIntl(
      'vi',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="active"
        data={listData}
        isPending={false}
        error={null}
        tasks={[]}
        initialCreateOpen
      />,
    );
    const cleanAllowedTag = /<textarea[^>]*data-testid="portal-allowed-emails-input"[^>]*>/.exec(cleanHtml)?.[0] ?? '';
    expect(cleanAllowedTag).toContain('id="portal-allowed-emails"');
    expect(cleanAllowedTag).toContain('aria-describedby="portal-allowed-emails-hint"');
    expect(cleanAllowedTag).not.toContain('aria-invalid=');
    expect(cleanHtml).toContain('id="portal-allowed-emails-hint"');
    expect(cleanHtml).not.toContain('id="portal-allowed-emails-error"');

    const cleanCreateTag = /<textarea[^>]*data-testid="portal-create-allowed-emails"[^>]*>/.exec(cleanHtml)?.[0] ?? '';
    expect(cleanCreateTag).toContain('id="portal-create-allowed-emails"');
    expect(cleanCreateTag).not.toContain('aria-invalid=');
    expect(cleanCreateTag).not.toContain('aria-describedby=');
    expect(cleanHtml).not.toContain('id="portal-create-allowed-emails-error"');

    const errMsg = catalog('vi').projects.portal.admin.allowedEmailsInvalid.replace('{max, number}', '10');
    const errorHtml = renderWithIntl(
      'vi',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="active"
        data={listData}
        isPending={false}
        error={null}
        tasks={[]}
        initialCreateOpen
        initialAllowedEmailsError={errMsg}
        initialCreateEmailError={errMsg}
      />,
    );
    const errAllowedTag = /<textarea[^>]*data-testid="portal-allowed-emails-input"[^>]*>/.exec(errorHtml)?.[0] ?? '';
    expect(errAllowedTag).toContain('aria-invalid="true"');
    expect(errAllowedTag).toContain('aria-describedby="portal-allowed-emails-hint portal-allowed-emails-error"');
    expect(errorHtml).toContain('id="portal-allowed-emails-error"');

    const errCreateTag = /<textarea[^>]*data-testid="portal-create-allowed-emails"[^>]*>/.exec(errorHtml)?.[0] ?? '';
    expect(errCreateTag).toContain('aria-invalid="true"');
    expect(errCreateTag).toContain('aria-describedby="portal-create-allowed-emails-error"');
    expect(errorHtml).toContain('id="portal-create-allowed-emails-error"');
  });

  it('renders ProjectPortalPanelView wiki guide selector with sharedNotebooks and unavailable fallback (#10692)', () => {
    const sharedNotebook: NotebookSummary = {
      id: '01950000-0000-7000-8000-000000000901',
      authorUserId: '00000000-0000-4000-8000-000000000099',
      mine: true,
      editable: true,
      visibility: 'org',
      name: 'Client Handbook',
      stackName: null,
      pinned: false,
      sortKey: 'a',
      noteCount: 4,
      revision: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const listData: ProjectPortalLinkListResult = {
      projectId: PROJECT_1,
      canWrite: true,
      canManage: true,
      links: [
        {
          id: LINK_1,
          projectId: PROJECT_1,
          label: 'Portal Wiki Guide Test',
          brand: null,
          wikiNotebookId: '01950000-0000-7000-8000-000000000999',
          showPaymentStrip: false,
          paymentBankAccountId: null,
          showRetainerStatement: false,
          allowHandoverCsat: false,
          allowedEmails: null,
          allowClientFeedback: false,
          showDueDate: true,
          state: 'live',
          expiresAt: '2026-12-31T00:00:00.000Z',
          revokedAt: null,
          createdBy: '00000000-0000-4000-8000-000000000099',
          createdByName: 'Minh',
          canManage: true,
          approvalSummary: { total: 0, approved: 0, changesRequested: 0, pending: 0 },
          tasks: [],
          updates: [],
          feedback: [],
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    };

    const html = renderWithIntl(
      'en',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="active"
        data={listData}
        isPending={false}
        error={null}
        tasks={[]}
        initialCreateOpen
        sharedNotebooks={[sharedNotebook]}
        notesAvailable
      />,
    );
    expect(html).toContain('data-testid="portal-wiki-guide-select"');
    expect(html).toContain('data-testid="portal-create-wiki-guide"');
    expect(html).toContain('Client Handbook');
    expect(html).toContain('Attached notebook (unavailable)');
  });
});
