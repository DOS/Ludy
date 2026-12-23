// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37C Slice 2 (#11968): Unit, SSR, and mounted DOM tests for:
//   - submitPortalDefect & uploadPortalDefectPhoto (x-portal-token header only, optional OTP session header,
//     no-referrer, status mapping, client-side photo validation <= 10 MiB PNG/JPEG/WebP/PDF)
//   - PortalWarrantyCard (client-safe warranty certificates with zero internal retention/notes, defect tickets,
//     allowDefectIntake form + photo upload, inline ticket photo attach, OTP/error handling)
//   - PublicPortalView mounting PortalWarrantyCard whenever view.warrantyCard is non-null
//   - ProjectPortalPanelView manager-gated showWarrantyCard & allowDefectIntake toggles (+ private project guard).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  type ProjectPortalLinkItem,
  type ProjectPortalLinkListResult,
  type ProjectPortalPublicDefectTicket,
  type ProjectPortalPublicView,
  type ProjectPortalPublicWarrantyCard,
} from '@ludy/kernel-contract';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcControls = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  linkUpdateCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects', 'notes', 'finance'] }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.test',
  apiUrl: (path: string) => `https://api.ludy.test${path}`,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['projects', 'notes', 'finance'],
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

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: 'demo-org', id: PROJECT_1 }),
  useNavigate: () => () => Promise.resolve(),
  Link: ({ children, to, params: _p, search: _s, ...props }: Record<string, unknown>) =>
    createElement('a', { href: String(to ?? '#'), ...props }, children as never),
}));

vi.mock('@ludy/ui/components/dialog', () => {
  const wrapTag =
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
    DialogContent: wrapTag('div'),
    DialogDescription: wrapTag('p'),
    DialogFooter: wrapTag('div'),
    DialogHeader: wrapTag('div'),
    DialogTitle: wrapTag('h2'),
    DialogTrigger: wrapTag('div'),
  };
});

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    [key: string]: unknown;
  }) => (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      disabled={Boolean(disabled)}
      onChange={(e) => onCheckedChange?.(e.currentTarget.checked)}
      {...rest}
    />
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcControls.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'queryOptions') {
          return ({ input }: { input?: unknown } = {}) => ({
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => ({ canManage: true, requests: [], ratings: [] }),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const fullPath = path.join('.');
            if (fullPath === 'projects.portal.linkUpdate') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.linkUpdateCalls.push(input);
                  return { link: makeAdminLink() };
                },
              };
            }
            return {
              ...opts,
              mutationFn: async () => undefined,
            };
          };
        }
        if (prop === 'key') return () => ['orpc', ...path];
        return makeProxy([...path, prop]);
      },
    });

  return {
    client: makeProxy([]),
    orpc: makeProxy([]),
    queryClient: rpcControls.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  if (node.tagName === 'SELECT') {
    node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    return;
  }
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  submitPortalDefect,
  uploadPortalDefectPhoto,
  validatePortalDefectPhotoFile,
} = await import('../src/lib/project-portal.ts');
const { PortalWarrantyCard } = await import('../src/components/projects/portal-warranty-card.tsx');
const { ProjectPortalPanelView } = await import('../src/components/project-portal-panel.tsx');
const { PublicPortalView } = await import('../src/routes/portal.$token.tsx');

const VALID_TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde';
const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const LINK_1 = '00000000-0000-4000-8000-000000000101';
const WAR_1 = '00000000-0000-4000-8000-000000000601';
const TICKET_1 = '00000000-0000-4000-8000-000000000701';
const TICKET_2 = '00000000-0000-4000-8000-000000000702';

function makeWarrantyCard(
  overrides: Partial<ProjectPortalPublicWarrantyCard> = {},
): ProjectPortalPublicWarrantyCard {
  return {
    projectId: PROJECT_1,
    allowDefectIntake: true,
    warranties: [
      {
        id: WAR_1,
        code: 'WAR-001',
        title: 'Bảo hành hệ thống điện nhẹ 12 tháng',
        scopeMd: 'Bảo hành toàn bộ thiết bị và đường dây theo biên bản nghiệm thu.',
        warrantyStartOn: '2026-01-01',
        warrantyEndOn: '2027-01-10',
        status: 'active',
        slaResponseHours: 24,
        slaResolutionHours: 72,
        maintenanceCadence: 'quarterly',
        maintenanceNextDueOn: '2027-01-01',
      },
    ],
    ...overrides,
  };
}

