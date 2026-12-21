// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 32B Slice 2 (#10330):
// Client Portal Document Requests Checklist UI & Internal Review Queue.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES,
  type ProjectPortalDocRequestListResult,
  type ProjectPortalDocumentRequestItem,
  type ProjectPortalLinkListResult,
  type ProjectPortalPublicDocumentRequest,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const rpcControls = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  listResult: null as ProjectPortalDocRequestListResult | null,
  createCalls: [] as Array<Record<string, unknown>>,
  reviewCalls: [] as Array<Record<string, unknown>>,
  deleteCalls: [] as Array<Record<string, unknown>>,
  createQueue: [] as Array<(input: Record<string, unknown>) => Promise<{ request: ProjectPortalDocumentRequestItem }>>,
  reviewQueue: [] as Array<(input: Record<string, unknown>) => Promise<{ request: ProjectPortalDocumentRequestItem }>>,
  deleteQueue: [] as Array<(input: Record<string, unknown>) => Promise<{ id: string; deleted: true }>>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects', 'notes'] }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.test',
  apiUrl: (path: string) => `https://api.ludy.test${path}`,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['projects', 'notes'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: unknown, kind?: string) => {
    rpcControls.toastCalls.push({ message, kind });
  },
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => rpcControls.currentOrg,
  setCurrentOrg: (slug: string | null) => {
    rpcControls.currentOrg = slug;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcControls.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'queryOptions') {
          return ({ input }: { input?: unknown } = {}) => ({
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => {
              if (path.join('.') === 'projects.portal.docRequests.list' && rpcControls.listResult) {
                return rpcControls.listResult;
              }
              return { canManage: true, requests: [] };
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const fullPath = path.join('.');
            if (fullPath === 'projects.portal.docRequests.create') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.createCalls.push(input);
                  const next = rpcControls.createQueue.shift();
                  if (next) return next(input);
                  return { request: makeAdminDocRequest({ title: String(input.title ?? 'Doc') }) };
                },
              };
            }
            if (fullPath === 'projects.portal.docRequests.review') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.reviewCalls.push(input);
                  const next = rpcControls.reviewQueue.shift();
                  if (next) return next(input);
                  return {
                    request: makeAdminDocRequest({
                      id: String(input.requestId ?? REQ_1),
                      status: input.action === 'accept' ? 'accepted' : 'reupload_requested',
                      reuploadNote:
                        input.action === 'request_reupload' ? String(input.reuploadNote ?? '') : null,
                    }),
                  };
                },
              };
            }
            if (fullPath === 'projects.portal.docRequests.delete') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.deleteCalls.push(input);
                  const next = rpcControls.deleteQueue.shift();
                  if (next) return next(input);
                  return { id: String(input.requestId ?? REQ_1), deleted: true as const };
                },
              };
            }
            return {
              ...opts,
              mutationFn: async () => undefined,
            };
          };
        }
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        return makeProxy([...path, prop]);
      },
      apply() {
        return Promise.resolve(undefined);
      },
    });

  return {
    client: makeProxy([]),
    orpc: makeProxy([]),
    queryClient: rpcControls.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org', id: PROJECT_1 }),
    useNavigate: () => () => Promise.resolve(),
    Link: ({ children, to, params: _p, search: _s, ...props }: Record<string, unknown>) =>
      createElement('a', { href: String(to ?? '#'), ...props }, children as never),
  };
});

