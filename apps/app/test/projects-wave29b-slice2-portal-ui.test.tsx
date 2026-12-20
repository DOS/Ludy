// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR DOM tests for Wave 29B Slice 2 (#9787, parent #9785):
// - Safe portal branding (PNG/JPEG/WebP data URI only; SVG, http(s), javascript, and oversized rejected fail-closed)
// - PortalBrandHeader accent stripe, expiry badge, and approval progress summary
// - PortalDeliverableCard inline Approve / Request changes / Comment quick actions, scoped thread, and team-reply badge
// - PublicPortalView approval filter pills & branded embedded PublicIntakeFormCard (progress, aria-live summary, receipt)
// - ProjectPortalPanelView admin branding + WCAG contrast warning, approvalRequired toggles, feedback filter chips,
//   resolve/reopen with resolution note, linkedTaskKey revision badge, Slice 3 reply-assist slot, and org/epoch guards
// - ProjectTriagePanel quick source filter pill for Biểu mẫu tiếp nhận (projects.intake_form) with pending count badge.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type {
  ProjectPortalLinkListResult,
  ProjectPortalPublicTask,
  ProjectTaskCard,
  ProjectTriageListResult,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import type { PublicPortalState } from '../src/routes/portal.$token.tsx';

const triageState = vi.hoisted(() => ({ data: null as ProjectTriageListResult | null }));

vi.stubGlobal('window', {
  location: { origin: 'https://app.ludy.test', hash: '' },
  navigator: { clipboard: { writeText: async () => undefined } },
});

afterAll(() => {
  vi.unstubAllGlobals();
  setCurrentOrg(null);
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['projects', 'meetings', 'crm'],
  useModulesVersion: () => 0,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000011' }),
    useNavigate: () => () => Promise.resolve(),
    Link: ({ children, to, params: _p, search: _s, ...props }: Record<string, unknown>) =>
      createElement('a', { href: String(to ?? '#'), ...props }, children as never),
  };
});

vi.mock('@ludy/ui/components/dialog', () => {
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

vi.mock('../src/lib/api.ts', () => {
  const proxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'queryOptions') {
          return ({ input }: { input?: unknown } = {}) => ({
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => triageState.data,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => opts;
        }
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        return proxy([...path, prop]);
      },
      apply() {
        return Promise.resolve(undefined);
      },
    });
  return {
    client: proxy([]),
    orpc: proxy([]),
    queryClient: new QueryClient(),
    errorMessage: (e: unknown) => String(e),
  };
});

const { PortalBrandHeader } = await import('../src/components/projects/portal-brand-header.tsx');
const { PortalDeliverableCard } = await import('../src/components/projects/portal-deliverable-card.tsx');
const { ProjectPortalPanelView } = await import('../src/components/project-portal-panel.tsx');
const { ProjectTriagePanel } = await import('../src/components/project-triage-panel.tsx');
const {
  PORTAL_BRAND_LOGO_MAX_DECODED_BYTES,
  isPortalBrandAccentLowContrast,
  isSafePortalBrandLogo,
  matchesPortalApprovalFilter,
  normalizePortalBrandAccent,
  portalBrandAccentContrast,
  portalBrandAccentStyle,
  resolvePortalTaskEffectiveVerdict,
  submitProjectPortalFeedback,
  summarizePortalPublicApprovals,
  validatePortalLogoFile,
} = await import('../src/lib/project-portal.ts');
const {
  capturePortalOrgEpochContext,
  invalidateProjectPortalQueries,
  isSamePortalOrgEpochContext,
} = await import('../src/lib/project-portal-admin.ts');
const { PublicPortalView } = await import('../src/routes/portal.$token.tsx');
const { PublicIntakeFormCard } = await import('../src/routes/public-intake.tsx');

const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const LINK_1 = '00000000-0000-4000-8000-000000000101';
const TASK_1 = '00000000-0000-4000-8000-000000000201';
const TASK_REV_1 = '00000000-0000-4000-8000-000000000209';
const PTASK_1 = '00000000-0000-4000-8000-000000000301';
const PTASK_2 = '00000000-0000-4000-8000-000000000302';
const PTASK_3 = '00000000-0000-4000-8000-000000000303';
const MS_1 = '00000000-0000-4000-8000-000000000401';
const FILE_1 = '00000000-0000-4000-8000-000000000501';
const FB_1 = '00000000-0000-4000-8000-000000000601';
const FB_2 = '00000000-0000-4000-8000-000000000602';
const FB_GEN = '00000000-0000-4000-8000-000000000603';
const TRIAGE_INTAKE = '00000000-0000-4000-8000-000000000701';
const TRIAGE_MANUAL = '00000000-0000-4000-8000-000000000702';