function makeTicket(
  overrides: Partial<ProjectPortalPublicDefectTicket> = {},
): ProjectPortalPublicDefectTicket {
  return {
    id: TICKET_1,
    code: 'SNAG-001',
    warrantyId: WAR_1,
    title: 'Đèn hành lang nhấp nháy',
    description: 'Xuất hiện từ tối qua tại khu vực sảnh B',
    location: 'Sảnh B tầng 2',
    severity: 'major',
    status: 'in_progress',
    coverageVerdict: 'covered',
    reporterName: 'Nguyễn Minh Anh',
    slaDueAt: '2026-12-22T08:00:00Z',
    hasPhoto: false,
    photoFilename: null,
    photoContentType: null,
    photoSizeBytes: null,
    resolutionNote: 'Kỹ thuật viên đã hẹn kiểm tra chiều nay.',
    fixedAt: null,
    verifiedAt: null,
    tainted: true,
    createdAt: '2026-12-21T08:00:00Z',
    ...overrides,
  };
}

function makeAdminLink(overrides: Partial<ProjectPortalLinkItem> = {}): ProjectPortalLinkItem {
  return {
    id: LINK_1,
    projectId: PROJECT_1,
    label: 'Cổng khách hàng chính',
    brand: null,
    allowedEmails: null,
    allowClientFeedback: true,
    showDueDate: true,
    wikiNotebookId: null,
    showPaymentStrip: false,
    paymentBankAccountId: null,
    showRetainerStatement: false,
    allowHandoverCsat: false,
    showWarrantyCard: false,
    allowDefectIntake: false,
    state: 'live',
    expiresAt: '2027-12-31T00:00:00Z',
    revokedAt: null,
    createdBy: '00000000-0000-4000-8000-000000000099',
    createdByName: 'Quản lý',
    canManage: true,
    approvalSummary: {
      totalCount: 0,
      approvedCount: 0,
      changesRequestedCount: 0,
      awaitingCount: 0,
    },
    tasks: [],
    feedback: [],
    updates: [],
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeOpenPortalView(
  overrides: Partial<Extract<ProjectPortalPublicView, { requiresEmailOtp: false }>> = {},
): Extract<ProjectPortalPublicView, { requiresEmailOtp: false }> {
  return {
    requiresEmailOtp: false,
    org: 'Công ty Ludy',
    portalLabel: 'Dự án Văn phòng Q1',
    expiresAt: '2027-12-31T00:00:00Z',
    showDueDate: true,
    allowClientFeedback: true,
    brand: null,
    milestones: [],
    tasks: [],
    updates: [],
    feedback: [],
    deliverables: [],
    documentRequests: [],
    changeOrders: [],
    paymentStrip: null,
    retainerStatement: null,
    csat: null,
    wikiGuide: null,
    intakeForm: null,
    esignAcceptance: null,
    warrantyCard: makeWarrantyCard(),
    defectTickets: [makeTicket()],
    ...overrides,
  };
}

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={rpcControls.queryClient}>
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

async function flushAsync(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('Wave 37C Slice 2: Portal defect API helpers', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('validates defect photo files strictly (rejects SVG, HTML, empty, >10 MiB; allows PNG/JPEG/WebP/PDF)', () => {
    expect(validatePortalDefectPhotoFile({ name: 'photo.jpg', type: 'image/jpeg', size: 1024 })).toEqual({ ok: true });
    expect(validatePortalDefectPhotoFile({ name: 'doc.pdf', type: 'application/pdf', size: 2048 })).toEqual({ ok: true });
    expect(validatePortalDefectPhotoFile({ name: 'bad.svg', type: 'image/svg+xml', size: 500 })).toEqual({
      ok: false,
      reason: 'blockedExtension',
    });
    expect(validatePortalDefectPhotoFile({ name: 'xss.html', type: 'text/html', size: 500 })).toEqual({
      ok: false,
      reason: 'blockedExtension',
    });
    expect(validatePortalDefectPhotoFile({ name: 'empty.png', type: 'image/png', size: 0 })).toEqual({
      ok: false,
      reason: 'empty',
    });
    expect(
      validatePortalDefectPhotoFile({ name: 'huge.png', type: 'image/png', size: 11 * 1024 * 1024 }),
    ).toEqual({
      ok: false,
      reason: 'tooLarge',
    });
  });

  it('sends submitPortalDefect with x-portal-token header only (never in query/body), no-referrer, and maps error statuses', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ defectTicket: makeTicket({ id: TICKET_2, code: 'SNAG-002' }) }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const ok = await submitPortalDefect({
      token: VALID_TOKEN,
      warrantyId: WAR_1,
      title: 'Hỏng khóa cửa',
      severity: 'major',
      reporterName: 'Khách hàng A',
    });
    expect(ok.kind).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.ludy.test/api/projects/portal/defect');
    expect(calls[0]!.url).not.toContain(VALID_TOKEN);
    expect(calls[0]!.init.referrerPolicy).toBe('no-referrer');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers[PORTAL_TOKEN_HEADER]).toBe(VALID_TOKEN);
    expect(String(calls[0]!.init.body ?? '')).not.toContain(VALID_TOKEN);

    // Map 401 -> otpRequired, 403 -> disabled, 404 warranty -> warrantyNotFound, 422 limit -> limitReached
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 'PORTAL_OTP_REQUIRED' }), { status: 401 })) as typeof fetch;
    expect(
      (await submitPortalDefect({ token: VALID_TOKEN, title: 'Test', severity: 'major', reporterName: 'Client' })).kind,
    ).toBe('otpRequired');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 'PORTAL_DEFECT_DISABLED' }), { status: 403 })) as typeof fetch;
    expect(
      (await submitPortalDefect({ token: VALID_TOKEN, title: 'Test', severity: 'major', reporterName: 'Client' })).kind,
    ).toBe('disabled');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 'PROJECT_WARRANTY_NOT_FOUND' }), { status: 404 })) as typeof fetch;
    expect(
      (await submitPortalDefect({ token: VALID_TOKEN, title: 'Test', severity: 'major', reporterName: 'Client' })).kind,
    ).toBe('warrantyNotFound');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 'PORTAL_DEFECT_LIMIT_REACHED' }), { status: 422 })) as typeof fetch;
    expect(
      (await submitPortalDefect({ token: VALID_TOKEN, title: 'Test', severity: 'major', reporterName: 'Client' })).kind,
    ).toBe('limitReached');
  });

  it('sends uploadPortalDefectPhoto via FormData with header-only token and handles 409/413', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(
        JSON.stringify({
          defectTicket: makeTicket({
            hasPhoto: true,
            photoFilename: 'evidence.png',
            photoContentType: 'image/png',
            photoSizeBytes: 4,
          }),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const file = new File([new Uint8Array([1, 2, 3, 4])], 'evidence.png', { type: 'image/png' });
    const res = await uploadPortalDefectPhoto({
      token: VALID_TOKEN,
      snagId: TICKET_1,
      file,
      sessionToken: 'otp-session-123',
    });
    expect(res.kind).toBe('ok');
    expect(calls[0]!.url).toBe('https://api.ludy.test/api/projects/portal/defect/photo');
    expect(calls[0]!.url).not.toContain(VALID_TOKEN);
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers[PORTAL_TOKEN_HEADER]).toBe(VALID_TOKEN);
    expect(headers[PORTAL_SESSION_HEADER]).toBe('otp-session-123');
    expect(calls[0]!.init.body).toBeInstanceOf(FormData);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 'PORTAL_DEFECT_PHOTO_ALREADY_UPLOADED' }), { status: 409 })) as typeof fetch;
    expect((await uploadPortalDefectPhoto({ token: VALID_TOKEN, snagId: TICKET_1, file })).kind).toBe('alreadyUploaded');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 'PORTAL_DEFECT_PHOTO_TOO_LARGE' }), { status: 413 })) as typeof fetch;
    expect((await uploadPortalDefectPhoto({ token: VALID_TOKEN, snagId: TICKET_1, file })).kind).toBe('tooLarge');
  });
});