vi.mock('@ludy/ui/components/dialog', () => {
  const wrap =
    (tag: 'div' | 'h2' | 'p') =>
    ({ children, closeLabel: _c, variant: _v, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      createElement(tag, rest, children);
  return {
    Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      open === false ? null : createElement('div', { 'data-mock-dialog': 'true' }, children),
    DialogClose: ({
      children,
      onClick,
      render: _r,
      ...rest
    }: { children?: ReactNode; onClick?: () => void; render?: unknown } & Record<string, unknown>) =>
      createElement('button', { type: 'button', onClick, ...rest }, children),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
    DialogTrigger: wrap('div'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  PORTAL_DOC_REQUEST_ALLOWED_EXTENSIONS,
  PORTAL_DOC_REQUEST_BLOCKED_EXTENSIONS,
  summarizePortalDocRequests,
  uploadPortalDocumentRequest,
  validatePortalDocRequestFile,
} = await import('../src/lib/project-portal.ts');
const { downloadPortalDocumentRequest, portalDocumentRequestDownloadPath } = await import(
  '../src/lib/project-portal-admin.ts'
);
const { PortalDocumentRequestsChecklist } = await import(
  '../src/components/projects/portal-document-requests-checklist.tsx'
);
const { ProjectPortalDocumentRequestsPanel } = await import(
  '../src/components/projects/project-portal-document-requests-panel.tsx'
);
const { ProjectPortalPanelView } = await import('../src/components/project-portal-panel.tsx');
const { PublicPortalView } = await import('../src/routes/portal.$token.tsx');

const VALID_TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';
const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const LINK_1 = '00000000-0000-4000-8000-000000000101';
const PORTAL_TASK_1 = '00000000-0000-4000-8000-000000000201';
const REQ_1 = '00000000-0000-4000-8000-000000000701';
const REQ_2 = '00000000-0000-4000-8000-000000000702';
const REQ_3 = '00000000-0000-4000-8000-000000000703';
const REQ_4 = '00000000-0000-4000-8000-000000000704';

const domHarness = createScopedDomHarness(() => {
  rpcControls.currentOrg = 'demo-org';
  rpcControls.toastCalls.length = 0;
  rpcControls.listResult = null;
  rpcControls.createCalls.length = 0;
  rpcControls.reviewCalls.length = 0;
  rpcControls.deleteCalls.length = 0;
  rpcControls.createQueue.length = 0;
  rpcControls.reviewQueue.length = 0;
  rpcControls.deleteQueue.length = 0;
});

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function setInputValue(input: FakeDomNode, nextValue: string): void {
  if (input.tagName === 'INPUT' && input.type === '') input.type = 'text';
  fakeValueSetter?.call(input, nextValue);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  input.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  return (
    <QueryClientProvider client={rpcControls.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function makePublicDocRequest(
  overrides: Partial<ProjectPortalPublicDocumentRequest> = {},
): ProjectPortalPublicDocumentRequest {
  return {
    id: REQ_1,
    portalTaskId: null,
    title: 'Giấy phép kinh doanh',
    description: 'Bản scan PDF rõ nét có dấu mộc.',
    dueOn: '2026-12-25',
    status: 'requested',
    reuploadNote: null,
    filename: null,
    contentType: null,
    sizeBytes: null,
    uploadedAt: null,
    uploaderName: null,
    tainted: true,
    createdAt: '2026-12-17T08:00:00.000Z',
    ...overrides,
  };
}

function makeAdminDocRequest(
  overrides: Partial<ProjectPortalDocumentRequestItem> = {},
): ProjectPortalDocumentRequestItem {
  return {
    id: REQ_1,
    projectId: PROJECT_1,
    portalLinkId: LINK_1,
    portalTaskId: PORTAL_TASK_1,
    title: 'Giấy phép kinh doanh',
    description: 'Bản scan PDF rõ nét.',
    dueOn: '2026-12-25',
    status: 'uploaded',
    hasFile: true,
    filename: 'giay-phep-kd.pdf',
    contentType: 'application/pdf',
    sizeBytes: 245_760,
    tainted: true,
    uploaderName: 'Nguyễn Minh',
    uploadedAt: '2026-12-18T08:00:00.000Z',
    reuploadNote: null,
    reviewedBy: null,
    reviewedByName: null,
    reviewedAt: null,
    createdBy: '00000000-0000-4000-8000-000000000099',
    createdByName: 'Trần An',
    createdAt: '2026-12-17T08:00:00.000Z',
    updatedAt: '2026-12-18T08:00:00.000Z',
    ...overrides,
  };
}

function makePublicPortalView(
  documentRequests: ProjectPortalPublicDocumentRequest[],
): ProjectPortalPublicView {
  return {
    requiresEmailOtp: false,
    org: 'Ludy Studio',
    brand: null,
    portalLabel: 'Cổng khách hàng Website 2026',
    expiresAt: '2027-01-30T00:00:00.000Z',
    showDueDate: true,
    allowClientFeedback: true,
    milestones: [],
    tasks: [
      {
        id: PORTAL_TASK_1,
        title: 'Thiết kế trang chủ',
        summary: null,
        status: 'in_progress',
        due: '2026-12-28',
        milestoneId: null,
        latestVerdict: null,
      },
    ],
    deliverables: [],
    updates: [],
    feedback: [],
    documentRequests,
  };
}

function makePortalLinkListResult(): ProjectPortalLinkListResult {
  return {
    projectId: PROJECT_1,
    canWrite: true,
    canManage: true,
    clientTitleRequiredTaskIds: [],
    links: [
      {
        id: LINK_1,
        projectId: PROJECT_1,
        label: 'Cổng khách hàng ACME',
        state: 'live',
        showDueDate: true,
        allowClientFeedback: true,
        allowedEmails: null,
        brand: null,
        wikiNotebookId: null,
        showPaymentStrip: false,
        paymentBankAccountId: null,
        showRetainerStatement: false,
        allowHandoverCsat: false,
        expiresAt: '2027-01-30T00:00:00.000Z',
        createdBy: '00000000-0000-4000-8000-000000000099',
        createdByName: 'Trần An',
        createdAt: '2026-12-10T00:00:00.000Z',
        updatedAt: '2026-12-10T00:00:00.000Z',
        revokedAt: null,
        canManage: true,
        approvalSummary: { total: 1, approved: 0, changesRequested: 0, pending: 1 },
        tasks: [
          {
            id: PORTAL_TASK_1,
            portalLinkId: LINK_1,
            projectId: PROJECT_1,
            taskId: '00000000-0000-4000-8000-000000000301',
            clientTitle: 'Thiết kế trang chủ',
            clientSummary: null,
            taskTitle: 'Home page design',
            taskStatus: 'in_progress',
            taskDue: '2026-12-28',
            approvalRequired: true,
            sortOrder: 0,
            addedBy: '00000000-0000-4000-8000-000000000099',
            hiddenByLegalEntity: false,
            createdAt: '2026-12-10T00:00:00.000Z',
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
        ],
        updates: [],
        feedback: [],
      },
    ],
  };
}

afterEach(async () => {
  await domHarness.teardownScopedDom();
  rpcControls.queryClient.clear();
});

describe('Wave 32B S2 client-side file pre-validation & summary helpers', () => {
  it('accepts all allowed extensions within 10 MiB and rejects blocked/oversized/empty files', () => {
    for (const ext of PORTAL_DOC_REQUEST_ALLOWED_EXTENSIONS) {
      expect(
        validatePortalDocRequestFile({ name: `sample${ext}`, type: '', size: 1024 }),
      ).toEqual({ ok: true });
    }
    expect(
      validatePortalDocRequestFile({
        name: 'bundle.zip',
        type: 'application/x-zip-compressed',
        size: 2048,
      }),
    ).toEqual({ ok: true });
    expect(
      validatePortalDocRequestFile({
        name: 'table.csv',
        type: 'application/vnd.ms-excel',
        size: 512,
      }),
    ).toEqual({ ok: true });

    for (const ext of PORTAL_DOC_REQUEST_BLOCKED_EXTENSIONS) {
      expect(
        validatePortalDocRequestFile({ name: `payload${ext}`, type: 'application/pdf', size: 512 }),
      ).toEqual({ ok: false, reason: 'blockedExtension' });
    }
    expect(
      validatePortalDocRequestFile({ name: 'photo.png', type: 'image/svg+xml', size: 512 }),
    ).toEqual({ ok: false, reason: 'blockedExtension' });
    expect(
      validatePortalDocRequestFile({ name: 'report.txt', type: 'text/html; charset=utf-8', size: 512 }),
    ).toEqual({ ok: false, reason: 'blockedExtension' });

    expect(
      validatePortalDocRequestFile({
        name: 'huge.pdf',
        type: 'application/pdf',
        size: PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES + 1,
      }),
    ).toEqual({ ok: false, reason: 'tooLarge' });
    expect(
      validatePortalDocRequestFile({ name: 'empty.pdf', type: 'application/pdf', size: 0 }),
    ).toEqual({ ok: false, reason: 'empty' });
    expect(
      validatePortalDocRequestFile({ name: 'installer.exe', type: 'application/octet-stream', size: 1024 }),
    ).toEqual({ ok: false, reason: 'unsupportedType' });
  });

  it('summarizes document request statuses accurately', () => {
    const summary = summarizePortalDocRequests([
      makePublicDocRequest({ id: REQ_1, status: 'requested' }),
      makePublicDocRequest({ id: REQ_2, status: 'uploaded' }),
      makePublicDocRequest({ id: REQ_3, status: 'reupload_requested' }),
      makePublicDocRequest({ id: REQ_4, status: 'accepted' }),
    ]);
    expect(summary).toEqual({
      total: 4,
      requested: 1,
      uploaded: 1,
      accepted: 1,
      reuploadRequested: 1,
      pendingClient: 2,
    });
  });
});

describe('Wave 32B S2 public upload transport (uploadPortalDocumentRequest)', () => {
  it('sends x-portal-token header ONLY (never URL query), optional OTP session header, FormData, and no-referrer', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const uploadedDoc = makePublicDocRequest({
      id: REQ_1,
      status: 'uploaded',
      filename: 'gpkd.pdf',
      sizeBytes: 12,
      uploadedAt: '2026-12-19T10:00:00.000Z',
    });
    const fakeFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ documentRequest: uploadedDoc }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    };

    const file = new File(['%PDF-1.7-ok!'], 'gpkd.pdf', { type: 'application/pdf' });
    const res = await uploadPortalDocumentRequest(
      {
        token: VALID_TOKEN,
        sessionToken: 'otp-session-token-123',
        requestId: REQ_1,
        file,
        uploaderName: 'Nguyễn Văn A',
      },
      fakeFetch,
    );

    expect(res).toEqual({ kind: 'ok', documentRequest: uploadedDoc });
    expect(calls).toHaveLength(1);
    const first = calls[0]!;
    expect(first.url).toBe('https://api.ludy.test/api/projects/portal/document-request/upload');
    expect(first.url).not.toContain(VALID_TOKEN);
    expect(first.url).not.toContain('?');
    expect(first.init?.method).toBe('POST');
    expect(first.init?.referrerPolicy).toBe('no-referrer');

    const headers = first.init?.headers as Record<string, string>;
    expect(headers[PORTAL_TOKEN_HEADER]).toBe(VALID_TOKEN);
    expect(headers[PORTAL_SESSION_HEADER]).toBe('otp-session-token-123');
    expect(headers['content-type']).toBeUndefined();
    expect(headers['Content-Type']).toBeUndefined();

    expect(first.init?.body).toBeInstanceOf(FormData);
    const form = first.init?.body as FormData;
    expect(form.get('requestId')).toBe(REQ_1);
    expect(form.get('uploaderName')).toBe('Nguyễn Văn A');
    expect(form.get('token')).toBeNull();
    expect(form.get('file')).toBeInstanceOf(File);
  });

  it('maps 401, 404, 409, 413, 415, and 429 responses cleanly without leaking token', async () => {
    const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });

    const runWithStatus = (status: number, body?: Record<string, unknown>) =>
      uploadPortalDocumentRequest(
        { token: VALID_TOKEN, requestId: REQ_1, file },
        async () =>
          new Response(body ? JSON.stringify(body) : null, {
            status,
            headers: { 'content-type': 'application/json' },
          }),
      );

    expect((await runWithStatus(401, { code: 'PORTAL_OTP_REQUIRED' })).kind).toBe('otpRequired');
    expect((await runWithStatus(404)).kind).toBe('invalidLink');
    expect(
      await runWithStatus(409, {
        code: 'DOC_REQUEST_ALREADY_ACCEPTED',
        message: 'Already accepted',
      }),
    ).toEqual({
      kind: 'conflict',
      code: 'DOC_REQUEST_ALREADY_ACCEPTED',
      message: 'Already accepted',
    });
    expect((await runWithStatus(413)).kind).toBe('tooLarge');
    expect((await runWithStatus(415)).kind).toBe('unsupportedType');
    expect((await runWithStatus(429)).kind).toBe('rateLimited');
  });
});

describe('Wave 32B S2 Public Portal checklist UI (SSR + mounted DOM)', () => {
  it('renders VI and EN checklists with status badges, dueOn, reuploadNote callout, and ZERO inline file rendering', () => {
    const requests: ProjectPortalPublicDocumentRequest[] = [
      makePublicDocRequest({
        id: REQ_1,
        portalTaskId: PORTAL_TASK_1,
        status: 'requested',
        dueOn: '2026-12-25',
      }),
      makePublicDocRequest({
        id: REQ_2,
        title: 'Ảnh chụp bảng hiệu',
        status: 'uploaded',
        filename: 'bang-hieu.png',
        sizeBytes: 512_000,
        uploadedAt: '2026-12-18T10:00:00.000Z',
      }),
      makePublicDocRequest({
        id: REQ_3,
        title: 'Hợp đồng ký đóng dấu',
        status: 'reupload_requested',
        filename: 'hop-dong-mo.pdf',
        sizeBytes: 120_000,
        uploadedAt: '2026-12-17T10:00:00.000Z',
        reuploadNote: 'Trang 2 bị mờ, vui lòng scan lại rõ nét.',
      }),
      makePublicDocRequest({
        id: REQ_4,
        title: 'Logo bản gốc',
        status: 'accepted',
        filename: 'logo.webp',
        contentType: 'image/webp',
        sizeBytes: 34_000,
        uploadedAt: '2026-12-16T10:00:00.000Z',
      }),
    ];

    const viHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicPortalView
          state={{ kind: 'ok', view: makePublicPortalView(requests) }}
          token={VALID_TOKEN}
        />,
      ),
    );
    expect(viHtml).toContain('data-testid="portal-doc-requests-section"');
    expect(viHtml).toContain('Tài liệu cần cung cấp');
    expect(viHtml).toContain('Chưa nộp');
    expect(viHtml).toContain('Đã nộp, chờ duyệt');
    expect(viHtml).toContain('Cần nộp lại');
    expect(viHtml).toContain('Đã duyệt');
    expect(viHtml).toContain('Trang 2 bị mờ, vui lòng scan lại rõ nét.');
    expect(viHtml).toContain('bang-hieu.png');
    expect(viHtml).toContain('min-h-11');
    // Strict security check: uploaded client files must NEVER be rendered inline.
    expect(viHtml).not.toContain('<img');
    expect(viHtml).not.toContain('<iframe');
    expect(viHtml).not.toContain('<object');
    expect(viHtml).not.toContain('<embed');

    const enHtml = renderToStaticMarkup(
      wrap(
        'en',
        <PublicPortalView
          state={{ kind: 'ok', view: makePublicPortalView(requests) }}
          token={VALID_TOKEN}
        />,
      ),
    );
    expect(enHtml).toContain('Requested documents');
    expect(enHtml).toContain('Re-upload needed');
    expect(enHtml).toContain('Stored as attachment');
  });

  it('blocks SVG/HTML drop client-side without calling fetch and uploads valid PDF via dropzone', async () => {
    const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const uploadedResults: ProjectPortalPublicDocumentRequest[] = [];
    const updatedDoc = makePublicDocRequest({
      id: REQ_1,
      status: 'uploaded',
      filename: 'hop-dong.pdf',
      sizeBytes: 10,
      uploadedAt: '2026-12-19T10:00:00.000Z',
    });

    const fakeFetch: typeof fetch = async (input, init) => {
      fetchCalls.push({ url: String(input), init });
      return new Response(JSON.stringify({ documentRequest: updatedDoc }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    };

    const container = domHarness.installScopedDom();
    const mountEl = globalThis.document.createElement('div');
    container.appendChild(mountEl as unknown as FakeDomNode);
    const root = createRoot(mountEl);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <PortalDocumentRequestsChecklist
            requests={[makePublicDocRequest({ id: REQ_1, status: 'requested' })]}
            token={VALID_TOKEN}
            onUploaded={(doc) => uploadedResults.push(doc)}
            doFetch={fakeFetch}
          />,
        ),
      );
    });
    await flushAsync();

    const dropzone = container.querySelector(
      `[data-testid="portal-doc-request-dropzone-${REQ_1}"]`,
    ) as FakeDomNode | null;
    expect(dropzone).not.toBeNull();

    // 1. Blocked .svg file must be rejected client-side with zero network calls.
    const svgFile = new File(['<svg><script>alert(1)</script></svg>'], 'evil.svg', {
      type: 'image/svg+xml',
    });
    await act(async () => {
      dropzone!.dispatchEvent({
        type: 'drop',
        bubbles: true,
        cancelable: true,
        dataTransfer: { files: [svgFile] },
      });
      await flushAsync();
    });
    expect(fetchCalls).toHaveLength(0);
    const svgError = container.querySelector(
      `[data-testid="portal-doc-request-error-${REQ_1}"]`,
    ) as FakeDomNode | null;
    expect(svgError?.textContent).toContain('SVG');

    // 2. Valid PDF drop uploads using x-portal-token header only and blocks duplicate drops while in-flight.
    const pdfFile = new File(['%PDF-1.7-ok'], 'hop-dong.pdf', { type: 'application/pdf' });
    await act(async () => {
      dropzone!.dispatchEvent({
        type: 'drop',
        bubbles: true,
        cancelable: true,
        dataTransfer: { files: [pdfFile] },
      });
      // Immediate second drop while first upload is in-flight is ignored.
      dropzone!.dispatchEvent({
        type: 'drop',
        bubbles: true,
        cancelable: true,
        dataTransfer: { files: [pdfFile] },
      });
      await flushAsync();
    });

    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]!.url).not.toContain(VALID_TOKEN);
    const dropHeaders = fetchCalls[0]!.init?.headers as Record<string, string> | undefined;
    expect(dropHeaders?.[PORTAL_TOKEN_HEADER]).toBe(VALID_TOKEN);
    expect(uploadedResults).toHaveLength(1);
    expect(uploadedResults[0]!.filename).toBe('hop-dong.pdf');
    const successEl = container.querySelector(
      `[data-testid="portal-doc-request-success-${REQ_1}"]`,
    ) as FakeDomNode | null;
    expect(successEl?.textContent).toContain('hop-dong.pdf');
  });
});