const VALID_PNG_DATA_URI = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const VALID_WEBP_DATA_URI = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
const EVIL_SVG_DATA_URI = 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+';

function renderWithIntl(locale: 'vi' | 'en', node: React.ReactElement, qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Wave 29B Slice 2: Interactive Client Portal, Branded Intake & Triage Polish (#9787)', () => {
  it('enforces fail-closed brand logo validation (accepts PNG/JPEG/WebP data URI only; rejects SVG, external URLs, oversized)', () => {
    expect(isSafePortalBrandLogo(VALID_PNG_DATA_URI)).toBe(true);
    expect(isSafePortalBrandLogo(VALID_WEBP_DATA_URI)).toBe(true);
    expect(isSafePortalBrandLogo(EVIL_SVG_DATA_URI)).toBe(false);
    expect(isSafePortalBrandLogo('https://evil.example/logo.png')).toBe(false);
    expect(isSafePortalBrandLogo('http://evil.example/logo.png')).toBe(false);
    expect(isSafePortalBrandLogo('javascript:alert(1)')).toBe(false);
    expect(isSafePortalBrandLogo(`data:image/png;base64,${'A'.repeat(90000)}`)).toBe(false);

    expect(validatePortalLogoFile({ type: 'image/svg+xml', name: 'logo.svg', size: 1024 })).toEqual({
      ok: false,
      reason: 'svg',
    });
    expect(validatePortalLogoFile({ type: '', name: 'vector.SVG', size: 1024 })).toEqual({
      ok: false,
      reason: 'svg',
    });
    expect(validatePortalLogoFile({ type: 'image/gif', name: 'anim.gif', size: 1024 })).toEqual({
      ok: false,
      reason: 'type',
    });
    expect(
      validatePortalLogoFile({ type: 'image/png', name: 'big.png', size: PORTAL_BRAND_LOGO_MAX_DECODED_BYTES + 1 }),
    ).toEqual({
      ok: false,
      reason: 'tooLarge',
    });
    expect(validatePortalLogoFile({ type: 'image/webp', name: 'logo.webp', size: 4096 })).toEqual({
      ok: true,
      mime: 'image/webp',
    });

    expect(normalizePortalBrandAccent('#0F766E')).toBe('#0f766e');
    expect(normalizePortalBrandAccent('red')).toBeNull();
    expect(portalBrandAccentStyle('#0f766e')).toEqual({ '--portal-brand-accent': '#0f766e' });
    expect(portalBrandAccentStyle('javascript:1')).toBeUndefined();
    expect(portalBrandAccentContrast('#0f766e')).toBeGreaterThanOrEqual(4.5);
    expect(isPortalBrandAccentLowContrast('#0f766e')).toBe(false);
    expect(isPortalBrandAccentLowContrast('#facc15')).toBe(true);
  });

  it('renders PortalBrandHeader with validated logo + accent stripe and omits img for SVG or external URLs', () => {
    const validHtml = renderWithIntl(
      'vi',
      <PortalBrandHeader
        brand={{ name: 'Xưởng Thiết Kế Minh Anh', logo: VALID_PNG_DATA_URI, accent: '#0f766e', hideCrove: false }}
        org="Org Gốc"
        portalLabel="Bàn giao Thiết kế Q2"
        expiresAt="2027-07-01T00:00:00.000Z"
        doneCount={2}
        totalTaskCount={3}
        approvalSummary={{ total: 3, approved: 1, changesRequested: 1, awaiting: 1 }}
      />,
    );
    expect(validHtml).toContain('portal-brand-header');
    expect(validHtml).toContain('portal-brand-accent-stripe');
    expect(validHtml).toContain('--portal-brand-accent:#0f766e');
    expect(validHtml).toContain('portal-brand-logo');
    expect(validHtml).toContain('Xưởng Thiết Kế Minh Anh');
    expect(validHtml).toContain('portal-brand-approval-summary');
    expect(validHtml).toContain('1 đã duyệt');
    expect(validHtml).toContain('1 cần chỉnh sửa');
    expect(validHtml).toContain('1 chờ duyệt');

    const svgHtml = renderWithIntl(
      'vi',
      <PortalBrandHeader
        brand={{ name: null, logo: EVIL_SVG_DATA_URI, accent: 'not-a-color', hideCrove: false }}
        org="Studio Sáng Tạo"
        portalLabel="Cổng An Toàn"
        expiresAt="2027-07-01T00:00:00.000Z"
      />,
    );
    expect(svgHtml).not.toContain('portal-brand-logo');
    expect(svgHtml).not.toContain('<img');
    expect(svgHtml).not.toContain('portal-brand-accent-stripe');
    expect(svgHtml).toContain('Studio Sáng Tạo');

    const externalHtml = renderWithIntl(
      'en',
      <PortalBrandHeader
        brand={{ name: 'Acme', logo: 'https://cdn.evil.test/logo.png', accent: null, hideCrove: false }}
        org="Acme Org"
        portalLabel="Acme Portal"
        expiresAt="2027-07-01T00:00:00.000Z"
      />,
    );
    expect(externalHtml).not.toContain('portal-brand-logo');
    expect(externalHtml).not.toContain('<img');
  });

  it('renders PortalDeliverableCard inline quick actions, composer, scoped thread, and posts exact Slice 1 feedback payloads', async () => {
    const task: ProjectPortalPublicTask = {
      id: PTASK_1,
      title: 'Trang chủ bản thiết kế v2',
      summary: 'Đã cập nhật bố cục di động.',
      status: 'in_review',
      due: '2027-06-20T00:00:00.000Z',
      milestoneId: MS_1,
      latestVerdict: 'changes_requested',
    };

    const htmlVi = renderWithIntl(
      'vi',
      <PortalDeliverableCard
        task={task}
        token={'a'.repeat(43)}
        showDueDate
        allowClientFeedback
        milestoneName="Cột mốc 1: Giao diện"
        deliverableFiles={[
          {
            id: FILE_1,
            portalTaskId: PTASK_1,
            taskTitle: task.title,
            filename: 'trang-chu-v2.pdf',
            contentType: 'application/pdf',
            sizeBytes: 12288,
          },
        ]}
        feedbackItems={[
          {
            id: FB_1,
            portalTaskId: PTASK_1,
            verdict: 'changes_requested',
            authorName: 'Chị Hương',
            body: 'Đổi cỡ chữ phần chân trang lớn hơn.',
            tainted: true,
            replyBody: 'Nhóm đã tăng cỡ chữ lên 14px và cập nhật bản v2.',
            repliedAt: '2027-06-12T08:00:00.000Z',
            createdAt: '2027-06-11T08:00:00.000Z',
          },
        ]}
        downloadingFileId={null}
        onDownloadFile={() => undefined}
        defaultAuthorName="Chị Hương"
        onAuthorNameChange={() => undefined}
        initialComposerVerdict="comment"
      />,
    );

    expect(htmlVi).toContain(`portal-task-milestone-${PTASK_1}`);
    expect(htmlVi).toContain('Cột mốc 1: Giao diện');
    expect(htmlVi).toContain(`portal-deliverable-files-${PTASK_1}`);
    expect(htmlVi).toContain('trang-chu-v2.pdf');
    expect(htmlVi).toContain(`portal-deliverable-approve-btn-${PTASK_1}`);
    expect(htmlVi).toContain(`portal-deliverable-changes-btn-${PTASK_1}`);
    expect(htmlVi).toContain(`portal-deliverable-comment-btn-${PTASK_1}`);
    expect(htmlVi).toContain('Phê duyệt');
    expect(htmlVi).toContain('Yêu cầu chỉnh sửa');
    expect(htmlVi).toContain('Bình luận');
    expect(htmlVi).toContain(`portal-deliverable-composer-${PTASK_1}`);
    expect(htmlVi).toContain(`portal-deliverable-thread-${PTASK_1}`);
    expect(htmlVi).toContain(`portal-public-feedback-${FB_1}`);
    expect(htmlVi).toContain(`portal-public-feedback-reply-${FB_1}`);
    expect(htmlVi).toContain(`portal-public-feedback-replied-badge-${FB_1}`);
    expect(htmlVi).toContain('Nhóm đã phản hồi');
    expect(htmlVi).toContain('min-h-11');

    const token = 'z'.repeat(43);
    const seenBodies: unknown[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenBodies.push(parsed);
      return new Response(
        JSON.stringify({
          feedback: {
            id: FB_2,
            portalTaskId: parsed.portalTaskId ?? null,
            verdict: parsed.verdict,
            authorName: parsed.authorName,
            body: parsed.body ?? null,
            tainted: true,
            replyBody: null,
            repliedAt: null,
            createdAt: '2027-06-15T09:00:00.000Z',
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    };

    const approveRes = await submitProjectPortalFeedback(
      { token, portalTaskId: PTASK_1, verdict: 'approved', authorName: 'Chị Hương', body: null },
      mockFetch,
    );
    expect(approveRes.kind).toBe('ok');

    const changesRes = await submitProjectPortalFeedback(
      { token, portalTaskId: PTASK_1, verdict: 'changes_requested', authorName: 'Chị Hương', body: 'Chỉnh lại lề' },
      mockFetch,
    );
    expect(changesRes.kind).toBe('ok');

    const emptyCommentRes = await submitProjectPortalFeedback(
      { token, portalTaskId: PTASK_1, verdict: 'comment', authorName: 'Chị Hương', body: '   ' },
      mockFetch,
    );
    expect(emptyCommentRes.kind).toBe('validationError');

    const commentRes = await submitProjectPortalFeedback(
      { token, portalTaskId: PTASK_1, verdict: 'comment', authorName: 'Chị Hương', body: 'Hỏi thêm về font' },
      mockFetch,
    );
    expect(commentRes.kind).toBe('ok');
    expect(seenBodies).toHaveLength(3);
  });

  it('filters deliverables by approval pills and renders branded embedded PublicIntakeFormCard with progress, aria-live summary, and receipt', () => {
    const tasks: ProjectPortalPublicTask[] = [
      { id: PTASK_1, title: 'Bản duyệt xong', summary: null, status: 'done', due: null, latestVerdict: 'approved' },
      { id: PTASK_2, title: 'Bản cần sửa', summary: null, status: 'in_review', due: null, latestVerdict: 'changes_requested' },
      { id: PTASK_3, title: 'Bản chờ duyệt', summary: null, status: 'todo', due: null, latestVerdict: null },
    ];
    expect(summarizePortalPublicApprovals(tasks)).toEqual({
      total: 3,
      approved: 1,
      changesRequested: 1,
      awaiting: 1,
    });
    expect(tasks.filter((item) => matchesPortalApprovalFilter(item, 'approved')).map((t) => t.id)).toEqual([PTASK_1]);
    expect(tasks.filter((item) => matchesPortalApprovalFilter(item, 'changes_requested')).map((t) => t.id)).toEqual([PTASK_2]);
    expect(tasks.filter((item) => matchesPortalApprovalFilter(item, 'awaiting')).map((t) => t.id)).toEqual([PTASK_3]);

    // Approving a deliverable and later adding a plain comment keeps it approved in summary, filter, and card badge.
    const approvedThenCommentedTask: ProjectPortalPublicTask = {
      id: PTASK_1,
      title: 'Bản đã duyệt có thêm bình luận',
      summary: null,
      status: 'done',
      due: null,
      latestVerdict: 'comment',
    };
    const approvedThenCommentedFeedback = [
      {
        id: FB_2,
        portalTaskId: PTASK_1,
        verdict: 'comment' as const,
        authorName: 'Chị Hương',
        body: 'Cảm ơn nhóm nhiều nhé!',
        tainted: true as const,
        replyBody: null,
        repliedAt: null,
        createdAt: '2027-06-15T10:00:00.000Z',
      },
      {
        id: FB_1,
        portalTaskId: PTASK_1,
        verdict: 'approved' as const,
        authorName: 'Chị Hương',
        body: 'Duyệt bản cuối.',
        tainted: true as const,
        replyBody: null,
        repliedAt: null,
        createdAt: '2027-06-14T10:00:00.000Z',
      },
    ];
    expect(resolvePortalTaskEffectiveVerdict(approvedThenCommentedTask, approvedThenCommentedFeedback)).toBe('approved');
    expect(summarizePortalPublicApprovals([approvedThenCommentedTask], approvedThenCommentedFeedback)).toEqual({
      total: 1,
      approved: 1,
      changesRequested: 0,
      awaiting: 0,
    });
    expect(matchesPortalApprovalFilter(approvedThenCommentedTask, 'approved', approvedThenCommentedFeedback)).toBe(true);
    expect(matchesPortalApprovalFilter(approvedThenCommentedTask, 'awaiting', approvedThenCommentedFeedback)).toBe(false);
    const preservedHtml = renderWithIntl(
      'vi',
      <PortalDeliverableCard
        task={approvedThenCommentedTask}
        token={'b'.repeat(43)}
        showDueDate={false}
        allowClientFeedback
        deliverableFiles={[]}
        feedbackItems={approvedThenCommentedFeedback}
        downloadingFileId={null}
        onDownloadFile={() => undefined}
        defaultAuthorName="Chị Hương"
        onAuthorNameChange={() => undefined}
      />,
    );
    expect(preservedHtml).toContain(`portal-task-verdict-${PTASK_1}`);
    expect(preservedHtml).toContain('Khách đã duyệt');

    const portalState: PublicPortalState = {
      kind: 'ok',
      view: {
        requiresEmailOtp: false,
        org: 'Studio Sáng Tạo',
        brand: { name: 'Studio Sáng Tạo', logo: VALID_PNG_DATA_URI, accent: '#0f766e', hideCrove: false },
        portalLabel: 'Cổng Bàn Giao 29B',
        expiresAt: '2027-07-01T00:00:00.000Z',
        showDueDate: true,
        allowClientFeedback: true,
        tasks,
        updates: [],
        feedback: [
          {
            id: FB_GEN,
            portalTaskId: null,
            verdict: 'comment',
            authorName: 'Anh Nam',
            body: 'Tiến độ tổng thể rất tốt.',
            tainted: true,
            replyBody: null,
            repliedAt: null,
            createdAt: '2027-06-14T10:00:00.000Z',
          },
        ],
        intakeForm: {
          title: 'Yêu cầu bổ sung phạm vi',
          description: 'Điền thông tin để gửi vào hộp phân loại.',
          allowedFields: { description: true, priority: true, submitterName: true, submitterContact: true },
          customQuestions: [
            { key: 'page_url', label: 'Đường dẫn trang', type: 'url', required: true },
          ],
        },
      },
    };

    const filteredHtml = renderWithIntl(
      'vi',
      <PublicPortalView state={portalState} token={'b'.repeat(43)} initialApprovalFilter="changes_requested" />,
    );
    expect(filteredHtml).toContain('portal-approval-filter-pills');
    expect(filteredHtml).toContain('portal-approval-filter-all');
    expect(filteredHtml).toContain('portal-approval-filter-approved');
    expect(filteredHtml).toContain('portal-approval-filter-changes_requested');
    expect(filteredHtml).toContain('portal-approval-filter-awaiting');
    expect(filteredHtml).toContain(`portal-task-card-${PTASK_2}`);
    expect(filteredHtml).not.toContain(`portal-task-card-${PTASK_1}`);
    expect(filteredHtml).not.toContain(`portal-task-card-${PTASK_3}`);
    expect(filteredHtml).toContain(`portal-public-feedback-${FB_GEN}`);

    const requestTabHtml = renderWithIntl(
      'vi',
      <PublicPortalView state={portalState} token={'b'.repeat(43)} initialTab="request" />,
    );
    expect(requestTabHtml).toContain('client-portal-intake-section');
    expect(requestTabHtml).toContain('portal-intake-brand-stripe');
    expect(requestTabHtml).toContain('portal-intake-brand-logo');
    expect(requestTabHtml).toContain('portal-intake-required-progress');
    expect(requestTabHtml).toContain('Đã điền 0/2 mục bắt buộc');
    expect(requestTabHtml).toContain('aria-live="polite"');

    const validationAndReceiptHtml = renderWithIntl(
      'vi',
      <PublicIntakeFormCard
        token={'b'.repeat(43)}
        title="Biểu mẫu tiếp nhận"
        description={null}
        allowedFields={{ description: true, priority: false, submitterName: false, submitterContact: false }}
        brand={{ name: 'Bad Logo Co', logo: EVIL_SVG_DATA_URI, accent: '#0f766e', hideCrove: false }}
        initialValidationErrors={['Vui lòng nhập tiêu đề yêu cầu.']}
      />,
    );
    expect(validationAndReceiptHtml).toContain('public-intake-validation-summary');
    expect(validationAndReceiptHtml).toContain('Vui lòng nhập tiêu đề yêu cầu.');
    expect(validationAndReceiptHtml).not.toContain('public-intake-brand-logo');

    const receiptHtml = renderWithIntl(
      'vi',
      <PublicIntakeFormCard
        token={'b'.repeat(43)}
        title="Biểu mẫu tiếp nhận"
        description={null}
        allowedFields={{ description: true, priority: false, submitterName: false, submitterContact: false }}
        brand={{ name: 'Studio Sáng Tạo', logo: VALID_PNG_DATA_URI, accent: '#0f766e', hideCrove: false }}
        initialSubmittedReceipt={{ submittedAt: '2027-06-15T10:30:00.000Z', title: 'Sửa màu nút đăng ký' }}
      />,
    );
    expect(receiptHtml).toContain('public-intake-receipt');
    expect(receiptHtml).toContain('public-intake-receipt-badge');
    expect(receiptHtml).toContain('Sửa màu nút đăng ký');
    expect(receiptHtml).toContain('public-intake-receipt-time');
  });

  it('renders ProjectPortalPanelView admin branding with contrast warning, approval toggles, resolve/reopen, linked revision task badge, and Slice 3 slot', () => {
    const tasks: ProjectTaskCard[] = [
      {
        id: TASK_1,
        title: 'Thiết kế trang chủ',
        description: null,
        status: 'in_review',
        columnId: null,
        assigneePositionId: null,
        startOn: null,
        due: null,
        checklist: [],
        revision: 1,
        tainted: false,
        checkedOut: false,
        commentCount: 0,
        createdAt: '2027-06-01T00:00:00.000Z',
        addedAt: '2027-06-01T00:00:00.000Z',
        cycleId: null,
        storyPoints: null,
        estimatedMinutes: null,
        openBlockerCount: 0,
        blockingCount: 0,
        taskNumber: 1,
        taskKey: 'PRJ-1',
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
          label: 'Portal Khách hàng 29B',
          brand: {
            name: 'Agency Minh Anh',
            logo: VALID_PNG_DATA_URI,
            accent: '#facc15',
            hideCrove: false,
          },
          wikiNotebookId: null,
          showPaymentStrip: false,
          paymentBankAccountId: null,
          showRetainerStatement: false,
          allowHandoverCsat: false,
          allowedEmails: null,
          allowClientFeedback: true,
          showDueDate: true,
          state: 'live',
          expiresAt: '2027-07-01T00:00:00.000Z',
          revokedAt: null,
          createdBy: '00000000-0000-4000-8000-000000000099',
          createdByName: 'Minh',
          canManage: true,
          approvalSummary: { total: 2, approved: 1, changesRequested: 1, pending: 0 },
          tasks: [
            {
              id: PTASK_1,
              portalLinkId: LINK_1,
              projectId: PROJECT_1,
              taskId: TASK_1,
              clientTitle: 'Trang chủ bản mới',
              clientSummary: null,
              approvalRequired: true,
              sortOrder: 0,
              addedBy: '00000000-0000-4000-8000-000000000099',
              taskTitle: 'Thiết kế trang chủ',
              taskStatus: 'in_review',
              taskDue: null,
              hiddenByLegalEntity: false,
              createdAt: '2027-06-01T00:00:00.000Z',
              updatedAt: '2027-06-01T00:00:00.000Z',
            },
          ],
          updates: [],
          feedback: [
            {
              id: FB_1,
              portalLinkId: LINK_1,
              projectId: PROJECT_1,
              portalTaskId: PTASK_1,
              verdict: 'changes_requested',
              authorName: 'Lan Anh',
              body: 'Cần đổi lại ảnh bìa.',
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
              linkedTaskId: TASK_REV_1,
              linkedTaskKey: 'PRJ-42',
              createdAt: '2027-06-10T10:00:00.000Z',
            },
            {
              id: FB_2,
              portalLinkId: LINK_1,
              projectId: PROJECT_1,
              portalTaskId: PTASK_1,
              verdict: 'approved',
              authorName: 'Lan Anh',
              body: 'Phần đầu trang đạt yêu cầu.',
              tainted: true,
              replyBody: 'Cảm ơn chị đã xác nhận.',
              repliedBy: '00000000-0000-4000-8000-000000000099',
              repliedByName: 'Minh',
              repliedAt: '2027-06-11T10:00:00.000Z',
              replyCount: 1,
              replyUpdatedAt: '2027-06-11T10:00:00.000Z',
              resolutionStatus: 'resolved',
              resolvedBy: '00000000-0000-4000-8000-000000000099',
              resolvedByName: 'Minh',
              resolvedAt: '2027-06-11T11:00:00.000Z',
              resolutionNote: 'Đã chốt thiết kế đầu trang.',
              linkedTaskId: null,
              linkedTaskKey: null,
              createdAt: '2027-06-09T10:00:00.000Z',
            },
          ],
          createdAt: '2027-06-01T00:00:00.000Z',
          updatedAt: '2027-06-01T00:00:00.000Z',
        },
      ],
    };

    const html = renderWithIntl(
      'vi',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="active"
        data={listData}
        isPending={false}
        error={null}
        tasks={tasks}
        initialResolvingFeedbackId={FB_1}
        renderFeedbackReplyAssist={({ feedback }) => (
          <div data-testid={`slice3-slot-${feedback.id}`}>Slice 3 Assist</div>
        )}
      />,
    );

    expect(html).toContain('portal-branding-form');
    expect(html).toContain('portal-brand-contrast-warning');
    expect(html).toContain('portal-brand-logo-preview');
    expect(html).toContain('portal-brand-save-btn');
    expect(html).toContain('portal-admin-approval-progress');
    expect(html).toContain(`portal-task-approval-badge-${PTASK_1}`);
    expect(html).toContain(`portal-task-approval-toggle-${PTASK_1}`);
    expect(html).toContain('portal-admin-feedback-filters');
    expect(html).toContain('portal-feedback-filter-unreplied');
    expect(html).toContain('portal-feedback-filter-changes_requested');
    expect(html).toContain('portal-feedback-filter-resolved');
    expect(html).toContain(`portal-feedback-linked-task-${FB_1}`);
    expect(html).toContain('PRJ-42');
    expect(html).toContain(`portal-feedback-resolve-form-${FB_1}`);
    expect(html).toContain(`portal-feedback-resolution-note-input-${FB_1}`);
    expect(html).toContain(`portal-feedback-resolved-badge-${FB_2}`);
    expect(html).toContain('Đã chốt thiết kế đầu trang.');
    expect(html).toContain(`portal-feedback-reopen-btn-${FB_2}`);
    expect(html).toContain(`portal-feedback-reply-slot-${FB_1}`);
    expect(html).toContain(`slice3-slot-${FB_1}`);
    expect(html).not.toContain('Hỏi Ly');

    const resolvedOnlyHtml = renderWithIntl(
      'vi',
      <ProjectPortalPanelView
        projectId={PROJECT_1}
        projectStatus="active"
        data={listData}
        isPending={false}
        error={null}
        tasks={tasks}
        initialFeedbackFilter="resolved"
      />,
    );
    expect(resolvedOnlyHtml).toContain(`portal-feedback-row-${FB_2}`);
    expect(resolvedOnlyHtml).not.toContain(`portal-feedback-row-${FB_1}`);
  });

  it('guards portal cache invalidation against cross-org switch and cache epoch bumps', () => {
    const qc = new QueryClient();
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');
    setCurrentOrg('org-alpha');

    const ctx = capturePortalOrgEpochContext(qc);
    expect(isSamePortalOrgEpochContext(qc, ctx)).toBe(true);
    expect(invalidateProjectPortalQueries(qc, [['portal', PROJECT_1]], ctx)).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);

    setCurrentOrg('org-beta');
    expect(isSamePortalOrgEpochContext(qc, ctx)).toBe(false);
    expect(invalidateProjectPortalQueries(qc, [['portal', PROJECT_1]], ctx)).toBe(false);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);

    setCurrentOrg('org-alpha');
    bumpCacheEpoch(qc);
    expect(isSamePortalOrgEpochContext(qc, ctx)).toBe(false);
    expect(invalidateProjectPortalQueries(qc, [['portal', PROJECT_1]], ctx)).toBe(false);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });

  it('renders quick source filter pill for Biểu mẫu tiếp nhận with pending count badge in ProjectTriagePanel', () => {
    const data: ProjectTriageListResult = {
      items: [
        {
          id: TRIAGE_INTAKE,
          projectId: PROJECT_1,
          projectName: 'Dự án Website',
          projectVisibility: 'org',
          sourceType: 'projects.intake_form',
          sourceId: null,
          sourceChannel: 'portal',
          sourceMessageId: null,
          sourceContactLabel: null,
          sourceLabel: 'Biểu mẫu khách hàng',
          slaDueAt: null,
          clientNotifiedAt: null,
          clientNotifiedBy: null,
          linkedTask: null,
          readyToNotifyClient: false,
          status: 'pending',
          priority: 'high',
          title: 'Khách yêu cầu bổ sung trang báo giá',
          description: null,
          tainted: true,
          snoozedUntil: null,
          snoozeElapsed: false,
          acceptedTaskId: null,
          mergedIntoTaskId: null,
          declineReason: null,
          triagedBy: null,
          triagedByName: null,
          triagedAt: null,
          createdBy: '00000000-0000-4000-8000-000000000501',
          createdByName: 'Minh',
          createdAt: '2027-06-10T09:00:00.000Z',
          updatedAt: '2027-06-10T09:00:00.000Z',
        },
        {
          id: TRIAGE_MANUAL,
          projectId: PROJECT_1,
          projectName: 'Dự án Website',
          projectVisibility: 'org',
          sourceType: 'manual',
          sourceId: null,
          sourceChannel: 'manual',
          sourceMessageId: null,
          sourceContactLabel: null,
          sourceLabel: null,
          slaDueAt: null,
          clientNotifiedAt: null,
          clientNotifiedBy: null,
          linkedTask: null,
          readyToNotifyClient: false,
          status: 'pending',
          priority: 'low',
          title: 'Mục nhập thủ công nội bộ',
          description: null,
          tainted: false,
          snoozedUntil: null,
          snoozeElapsed: false,
          acceptedTaskId: null,
          mergedIntoTaskId: null,
          declineReason: null,
          triagedBy: null,
          triagedByName: null,
          triagedAt: null,
          createdBy: '00000000-0000-4000-8000-000000000501',
          createdByName: 'Minh',
          createdAt: '2027-06-09T09:00:00.000Z',
          updatedAt: '2027-06-09T09:00:00.000Z',
        },
      ],
      nextCursor: null,
      counts: { pending: 2, snoozed: 0, accepted: 0, merged: 0, declined: 0, snoozeElapsed: 0 },
      projects: [{ id: PROJECT_1, name: 'Dự án Website', visibility: 'org', status: 'active', canWrite: true }],
      seats: [],
      columns: [],
      cycles: [],
      openTasks: [],
      aiStatus: { available: false, reason: 'off', resetOn: null },
    };

    triageState.data = data;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(
      ['orpc', 'projects', 'triage', 'list', { projectId: PROJECT_1, statuses: ['pending'], limit: 100 }],
      data,
    );
    qc.setQueryData(
      [
        'orpc',
        'projects',
        'triage',
        'list',
        { projectId: PROJECT_1, statuses: ['pending'], sourceChannels: ['portal'], limit: 100 },
      ],
      {
        ...data,
        items: data.items.filter((item) => item.sourceChannel === 'portal'),
      },
    );

    const allHtml = renderWithIntl('vi', <ProjectTriagePanel orgSlug="demo-org" projectId={PROJECT_1} />, qc);
    expect(allHtml).toContain('triage-channel-filter-chips');
    expect(allHtml).toContain('triage-channel-filter-portal');
    expect(allHtml).toContain('Cổng khách hàng');
    expect(allHtml).toContain(`triage-item-row-${TRIAGE_INTAKE}`);
    expect(allHtml).toContain(`triage-item-row-${TRIAGE_MANUAL}`);

    const intakeOnlyHtml = renderWithIntl(
      'vi',
      <ProjectTriagePanel orgSlug="demo-org" projectId={PROJECT_1} initialSourceFilter="projects.intake_form" />,
      qc,
    );
    expect(intakeOnlyHtml).toContain(`triage-item-row-${TRIAGE_INTAKE}`);
    expect(intakeOnlyHtml).not.toContain(`triage-item-row-${TRIAGE_MANUAL}`);
    expect(intakeOnlyHtml).toContain('min-h-11');
  });
});