describe('Wave 37C Slice 2: PortalWarrantyCard, PublicPortalView, and Portal Admin Settings', () => {
  let domHarness = createScopedDomHarness();
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    domHarness = createScopedDomHarness();
    rpcControls.queryClient.clear();
    rpcControls.toastCalls = [];
    rpcControls.linkUpdateCalls = [];
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await domHarness.teardownScopedDom();
  });

  it('mounts PortalWarrantyCard inside PublicPortalView when warrantyCard is present and hides form when allowDefectIntake=false', () => {
    const withWarrantyHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicPortalView
          state={{ kind: 'ok', view: makeOpenPortalView() }}
          token={VALID_TOKEN}
        />,
      ),
    );
    expect(withWarrantyHtml).toContain('data-testid="client-portal-warranty-section"');
    expect(withWarrantyHtml).toContain('WAR-001');
    expect(withWarrantyHtml).toContain('SNAG-001');
    expect(withWarrantyHtml).toContain('data-testid="portal-defect-form"');
    expect(withWarrantyHtml).toContain('min-h-11');

    const intakeDisabledHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <PortalWarrantyCard
          warrantyCard={makeWarrantyCard({ allowDefectIntake: false })}
          defectTickets={[makeTicket()]}
          token={VALID_TOKEN}
        />,
      ),
    );
    expect(intakeDisabledHtml).toContain('data-testid="client-portal-warranty-section"');
    expect(intakeDisabledHtml).not.toContain('data-testid="portal-defect-form"');

    const withoutWarrantyHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicPortalView
          state={{
            kind: 'ok',
            view: makeOpenPortalView({
              warrantyCard: null,
              allowDefectIntake: false,
              defectTickets: [],
            }),
          }}
          token={VALID_TOKEN}
        />,
      ),
    );
    expect(withoutWarrantyHtml).not.toContain('data-testid="client-portal-warranty-section"');

    // Intake-only link (showWarrantyCard=false -> warrantyCard=null, allowDefectIntake=true) still renders form & tickets
    const intakeOnlyHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicPortalView
          state={{
            kind: 'ok',
            view: makeOpenPortalView({
              warrantyCard: null,
              allowDefectIntake: true,
              defectTickets: [makeTicket()],
            }),
          }}
          token={VALID_TOKEN}
        />,
      ),
    );
    expect(intakeOnlyHtml).toContain('data-testid="client-portal-warranty-section"');
    expect(intakeOnlyHtml).toContain('data-testid="portal-defect-form"');
    expect(intakeOnlyHtml).toContain('SNAG-001');
    expect(intakeOnlyHtml).not.toContain('data-testid="portal-warranty-certificates-list"');
  });

  it('submits a defect ticket through PortalWarrantyCard and updates the rendered ticket list', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const submittedTickets: ProjectPortalPublicDefectTicket[] = [];
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          defectTicket: makeTicket({
            id: TICKET_2,
            code: 'SNAG-002',
            title: 'Cửa kính bị xệ bản lề',
            status: 'open',
          }),
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <PortalWarrantyCard
            warrantyCard={makeWarrantyCard({ allowDefectIntake: true })}
            defectTickets={[makeTicket()]}
            token={VALID_TOKEN}
            onDefectSubmitted={(t) => submittedTickets.push(t)}
          />,
        ),
      );
      await flushAsync();
    });

    const titleInput = container.querySelector('[data-testid="portal-defect-title-input"]');
    const reporterInput = container.querySelector('[data-testid="portal-defect-reporter-name-input"]');
    expect(titleInput).not.toBeNull();
    expect(reporterInput).not.toBeNull();

    await act(async () => {
      setFakeInputValue(titleInput!, 'Cửa kính bị xệ bản lề');
      setFakeInputValue(reporterInput!, 'Trần Bảo An');
      await flushAsync();
    });
    await act(async () => {
      titleInput!.closest('form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });

    expect(submittedTickets).toHaveLength(1);
    expect(submittedTickets[0]?.code).toBe('SNAG-002');
    expect(container.querySelector('[data-testid="portal-defect-success"]')).not.toBeNull();
    expect(container.querySelector(`[data-testid="portal-defect-ticket-${TICKET_2}"]`)).not.toBeNull();
  });

  it('clears form and preserves ticket notice without submitFailed when photo upload throws after 201 submit', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    let fetchCount = 0;
    const customFetch = (async (input: RequestInfo | URL) => {
      fetchCount += 1;
      const url = String(input);
      if (url.endsWith('/defect')) {
        return new Response(
          JSON.stringify({
            defectTicket: makeTicket({
              id: TICKET_2,
              code: 'SNAG-002',
              title: 'Rò nước trần nhà',
              hasPhoto: false,
            }),
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new TypeError('Network dropped during photo upload');
    }) as typeof fetch;

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <PortalWarrantyCard
            warrantyCard={makeWarrantyCard({ allowDefectIntake: true })}
            defectTickets={[]}
            token={VALID_TOKEN}
            doFetch={customFetch}
          />,
        ),
      );
      await flushAsync();
    });

    const titleInput = container.querySelector('[data-testid="portal-defect-title-input"]');
    const reporterInput = container.querySelector('[data-testid="portal-defect-reporter-name-input"]');
    const photoInput = container.querySelector('[data-testid="portal-defect-photo-input"]');
    expect(titleInput).not.toBeNull();
    expect(reporterInput).not.toBeNull();
    expect(photoInput).not.toBeNull();

    const file = new File([new Uint8Array([1, 2, 3, 4])], 'leak.png', { type: 'image/png' });
    await act(async () => {
      setFakeInputValue(titleInput!, 'Rò nước trần nhà');
      setFakeInputValue(reporterInput!, 'Nguyễn Văn B');
      (photoInput as unknown as { files: File[] }).files = [file];
      photoInput!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await flushAsync();
    });

    await act(async () => {
      titleInput!.closest('form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync(8);
    });

    expect(fetchCount).toBe(2);
    expect((titleInput as unknown as { value?: string }).value).toBe('');
    const successEl = container.querySelector('[data-testid="portal-defect-success"]');
    expect(successEl).not.toBeNull();
    expect(successEl!.textContent).toContain('SNAG-002');
    expect(container.querySelector('[data-testid="portal-defect-photo-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="portal-defect-form-error"]')).toBeNull();
  });

  it('wires manager-gated showWarrantyCard and allowDefectIntake toggles with private-project guard in ProjectPortalPanelView', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const data: ProjectPortalLinkListResult = {
      projectId: PROJECT_1,
      canWrite: true,
      canManage: true,
      links: [makeAdminLink()],
    };

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectPortalPanelView
            projectId={PROJECT_1}
            projectName="Dự án Q1"
            projectStatus="active"
            projectVisibility="org"
            slug="demo-org"
            data={data}
            isPending={false}
            error={null}
            tasks={[]}
          />,
        ),
      );
      await flushAsync();
    });

    const warrantyToggle = container.querySelector('[data-testid="portal-show-warranty-card-toggle"]');
    const defectToggle = container.querySelector('[data-testid="portal-allow-defect-intake-toggle"]');
    expect(warrantyToggle).not.toBeNull();
    expect(defectToggle).not.toBeNull();
    expect(container.querySelector('[data-testid="portal-defect-intake-private-hint"]')).toBeNull();

    // Private project disables unchecked defect intake toggle and displays hint,
    // while allowing a previously-enabled intake toggle to be turned off
    const privateUncheckedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectPortalPanelView
          projectId={PROJECT_1}
          projectName="Dự án riêng tư"
          projectStatus="active"
          projectVisibility="private"
          slug="demo-org"
          data={{
            ...data,
            links: [makeAdminLink({ allowDefectIntake: false })],
          }}
          isPending={false}
          error={null}
          tasks={[]}
        />,
      ),
    );
    expect(privateUncheckedHtml).toContain('data-testid="portal-defect-intake-private-hint"');
    const uncheckedTag = privateUncheckedHtml.match(
      /<input[^>]*data-testid="portal-allow-defect-intake-toggle"[^>]*>/,
    );
    expect(uncheckedTag?.[0]).toContain('disabled');

    const privateCheckedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectPortalPanelView
          projectId={PROJECT_1}
          projectName="Dự án riêng tư"
          projectStatus="active"
          projectVisibility="private"
          slug="demo-org"
          data={{
            ...data,
            links: [makeAdminLink({ allowDefectIntake: true })],
          }}
          isPending={false}
          error={null}
          tasks={[]}
        />,
      ),
    );
    expect(privateCheckedHtml).toContain('data-testid="portal-defect-intake-private-hint"');
    const checkedTag = privateCheckedHtml.match(
      /<input[^>]*data-testid="portal-allow-defect-intake-toggle"[^>]*>/,
    );
    expect(checkedTag?.[0]).toBeTruthy();
    expect(checkedTag?.[0]).not.toContain('disabled');
  });
});