describe('Wave 32B S2 internal download helper & review queue UI', () => {
  it('downloads via GET /api/projects/portal/document-requests/:id/download with orgSlug and honors stale guard', async () => {
    expect(portalDocumentRequestDownloadPath(REQ_1)).toBe(
      `/api/projects/portal/document-requests/${REQ_1}/download`,
    );

    const calls: Array<{ path: string; init: (RequestInit & { orgSlug?: string }) | undefined }> = [];
    const saved: Array<{ filename: string; size: number }> = [];

    const okResult = await downloadPortalDocumentRequest({
      requestId: REQ_1,
      filename: 'giay-phep.pdf',
      orgSlug: 'demo-org',
      doApiFetch: async (path, init) => {
        calls.push({ path, init });
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      },
      onDownloadBlob: (blob, filename) => {
        saved.push({ filename, size: blob.size });
      },
      shouldSave: () => true,
    });

    expect(okResult).toEqual({ kind: 'ok', filename: 'giay-phep.pdf' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe(`/api/projects/portal/document-requests/${REQ_1}/download`);
    expect(calls[0]!.path).not.toContain('/api/o/');
    expect(calls[0]!.init?.orgSlug).toBe('demo-org');
    expect(saved).toEqual([{ filename: 'giay-phep.pdf', size: 4 }]);

    const staleSaved: string[] = [];
    const staleResult = await downloadPortalDocumentRequest({
      requestId: REQ_1,
      filename: 'giay-phep.pdf',
      orgSlug: 'demo-org',
      doApiFetch: async () => new Response(new Uint8Array([1, 2]), { status: 200 }),
      onDownloadBlob: (_blob, filename) => staleSaved.push(filename),
      shouldSave: () => false,
    });
    expect(staleResult).toEqual({ kind: 'stale' });
    expect(staleSaved).toHaveLength(0);
  });

  it('renders read-only mode cleanly when !canManage and integrates inside ProjectPortalPanelView', () => {
    const readOnlyData: ProjectPortalDocRequestListResult = {
      canManage: false,
      requests: [makeAdminDocRequest({ id: REQ_1, status: 'uploaded' })],
    };
    const roHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectPortalDocumentRequestsPanel
          projectId={PROJECT_1}
          portalLinkId={LINK_1}
          linkState="live"
          portalTasks={[]}
          slug="demo-org"
          canManageLink={false}
          initialData={readOnlyData}
        />,
      ),
    );
    expect(roHtml).toContain('data-testid="portal-doc-requests-card"');
    expect(roHtml).toContain('data-testid="portal-doc-requests-readonly-hint"');
    expect(roHtml).toContain(`data-testid="portal-doc-request-tainted-${REQ_1}"`);
    expect(roHtml).toContain(`data-testid="portal-doc-request-download-${REQ_1}"`);
    expect(roHtml).not.toContain('data-testid="portal-doc-request-create-form"');
    expect(roHtml).not.toContain(`data-testid="portal-doc-request-accept-${REQ_1}"`);
    expect(roHtml).not.toContain(`data-testid="portal-doc-request-delete-${REQ_1}"`);
    expect(roHtml).not.toContain('<img');
    expect(roHtml).not.toContain('<iframe');

    const panelHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectPortalPanelView
          projectId={PROJECT_1}
          projectStatus="active"
          slug="demo-org"
          data={makePortalLinkListResult()}
          isPending={false}
          error={null}
          tasks={[]}
        />,
      ),
    );
    expect(panelHtml).toContain('data-testid="portal-doc-requests-card"');
    expect(panelHtml).toContain('Client document requests');
  });

  it('supports create, download, accept, mandatory-note request_reupload, delete, and stale org guard', async () => {
    const initialList: ProjectPortalDocRequestListResult = {
      canManage: true,
      requests: [
        makeAdminDocRequest({
          id: REQ_1,
          status: 'uploaded',
          filename: 'giay-phep.pdf',
          title: 'Giấy phép kinh doanh',
        }),
        makeAdminDocRequest({
          id: REQ_2,
          status: 'uploaded',
          filename: 'logo.png',
          contentType: 'image/png',
          title: 'Logo bản gốc',
        }),
      ],
    };

    const downloadCalls: Array<{ path: string; orgSlug?: string | undefined }> = [];
    const savedFiles: string[] = [];

    const container = domHarness.installScopedDom();
    const mountEl = globalThis.document.createElement('div');
    container.appendChild(mountEl as unknown as FakeDomNode);
    const root = createRoot(mountEl);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectPortalDocumentRequestsPanel
            projectId={PROJECT_1}
            portalLinkId={LINK_1}
            linkState="live"
            portalTasks={makePortalLinkListResult().links[0]!.tasks}
            slug="demo-org"
            canManageLink={true}
            initialData={initialList}
            doApiFetch={async (path, init) => {
              downloadCalls.push({ path, orgSlug: init?.orgSlug });
              return new Response(new Uint8Array([9, 8, 7]), { status: 200 });
            }}
            onDownloadBlob={(_blob, filename) => {
              savedFiles.push(filename);
            }}
          />,
        ),
      );
    });
    await flushAsync();

    // 1. Zero-setup create form calls orpc.projects.portal.docRequests.create (no `required` field).
    const titleInput = container.querySelector('[data-testid="portal-doc-request-title-input"]') as FakeDomNode;
    const createForm = container.querySelector('[data-testid="portal-doc-request-create-form"]') as FakeDomNode;
    await act(async () => {
      setInputValue(titleInput, 'Bảng báo giá đã ký');
    });
    await act(async () => {
      submitForm(createForm);
      await flushAsync();
    });
    expect(rpcControls.createCalls).toHaveLength(1);
    expect(rpcControls.createCalls[0]!.projectId).toBe(PROJECT_1);
    expect(rpcControls.createCalls[0]!.portalLinkId).toBe(LINK_1);
    expect(rpcControls.createCalls[0]!.title).toBe('Bảng báo giá đã ký');
    expect('required' in rpcControls.createCalls[0]!).toBe(false);

    // 2. Download triggers safe attachment endpoint with orgSlug.
    const downloadBtn = container.querySelector(
      `[data-testid="portal-doc-request-download-${REQ_1}"]`,
    ) as FakeDomNode;
    await act(async () => {
      clickNode(downloadBtn);
      await flushAsync();
    });
    expect(downloadCalls).toEqual([
      { path: `/api/projects/portal/document-requests/${REQ_1}/download`, orgSlug: 'demo-org' },
    ]);
    expect(savedFiles).toEqual(['giay-phep.pdf']);

    // 3. Request re-upload rejects empty note client-side before sending RPC, then submits with note.
    const reuploadToggle = container.querySelector(
      `[data-testid="portal-doc-request-reupload-toggle-${REQ_1}"]`,
    ) as FakeDomNode;
    await act(async () => {
      clickNode(reuploadToggle);
    });
    const reuploadForm = container.querySelector(
      `[data-testid="portal-doc-request-reupload-form-${REQ_1}"]`,
    ) as FakeDomNode;
    await act(async () => {
      submitForm(reuploadForm);
      await flushAsync();
    });
    expect(rpcControls.reviewCalls).toHaveLength(0);
    const reuploadErr = container.querySelector(
      `[data-testid="portal-doc-request-reupload-error-${REQ_1}"]`,
    ) as FakeDomNode | null;
    expect(reuploadErr).not.toBeNull();

    const reuploadInput = container.querySelector(
      `[data-testid="portal-doc-request-reupload-input-${REQ_1}"]`,
    ) as FakeDomNode;
    await act(async () => {
      setInputValue(reuploadInput, 'Thiếu trang cuối có con dấu');
    });
    await act(async () => {
      submitForm(reuploadForm);
      await flushAsync();
    });
    expect(rpcControls.reviewCalls).toHaveLength(1);
    expect(rpcControls.reviewCalls[0]).toMatchObject({
      projectId: PROJECT_1,
      requestId: REQ_1,
      action: 'request_reupload',
      reuploadNote: 'Thiếu trang cuối có con dấu',
    });

    // 4. Accept calls review with action: 'accept'.
    const acceptBtn = container.querySelector(
      `[data-testid="portal-doc-request-accept-${REQ_2}"]`,
    ) as FakeDomNode;
    await act(async () => {
      clickNode(acceptBtn);
      await flushAsync();
    });
    expect(rpcControls.reviewCalls).toHaveLength(2);
    expect(rpcControls.reviewCalls[1]).toMatchObject({
      projectId: PROJECT_1,
      requestId: REQ_2,
      action: 'accept',
    });

    // 5. Delete opens confirmation dialog and calls docRequests.delete on confirm.
    const deleteBtn = container.querySelector(
      `[data-testid="portal-doc-request-delete-${REQ_2}"]`,
    ) as FakeDomNode;
    await act(async () => {
      clickNode(deleteBtn);
    });
    const dialog = container.querySelector('[data-mock-dialog="true"]') as FakeDomNode | null;
    expect(dialog).not.toBeNull();
    const dialogButtons = dialog!.querySelectorAll('button');
    const confirmBtn = dialogButtons[dialogButtons.length - 1]!;
    await act(async () => {
      clickNode(confirmBtn);
      await flushAsync();
    });
    expect(rpcControls.deleteCalls).toHaveLength(1);
    expect(rpcControls.deleteCalls[0]).toMatchObject({
      projectId: PROJECT_1,
      requestId: REQ_2,
    });

    // 6. Stale org/epoch guard suppresses toast when org or cache epoch changes mid-mutation.
    const pendingCreate = createDeferred<{ request: ProjectPortalDocumentRequestItem }>();
    rpcControls.createQueue.push(() => pendingCreate.promise);
    const toastCountBefore = rpcControls.toastCalls.length;
    await act(async () => {
      setInputValue(titleInput, 'Tài liệu khác');
    });
    await act(async () => {
      submitForm(createForm);
    });
    rpcControls.currentOrg = 'other-org';
    bumpCacheEpoch(rpcControls.queryClient);
    await act(async () => {
      pendingCreate.resolve({ request: makeAdminDocRequest({ id: REQ_3, title: 'Tài liệu khác' }) });
      await flushAsync();
    });
    expect(rpcControls.toastCalls.length).toBe(toastCountBefore);
  });
});
