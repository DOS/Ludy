// SPDX-License-Identifier: AGPL-3.0-only
// Wave 38A Slice 2 (#12187): Unit, SSR, and mounted DOM tests for:
//   - project-proofs.ts (4-decimal coordinate normalization, 25 MiB 4-MIME file pre-validation,
//     authenticated oRPC & multipart upload/blob helpers, public portal POST-only helpers with
//     zero tokens in URLs and strict OTP/status error mapping)
//   - ProjectProofCanvas & ProjectProofsPanel (KPI strip, filters, manage-permission gates,
//     create dialog, revision switcher, object URL revocation, click/keyboard pin composer,
//     resolve/reopen, 1-click convert pin to task, tainted client pin badge, internal decision,
//     advisorSlot hook for Wave 38A Slice 3)
//   - PortalProofingSection & PublicPortalView integration (POST-only blob load, zero token in URL,
//     401 OTP expiry handling, client pin & 1-click sign-off, strict hiding of internal decisionNote)
//   - VI/EN i18n parity, zero em dashes, zero coworker-chat copy, min-h-11 touch targets, error codes.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  PORTAL_SESSION_HEADER,
  PORTAL_TOKEN_HEADER,
  PROJECT_PROOF_REVISION_MAX_BYTES,
  type ProjectPortalPublicProof,
  type ProjectPortalPublicViewOpen,
  type ProjectProofDetail,
  type ProjectProofItem,
  type ProjectProofListResult,
  type ProjectProofPinItem,
  type ProjectProofRevisionItem,
  type ProjectProofSummary,
} from '@ludy/kernel-contract';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';
import {
  archiveProjectProof,
  clampPercentToDecimalString,
  createProjectProof,
  createProjectProofPin,
  decideProjectProof,
  fetchProjectProofRevisionBlob,
  getProjectProof,
  linkProjectProofPinTask,
  listProjectProofs,
  pointerToProofPercentCoords,
  portalProofDecide,
  portalProofFile,
  portalProofPinCreate,
  resolveProjectProofPin,
  updateProjectProof,
  uploadProjectProofRevision,
  validateProjectProofRevisionFile,
  type ProjectProofsRpcClient,
} from '../src/lib/project-proofs.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  createCalls: [] as Array<Record<string, unknown>>,
  updateCalls: [] as Array<Record<string, unknown>>,
  archiveCalls: [] as Array<Record<string, unknown>>,
  pinCreateCalls: [] as Array<Record<string, unknown>>,
  pinResolveCalls: [] as Array<Record<string, unknown>>,
  pinLinkTaskCalls: [] as Array<Record<string, unknown>>,
  decideCalls: [] as Array<Record<string, unknown>>,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  pdfRenderPages: [] as number[],
  pdfFailPages: new Set<number>(),
  pdfPageCount: 2,
  queryHandler: null as ((path: string, input: unknown) => Promise<unknown>) | null,
}));

vi.mock('../src/lib/sign-pdf.ts', () => ({
  loadPdfDocument: async () => ({
    pageCount: rpcState.pdfPageCount,
    getPageSize: async () => ({ width: 595, height: 842 }),
    renderPage: async (pageNumber: number, canvas: HTMLCanvasElement) => {
      rpcState.pdfRenderPages.push(pageNumber);
      if (rpcState.pdfFailPages.has(pageNumber)) {
        throw new Error('PDF_PAGE_DECODE_ERROR');
      }
      canvas.style.width = '744px';
      canvas.style.height = '1052px';
      return { width: 744, height: 1052 };
    },
    destroy: async () => undefined,
  }),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...rest
  }: {
    to: string;
    children?: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org' }),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects', 'notes', 'finance'] }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.test',
  apiUrl: (path: string) => `https://api.ludy.test${path}`,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: unknown, kind?: string) => {
    rpcState.toastCalls.push({ message, kind });
  },
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => 'demo-org',
  setCurrentOrg: () => undefined,
  apiFetch: async () => new Response(new Blob(['img'], { type: 'image/png' }), { status: 200 }),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({
    children,
    closeLabel: _closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [key: string]: unknown;
  }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
}));

vi.mock('@ludy/ui/components/switch', () => ({
  Switch: ({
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
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(checked)}
      disabled={Boolean(disabled)}
      onClick={() => onCheckedChange?.(!checked)}
      {...rest}
    />
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const fullPath = path.join('.');
            return {
              queryKey: ['orpc', ...path, args?.input ?? {}],
              queryFn: async () =>
                rpcState.queryHandler ? rpcState.queryHandler(fullPath, args?.input) : {},
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const fullPath = path.join('.');
            return {
              ...opts,
              mutationFn: async (input: Record<string, unknown>) => {
                if (fullPath === 'projects.proofs.create') {
                  rpcState.createCalls.push(input);
                  const created = sampleProofItem({
                    id: PROOF_2_ID,
                    seqNo: 2,
                    code: 'PRF-002',
                    title: String(input.title ?? 'New proof'),
                  });
                  return { proof: created, summary: sampleSummary([created]) };
                }
                if (fullPath === 'projects.proofs.update') {
                  rpcState.updateCalls.push(input);
                  const updated = sampleProofItem({
                    portalVisible: Boolean(input.portalVisible),
                  });
                  return { proof: updated, summary: sampleSummary([updated]) };
                }
                if (fullPath === 'projects.proofs.archive') {
                  rpcState.archiveCalls.push(input);
                  const archived = sampleProofItem({
                    id: String(input.proofId ?? PROOF_1_ID),
                    status: 'archived',
                    archivedAt: '2026-12-23T01:00:00Z',
                  });
                  return { archived: true as const, proof: archived, summary: sampleSummary([archived]) };
                }
                if (fullPath === 'projects.proofs.pinCreate') {
                  rpcState.pinCreateCalls.push(input);
                  return {
                    pin: samplePinItem({
                      id: PIN_3_ID,
                      pinNo: 3,
                      body: String(input.body ?? ''),
                      xPct: String(input.xPct ?? '50.0000'),
                      yPct: String(input.yPct ?? '50.0000'),
                    }),
                  };
                }
                if (fullPath === 'projects.proofs.pinResolve') {
                  rpcState.pinResolveCalls.push(input);
                  return {
                    pin: samplePinItem({
                      id: String(input.pinId ?? PIN_1_ID),
                      status: (input.status as 'open' | 'resolved') ?? 'resolved',
                    }),
                  };
                }
                if (fullPath === 'projects.proofs.pinLinkTask') {
                  rpcState.pinLinkTaskCalls.push(input);
                  return {
                    pin: samplePinItem({
                      id: String(input.pinId ?? PIN_1_ID),
                      linkedTaskId: TASK_1_ID,
                    }),
                    taskId: TASK_1_ID,
                    createdTask: true,
                  };
                }
                if (fullPath === 'projects.proofs.decide') {
                  rpcState.decideCalls.push(input);
                  const decided = sampleProofItem({
                    status:
                      input.decision === 'approved' ? 'approved' : 'changes_requested',
                    decision:
                      input.decision === 'approved' ? 'approved' : 'changes_requested',
                    decidedVia: 'internal',
                    decidedByName: 'Minh PM',
                  });
                  return { proof: decided, summary: sampleSummary([decided]) };
                }
                return {};
              },
            };
          };
        }
        return makeProxy([...path, prop]);
      },
    });

  return {
    orpc: makeProxy([]),
    client: makeProxy([]),
    queryClient: rpcState.queryClient,
    errorMessage: (err: unknown) =>
      err instanceof Error ? err.message : 'Unexpected proofing error',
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

const { ProjectProofCanvas } = await import(
  '../src/components/projects/project-proof-canvas.tsx'
);
const { ProjectProofsPanel } = await import(
  '../src/components/projects/project-proofs-panel.tsx'
);
const { PortalProofingSection } = await import(
  '../src/components/projects/portal-proofing-section.tsx'
);
const { PublicPortalView } = await import('../src/routes/portal.$token.tsx');

const PROJECT_ID = '01900000-0000-7000-8000-000000038a01';
const PROOF_1_ID = '01900000-0000-7000-8000-000000038a11';
const PROOF_2_ID = '01900000-0000-7000-8000-000000038a12';
const REV_1_ID = '01900000-0000-7000-8000-000000038a21';
const REV_2_ID = '01900000-0000-7000-8000-000000038a22';
const PIN_1_ID = '01900000-0000-7000-8000-000000038a31';
const PIN_2_ID = '01900000-0000-7000-8000-000000038a32';
const PIN_3_ID = '01900000-0000-7000-8000-000000038a33';
const TASK_1_ID = '01900000-0000-7000-8000-000000038a41';
const USER_1_ID = '01900000-0000-7000-8000-000000038a51';
const PORTAL_TOKEN = 'A'.repeat(43);

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={rpcState.queryClient}>
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const asFetch = (
  fn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch => fn as unknown as typeof fetch;

async function flushAsync(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 0));
    await Promise.resolve();
  }
}

async function waitForAct(check: () => boolean, maxTicks = 25): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 0));
      await Promise.resolve();
    });
  }
}

function sampleSummary(items: ProjectProofItem[] = [sampleProofItem()]): ProjectProofSummary {
  return {
    total: items.length,
    draft: items.filter((p) => p.status === 'draft').length,
    inReview: items.filter((p) => p.status === 'in_review').length,
    changesRequested: items.filter((p) => p.status === 'changes_requested').length,
    approved: items.filter((p) => p.status === 'approved').length,
    archived: items.filter((p) => p.status === 'archived').length,
    portalVisibleCount: items.filter((p) => p.portalVisible).length,
    openPinCount: items.reduce((sum, p) => sum + p.openPinCount, 0),
  };
}

function sampleProofItem(overrides: Partial<ProjectProofItem> = {}): ProjectProofItem {
  return {
    id: PROOF_1_ID,
    projectId: PROJECT_ID,
    seqNo: 1,
    code: 'PRF-001',
    title: 'Phối cảnh 3D mặt tiền tầng 1',
    description: 'Bản phối cảnh gửi khách hàng kiểm tra vật liệu ốp tường.',
    deliverableKind: 'design',
    status: 'in_review',
    portalVisible: true,
    currentRevisionNo: 2,
    revisionCount: 2,
    openPinCount: 1,
    totalPinCount: 2,
    latestRevisionId: REV_2_ID,
    latestFilename: 'facade-v2.png',
    latestContentType: 'image/png',
    decision: null,
    decisionRevisionId: null,
    decisionNote: null,
    decidedVia: null,
    decidedByUserId: null,
    decidedByName: null,
    decidedAt: null,
    tainted: false,
    archivedAt: null,
    createdBy: USER_1_ID,
    createdByName: 'Minh PM',
    createdAt: '2026-12-20T08:00:00Z',
    updatedAt: '2026-12-22T09:30:00Z',
    ...overrides,
  };
}

function sampleRevisionItem(
  overrides: Partial<ProjectProofRevisionItem> = {},
): ProjectProofRevisionItem {
  return {
    id: REV_2_ID,
    projectId: PROJECT_ID,
    proofId: PROOF_1_ID,
    revisionNo: 2,
    filename: 'facade-v2.png',
    contentType: 'image/png',
    sizeBytes: 1_240_000,
    sha256: 'a'.repeat(64),
    pageCount: 1,
    notes: 'Chỉnh màu đèn hắt mặt tiền',
    uploadedBy: USER_1_ID,
    uploadedByName: 'Minh PM',
    createdAt: '2026-12-22T09:00:00Z',
    ...overrides,
  };
}

function samplePinItem(overrides: Partial<ProjectProofPinItem> = {}): ProjectProofPinItem {
  return {
    id: PIN_1_ID,
    projectId: PROJECT_ID,
    proofId: PROOF_1_ID,
    revisionId: REV_2_ID,
    pinNo: 1,
    pageNo: 1,
    xPct: '34.2500',
    yPct: '61.5000',
    body: 'Giảm độ sáng biển hiệu góc phải 20%.',
    authorKind: 'client',
    authorName: 'Chị Lan (Khách hàng)',
    status: 'open',
    resolvedBy: null,
    resolvedByName: null,
    resolvedAt: null,
    linkedTaskId: null,
    tainted: true,
    createdBy: null,
    createdAt: '2026-12-22T10:00:00Z',
    updatedAt: '2026-12-22T10:00:00Z',
    ...overrides,
  };
}

function sampleListResult(
  items: ProjectProofItem[] = [sampleProofItem()],
  canManage = true,
): ProjectProofListResult {
  return {
    projectId: PROJECT_ID,
    items,
    total: items.length,
    summary: sampleSummary(items),
    canManage,
  };
}

function sampleDetailResult(overrides: Partial<ProjectProofDetail> = {}): ProjectProofDetail {
  return {
    proof: sampleProofItem(),
    revisions: [
      sampleRevisionItem({ id: REV_2_ID, revisionNo: 2, filename: 'facade-v2.png' }),
      sampleRevisionItem({ id: REV_1_ID, revisionNo: 1, filename: 'facade-v1.png' }),
    ],
    pins: [
      samplePinItem({ id: PIN_1_ID, pinNo: 1, authorKind: 'client', tainted: true }),
      samplePinItem({
        id: PIN_2_ID,
        pinNo: 2,
        authorKind: 'member',
        authorName: 'Minh PM',
        tainted: false,
        status: 'resolved',
        resolvedBy: USER_1_ID,
        resolvedByName: 'Minh PM',
        resolvedAt: '2026-12-22T11:00:00Z',
        createdBy: USER_1_ID,
        body: 'Đã cập nhật kích thước cửa chính.',
      }),
    ],
    canManage: true,
    ...overrides,
  };
}

function samplePortalProof(
  overrides: Partial<ProjectPortalPublicProof> = {},
): ProjectPortalPublicProof {
  return {
    id: PROOF_1_ID,
    code: 'PRF-001',
    seqNo: 1,
    title: 'Phối cảnh 3D mặt tiền tầng 1',
    description: 'Bản phối cảnh gửi khách hàng nghiệm thu.',
    deliverableKind: 'design',
    status: 'in_review',
    currentRevisionNo: 2,
    decision: null,
    decisionRevisionId: null,
    decisionNote: null,
    decidedVia: null,
    decidedByName: null,
    decidedAt: null,
    tainted: false,
    createdAt: '2026-12-20T08:00:00Z',
    updatedAt: '2026-12-22T09:30:00Z',
    revisions: [
      {
        id: REV_2_ID,
        revisionNo: 2,
        filename: 'facade-v2.png',
        contentType: 'image/png',
        sizeBytes: 1_240_000,
        pageCount: 1,
        notes: 'Phiên bản cập nhật đèn hắt',
        createdAt: '2026-12-22T09:00:00Z',
        pins: [
          {
            id: PIN_1_ID,
            revisionId: REV_2_ID,
            pinNo: 1,
            pageNo: 1,
            xPct: '34.2500',
            yPct: '61.5000',
            body: 'Giảm độ sáng biển hiệu góc phải.',
            authorKind: 'client',
            authorName: 'Chị Lan',
            status: 'open',
            tainted: true,
            resolvedAt: null,
            createdAt: '2026-12-22T10:00:00Z',
          },
        ],
      },
      {
        id: REV_1_ID,
        revisionNo: 1,
        filename: 'facade-v1.png',
        contentType: 'image/png',
        sizeBytes: 1_100_000,
        pageCount: 1,
        notes: null,
        createdAt: '2026-12-20T09:00:00Z',
        pins: [],
      },
    ],
    ...overrides,
  };
}

function samplePortalView(
  proofs: ProjectPortalPublicProof[] = [samplePortalProof()],
): ProjectPortalPublicViewOpen {
  return {
    requiresEmailOtp: false,
    org: 'Studio Kiến Trúc ABC',
    brand: null,
    portalLabel: 'Khách hàng Showroom Q1',
    expiresAt: '2027-01-31T00:00:00Z',
    showDueDate: true,
    allowClientFeedback: true,
    allowDefectIntake: false,
    tasks: [],
    milestones: [],
    updates: [],
    feedback: [],
    deliverables: [],
    proofs,
  };
}

describe('Wave 38A Slice 2: coordinate normalization & file validation helpers', () => {
  it('normalizes percent coordinates to exact 4-decimal strings bounded within 0.0000..100.0000', () => {
    expect(clampPercentToDecimalString(0)).toBe('0.0000');
    expect(clampPercentToDecimalString(-12.4)).toBe('0.0000');
    expect(clampPercentToDecimalString(100.9999)).toBe('100.0000');
    expect(clampPercentToDecimalString(33.333333)).toBe('33.3333');
    expect(clampPercentToDecimalString('45.6')).toBe('45.6000');
    expect(clampPercentToDecimalString('not-a-number')).toBe('0.0000');

    expect(
      pointerToProofPercentCoords(
        { clientX: 250, clientY: 175 },
        { left: 100, top: 50, width: 300, height: 250 },
      ),
    ).toEqual({ xPct: '50.0000', yPct: '50.0000' });

    expect(
      pointerToProofPercentCoords(
        { clientX: 50, clientY: 500 },
        { left: 100, top: 50, width: 300, height: 250 },
      ),
    ).toEqual({ xPct: '0.0000', yPct: '100.0000' });

    expect(
      pointerToProofPercentCoords(
        { clientX: 10, clientY: 10 },
        { left: 0, top: 0, width: 0, height: 100 },
      ),
    ).toBeNull();
  });

  it('enforces 25 MiB cap and strict 4-MIME allowlist while rejecting SVG/HTML/XML/JS', () => {
    expect(
      validateProjectProofRevisionFile({ name: 'board.png', type: 'image/png', size: 1024 }),
    ).toEqual({ ok: true });
    expect(
      validateProjectProofRevisionFile({ name: 'photo.JPG', type: 'image/jpeg', size: 2048 }),
    ).toEqual({ ok: true });
    expect(
      validateProjectProofRevisionFile({ name: 'render.webp', type: 'image/webp', size: 4096 }),
    ).toEqual({ ok: true });
    expect(
      validateProjectProofRevisionFile({
        name: 'drawing.pdf',
        type: 'application/pdf',
        size: PROJECT_PROOF_REVISION_MAX_BYTES,
      }),
    ).toEqual({ ok: true });

    expect(
      validateProjectProofRevisionFile({ name: 'empty.png', type: 'image/png', size: 0 }),
    ).toEqual({ ok: false, reason: 'empty' });
    expect(
      validateProjectProofRevisionFile({
        name: 'huge.pdf',
        type: 'application/pdf',
        size: PROJECT_PROOF_REVISION_MAX_BYTES + 1,
      }),
    ).toEqual({ ok: false, reason: 'tooLarge' });
    expect(
      validateProjectProofRevisionFile({
        name: 'xss.svg',
        type: 'image/svg+xml',
        size: 512,
      }),
    ).toEqual({ ok: false, reason: 'blockedExtension' });
    expect(
      validateProjectProofRevisionFile({
        name: 'evil.html',
        type: 'text/html',
        size: 512,
      }),
    ).toEqual({ ok: false, reason: 'blockedExtension' });
    expect(
      validateProjectProofRevisionFile({
        name: 'script.js',
        type: 'application/javascript',
        size: 512,
      }),
    ).toEqual({ ok: false, reason: 'blockedExtension' });
    expect(
      validateProjectProofRevisionFile({
        name: 'archive.zip',
        type: 'application/zip',
        size: 512,
      }),
    ).toEqual({ ok: false, reason: 'unsupportedType' });
  });
});

describe('Wave 38A Slice 2: authenticated & public portal proofing API helpers', () => {
  it('routes all 9 authenticated RPC wrappers + multipart upload + blob fetch cleanly', async () => {
    const calls: string[] = [];
    const mockRpc: ProjectProofsRpcClient = {
      list: async () => {
        calls.push('list');
        return sampleListResult();
      },
      get: async () => {
        calls.push('get');
        return sampleDetailResult();
      },
      create: async (input) => {
        calls.push(`create:${Boolean(input.idempotencyKey)}`);
        return { proof: sampleProofItem(), summary: sampleSummary() };
      },
      update: async (input) => {
        calls.push(`update:${Boolean(input.idempotencyKey)}`);
        return { proof: sampleProofItem(), summary: sampleSummary() };
      },
      pinCreate: async (input) => {
        calls.push(`pinCreate:${Boolean(input.idempotencyKey)}`);
        return { pin: samplePinItem() };
      },
      pinResolve: async (input) => {
        calls.push(`pinResolve:${Boolean(input.idempotencyKey)}`);
        return { pin: samplePinItem({ status: 'resolved' }) };
      },
      pinLinkTask: async (input) => {
        calls.push(`pinLinkTask:${Boolean(input.idempotencyKey)}`);
        return { pin: samplePinItem({ linkedTaskId: TASK_1_ID }), taskId: TASK_1_ID, createdTask: true };
      },
      decide: async (input) => {
        calls.push(`decide:${Boolean(input.idempotencyKey)}`);
        return { proof: sampleProofItem({ status: 'approved', decision: 'approved' }), summary: sampleSummary() };
      },
      archive: async (input) => {
        calls.push(`archive:${Boolean(input.idempotencyKey)}`);
        return { archived: true as const, proof: sampleProofItem({ status: 'archived' }), summary: sampleSummary() };
      },
    };

    await listProjectProofs({ projectId: PROJECT_ID }, mockRpc);
    await getProjectProof({ projectId: PROJECT_ID, proofId: PROOF_1_ID }, mockRpc);
    await createProjectProof({ projectId: PROJECT_ID, title: 'A' }, mockRpc);
    await updateProjectProof({ projectId: PROJECT_ID, proofId: PROOF_1_ID, portalVisible: true }, mockRpc);
    await createProjectProofPin(
      {
        projectId: PROJECT_ID,
        proofId: PROOF_1_ID,
        revisionId: REV_2_ID,
        pageNo: 1,
        xPct: '10.0000',
        yPct: '20.0000',
        body: 'Fix margin',
      },
      mockRpc,
    );
    await resolveProjectProofPin(
      { projectId: PROJECT_ID, proofId: PROOF_1_ID, pinId: PIN_1_ID, status: 'resolved' },
      mockRpc,
    );
    await linkProjectProofPinTask(
      { projectId: PROJECT_ID, proofId: PROOF_1_ID, pinId: PIN_1_ID },
      mockRpc,
    );
    await decideProjectProof(
      {
        projectId: PROJECT_ID,
        proofId: PROOF_1_ID,
        revisionId: REV_2_ID,
        decision: 'approved',
      },
      mockRpc,
    );
    await archiveProjectProof({ projectId: PROJECT_ID, proofId: PROOF_1_ID }, mockRpc);

    expect(calls).toEqual([
      'list',
      'get',
      'create:true',
      'update:true',
      'pinCreate:true',
      'pinResolve:true',
      'pinLinkTask:true',
      'decide:true',
      'archive:true',
    ]);

    const uploadCalls: Array<{ path: string; method: string | undefined }> = [];
    const file = new File(['png-bytes'], 'render.png', { type: 'image/png' });
    const uploaded = await uploadProjectProofRevision({
      projectId: PROJECT_ID,
      proofId: PROOF_1_ID,
      file,
      notes: 'Round 2',
      orgSlug: 'demo-org',
      doApiFetch: async (path, init) => {
        uploadCalls.push({ path, method: init?.method });
        expect(init?.body).toBeInstanceOf(FormData);
        return new Response(
          JSON.stringify({ proof: sampleProofItem(), revision: sampleRevisionItem() }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    expect(uploadCalls[0]?.path).toBe(
      `/api/projects/${PROJECT_ID}/proofs/${PROOF_1_ID}/revisions`,
    );
    expect(uploadCalls[0]?.method).toBe('POST');
    expect(uploaded.revision.revisionNo).toBe(2);

    const blob = await fetchProjectProofRevisionBlob({
      revisionId: REV_2_ID,
      orgSlug: 'demo-org',
      doApiFetch: async (path, init) => {
        expect(path).toBe(`/api/projects/proofs/revisions/${REV_2_ID}`);
        expect(init?.method).toBe('GET');
        return new Response(new Blob(['png'], { type: 'image/png' }), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      },
    });
    expect(blob.size).toBeGreaterThan(0);
  });

  it('calls public portal endpoints strictly via POST without cross-origin credentials:include and ZERO token in URL', async () => {
    const requests: Array<{ url: string; init: RequestInit | undefined }> = [];

    const okFile = await portalProofFile(
      { token: PORTAL_TOKEN, revisionId: REV_2_ID, sessionToken: 'otp-sess-1' },
      asFetch(async (url, init) => {
        requests.push({ url: String(url), init });
        return new Response(new Blob(['png-data'], { type: 'image/png' }), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }),
    );
    expect(okFile.kind).toBe('ok');
    expect(requests[0]?.url).toBe('https://api.ludy.test/api/projects/portal/proof/file');
    expect(requests[0]?.url).not.toContain(PORTAL_TOKEN);
    expect(requests[0]?.init?.method).toBe('POST');
    expect(requests[0]?.init?.credentials).toBeUndefined();
    expect(requests[0]?.init?.referrerPolicy).toBe('no-referrer');
    const hdrs = requests[0]?.init?.headers as Record<string, string>;
    expect(hdrs[PORTAL_TOKEN_HEADER]).toBe(PORTAL_TOKEN);
    expect(hdrs[PORTAL_SESSION_HEADER]).toBe('otp-sess-1');

    // 401 OTP required
    const otpFile = await portalProofFile(
      { token: PORTAL_TOKEN, revisionId: REV_2_ID },
      asFetch(async () =>
        new Response(JSON.stringify({ code: 'PORTAL_OTP_REQUIRED', message: 'OTP required' }), {
          status: 401,
        }),
      ),
    );
    expect(otpFile).toEqual({ kind: 'otpRequired' });

    // 415 unsupported MIME
    const badMime = await portalProofFile(
      { token: PORTAL_TOKEN, revisionId: REV_2_ID },
      asFetch(async () =>
        new Response(new Blob(['<svg/>'], { type: 'image/svg+xml' }), {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        }),
      ),
    );
    expect(badMime).toEqual({ kind: 'unsupportedType' });

    // POST /api/projects/portal/proof/pin
    const pinRes = await portalProofPinCreate(
      {
        token: PORTAL_TOKEN,
        proofId: PROOF_1_ID,
        revisionId: REV_2_ID,
        pageNo: 1,
        xPct: '12.3456',
        yPct: '78.9012',
        body: 'Chỉnh màu logo đậm hơn',
        authorName: 'Chị Lan',
      },
      asFetch(async (url, init) => {
        expect(String(url)).toBe('https://api.ludy.test/api/projects/portal/proof/pin');
        expect(String(url)).not.toContain(PORTAL_TOKEN);
        expect(init?.method).toBe('POST');
        expect(init?.credentials).toBeUndefined();
        return new Response(
          JSON.stringify({
            pin: {
              id: PIN_3_ID,
              revisionId: REV_2_ID,
              pinNo: 3,
              pageNo: 1,
              xPct: '12.3456',
              yPct: '78.9012',
              body: 'Chỉnh màu logo đậm hơn',
              authorKind: 'client',
              authorName: 'Chị Lan',
              status: 'open',
              tainted: true,
              resolvedAt: null,
              createdAt: '2026-12-23T01:00:00Z',
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    expect(pinRes.kind).toBe('ok');

    // 422 PROJECT_PROOF_PINS_MAX
    const pinMax = await portalProofPinCreate(
      {
        token: PORTAL_TOKEN,
        proofId: PROOF_1_ID,
        revisionId: REV_2_ID,
        pageNo: 1,
        xPct: '12.0000',
        yPct: '20.0000',
        body: 'Overflow',
        authorName: 'Lan',
      },
      asFetch(async () =>
        new Response(JSON.stringify({ code: 'PROJECT_PROOF_PINS_MAX', message: 'Max pins' }), {
          status: 422,
        }),
      ),
    );
    expect(pinMax.kind).toBe('limitReached');

    // 409 PROJECT_PROOF_REVISION_STALE on decide
    const staleRes = await portalProofDecide(
      {
        token: PORTAL_TOKEN,
        proofId: PROOF_1_ID,
        revisionId: REV_1_ID,
        decision: 'approved',
        decidedByName: 'Chị Lan',
      },
      asFetch(async (url, init) => {
        expect(String(url)).toBe('https://api.ludy.test/api/projects/portal/proof/decide');
        expect(String(url)).not.toContain(PORTAL_TOKEN);
        expect(init?.method).toBe('POST');
        expect(init?.credentials).toBeUndefined();
        return new Response(
          JSON.stringify({ code: 'PROJECT_PROOF_REVISION_STALE', message: 'Stale' }),
          { status: 409 },
        );
      }),
    );
    expect(staleRes.kind).toBe('staleRevision');
  });
});

describe('Wave 38A Slice 2: ProjectProofsPanel SSR & mounted DOM flows', () => {
  let domHarness = createScopedDomHarness();
  let createdUrls: string[] = [];
  let revokedUrls: string[] = [];
  let origCreateObjectURL: typeof URL.createObjectURL | undefined;
  let origRevokeObjectURL: typeof URL.revokeObjectURL | undefined;

  beforeEach(() => {
    domHarness = createScopedDomHarness();
    rpcState.queryClient.clear();
    rpcState.createCalls = [];
    rpcState.updateCalls = [];
    rpcState.archiveCalls = [];
    rpcState.pinCreateCalls = [];
    rpcState.pinResolveCalls = [];
    rpcState.pinLinkTaskCalls = [];
    rpcState.decideCalls = [];
    rpcState.toastCalls = [];
    rpcState.queryHandler = null;
    createdUrls = [];
    revokedUrls = [];
    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    let urlSeq = 0;
    URL.createObjectURL = vi.fn(() => {
      urlSeq += 1;
      const next = `blob:ludy-proof-${urlSeq}`;
      createdUrls.push(next);
      return next;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (origCreateObjectURL) URL.createObjectURL = origCreateObjectURL;
    if (origRevokeObjectURL) URL.revokeObjectURL = origRevokeObjectURL;
  });

  it('renders KPI strip, tainted client pin badge, advisorSlot, and hides manage actions for non-managers', () => {
    let capturedCtx: { projectId: string; proofId: string | null } | null = null;
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectProofsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Showroom Quận 1"
          projectStatus="active"
          canWrite={true}
          canManage={false}
          initialListData={sampleListResult([sampleProofItem()], false)}
          initialDetailData={sampleDetailResult({ canManage: false })}
          advisorSlot={(ctx) => {
            capturedCtx = { projectId: ctx.projectId, proofId: ctx.proof?.proof.id ?? null };
            return <div data-testid="wave38a-s3-advisor">Vy Proofing Advisor Slot</div>;
          }}
        />,
      ),
    );

    expect(html).toContain('data-testid="project-proofs-panel"');
    expect(html).toContain('data-testid="proofs-summary-strip"');
    expect(html).toContain('data-testid="studio-pin-tainted-1"');
    expect(html).toContain('Từ khách hàng');
    expect(html).toContain('data-testid="wave38a-s3-advisor"');
    expect(capturedCtx).toEqual({ projectId: PROJECT_ID, proofId: PROOF_1_ID });

    // Manage-only actions must be hidden when canManage=false
    expect(html).not.toContain('data-testid="proofs-create-btn"');
    expect(html).not.toContain('data-testid="proof-edit-btn"');
    expect(html).not.toContain('data-testid="proof-archive-btn"');
    expect(html).not.toContain('data-testid="proof-upload-box"');
    expect(html).not.toContain('data-testid="proof-portal-visible-switch"');
    expect(html).not.toContain('data-testid="studio-decision-bar"');
    expect(html).toContain('min-h-11');
  });

  it('supports create proof, keyboard pin composer, resolve, 1-click convert to task, internal approve, portal toggle, and blob URL revocation', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const mockApiFetch = vi.fn(async () => {
      return new Response(new Blob(['png-bytes'], { type: 'image/png' }), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectProofsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Showroom Quận 1"
            projectStatus="active"
            canWrite={true}
            canManage={true}
            initialListData={sampleListResult([sampleProofItem()], true)}
            initialDetailData={sampleDetailResult({ canManage: true })}
            doApiFetch={mockApiFetch}
          />,
        ),
      );
    });
    await waitForAct(
      () =>
        createdUrls.length >= 1 &&
        container.querySelector('[data-testid="studio-proof-canvas-image"]') !== null,
    );

    expect(createdUrls).toHaveLength(1);
    expect(mockApiFetch).toHaveBeenCalledTimes(1);

    // 1. Switch revision v2 -> v1 and confirm previous blob URL is revoked
    await act(async () => {
      container.querySelector('[data-testid="proof-rev-btn-v1"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
    });
    await waitForAct(
      () => createdUrls.length >= 2 && revokedUrls.includes('blob:ludy-proof-1'),
    );
    expect(revokedUrls).toContain('blob:ludy-proof-1');
    expect(createdUrls).toHaveLength(2);

    // Switch back to v2 (latest revision) so internal decision bar is visible
    await act(async () => {
      container.querySelector('[data-testid="proof-rev-btn-v2"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
    });
    await waitForAct(
      () =>
        createdUrls.length >= 3 &&
        container.querySelector('[data-testid="studio-proof-canvas-image"]') !== null,
    );

    // 2. Open Create Proof dialog & submit
    await act(async () => {
      container.querySelector('[data-testid="proofs-create-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    const titleInput = container.querySelector('[data-testid="proof-form-title"]');
    expect(titleInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(titleInput!, 'Bản vẽ điện nước tầng 2');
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
    expect(rpcState.createCalls).toHaveLength(1);
    expect(rpcState.createCalls[0]?.title).toBe('Bản vẽ điện nước tầng 2');

    // Return to Proof 1 (which has initialDetailData revisions/pins) for markup, task conversion, and approval checks
    await act(async () => {
      container.querySelector(`[data-testid="proof-list-item-${PROOF_1_ID}"]`)!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
    });
    await waitForAct(
      () => container.querySelector('[data-testid="studio-proof-canvas-image"]') !== null,
    );

    // 3. Keyboard Add pin (enabled once image finishes loading) -> fill composer -> submit
    const studioImg = container.querySelector('[data-testid="studio-proof-canvas-image"]');
    expect(studioImg).not.toBeNull();
    expect(
      container.querySelector('[data-testid="studio-proof-canvas-keyboard-pin-btn"]')!.disabled,
    ).toBe(true);
    await act(async () => {
      studioImg!.dispatchEvent({ type: 'load', bubbles: false, cancelable: false });
      await flushAsync();
    });
    expect(
      container.querySelector('[data-testid="studio-proof-canvas-keyboard-pin-btn"]')!.disabled,
    ).toBe(false);
    await act(async () => {
      container.querySelector('[data-testid="studio-proof-canvas-keyboard-pin-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    const pinInput = container.querySelector('[data-testid="studio-pin-body-input"]');
    expect(pinInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(pinInput!, 'Đổi đèn tường sang ánh sáng trung tính');
      await flushAsync();
    });
    await act(async () => {
      pinInput!.closest('form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.pinCreateCalls).toHaveLength(1);
    expect(rpcState.pinCreateCalls[0]?.xPct).toBe('50.0000');
    expect(rpcState.pinCreateCalls[0]?.yPct).toBe('50.0000');

    // 4. Resolve pin #1 & convert pin #1 to task
    await act(async () => {
      container.querySelector('[data-testid="studio-pin-resolve-1"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.pinResolveCalls).toHaveLength(1);
    expect(rpcState.pinResolveCalls[0]?.status).toBe('resolved');

    await act(async () => {
      container.querySelector('[data-testid="studio-pin-convert-task-1"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.pinLinkTaskCalls).toHaveLength(1);
    expect(rpcState.pinLinkTaskCalls[0]?.pinId).toBe(PIN_1_ID);

    // 5. Toggle portalVisible switch
    await act(async () => {
      container.querySelector('[data-testid="proof-portal-visible-switch"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.updateCalls).toHaveLength(1);
    expect(rpcState.updateCalls[0]?.portalVisible).toBe(false);

    // 6. Internal Approve confirmation
    await act(async () => {
      container.querySelector('[data-testid="studio-decide-approve-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    await act(async () => {
      container.querySelector('[data-testid="studio-decision-confirm-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.decideCalls).toHaveLength(1);
    expect(rpcState.decideCalls[0]?.decision).toBe('approved');
  });

  it('clears armed decision, blocks pinning and deciding while new revision refetches, and resets cleanly when v3 arrives', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const REV_3_ID = '00000000-0000-4000-8000-000000000303';
    const rev3 = sampleRevisionItem({
      id: REV_3_ID,
      revisionNo: 3,
      filename: 'phoi-canh-v3.png',
      contentType: 'image/png',
    });
    const proofV2 = sampleProofItem();
    const proofV3 = sampleProofItem({
      currentRevisionNo: 3,
      revisionCount: 3,
      latestRevisionId: REV_3_ID,
      latestFilename: 'phoi-canh-v3.png',
    });
    const detailV2 = sampleDetailResult({ proof: proofV2, canManage: true });
    const detailV3 = sampleDetailResult({
      proof: proofV3,
      revisions: [rev3, ...detailV2.revisions],
      pins: detailV2.pins,
      canManage: true,
    });

    let uploaded = false;
    const releaseDetailRef: { fn: (() => void) | null } = { fn: null };
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.proofs.list') {
        return sampleListResult([uploaded ? proofV3 : proofV2], true);
      }
      if (path === 'projects.proofs.get') {
        if (uploaded) {
          await new Promise<void>((resolvePromise) => {
            releaseDetailRef.fn = resolvePromise;
          });
          return detailV3;
        }
        return detailV2;
      }
      return {};
    };

    const uploadedPaths: string[] = [];
    const mockApiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST' && path.endsWith('/revisions')) {
        uploadedPaths.push(path);
        uploaded = true;
        return new Response(
          JSON.stringify({
            revision: rev3,
            proof: proofV3,
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(new Blob(['png-bytes'], { type: 'image/png' }), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectProofsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Showroom Quận 1"
            projectStatus="active"
            canWrite={true}
            canManage={true}
            doApiFetch={mockApiFetch}
          />,
        ),
      );
    });
    await waitForAct(() => container.querySelector('[data-testid="studio-decision-note"]') !== null);

    // Arm Approve and type a decision note against v2
    const noteEl = container.querySelector('[data-testid="studio-decision-note"]');
    expect(noteEl).not.toBeNull();
    await act(async () => {
      setFakeInputValue(noteEl!, 'Duyệt nháp bản v2');
      await flushAsync();
    });
    await act(async () => {
      container.querySelector('[data-testid="studio-decide-approve-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="studio-decision-confirm"]')).not.toBeNull();

    // Upload a new revision v3 while holding the detail refetch -> decision bar & pin button must be hidden while syncing
    const uploadInput = container.querySelector('[data-testid="proof-upload-input"]');
    expect(uploadInput).not.toBeNull();
    await act(async () => {
      (uploadInput as unknown as { files: File[] }).files = [
        new File(['png-v3'], 'phoi-canh-v3.png', { type: 'image/png' }),
      ];
      uploadInput!.dispatchEvent({
        type: 'change',
        bubbles: true,
        cancelable: true,
      });
    });
    await waitForAct(() => uploadedPaths.length === 1 && releaseDetailRef.fn !== null);

    expect(uploadedPaths).toHaveLength(1);
    expect(container.querySelector('[data-testid="studio-decision-confirm"]')).toBeNull();
    expect(container.querySelector('[data-testid="studio-decision-bar"]')).toBeNull();
    expect(container.querySelector('[data-testid="studio-proof-canvas-keyboard-pin-btn"]')).toBeNull();

    // Release detail refetch with v3 -> v3 is now active, decision bar reappears unarmed with empty note
    expect(releaseDetailRef.fn).not.toBeNull();
    await act(async () => {
      releaseDetailRef.fn?.();
    });
    await waitForAct(
      () =>
        container.querySelector('[data-testid="proof-rev-btn-v3"]') !== null &&
        container.querySelector('[data-testid="studio-decision-bar"]') !== null,
    );

    expect(container.querySelector('[data-testid="proof-rev-btn-v3"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="studio-decision-bar"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="studio-decision-confirm"]')).toBeNull();
    expect(container.querySelector('[data-testid="studio-decision-note"]')!.value).toBe('');
    expect(container.querySelector('[data-testid="studio-proof-canvas-keyboard-pin-btn"]')).not.toBeNull();
    expect(rpcState.decideCalls).toHaveLength(0);
  });

  it('clears pendingRevisionIdRef on automatic proof switch after upload under draft filter so pins work on the next proof', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const REV_P2_ID = '00000000-0000-4000-8000-000000000399';
    const REV_UPLOADED_ID = '00000000-0000-4000-8000-000000000398';

    const proof1Draft = sampleProofItem({
      id: PROOF_1_ID,
      code: 'PRF-001',
      status: 'draft',
      currentRevisionNo: 1,
      latestRevisionId: REV_1_ID,
    });
    const proof2Draft = sampleProofItem({
      id: PROOF_2_ID,
      code: 'PRF-002',
      seqNo: 2,
      title: 'Bản vẽ tầng 2',
      status: 'draft',
      currentRevisionNo: 1,
      latestRevisionId: REV_P2_ID,
    });
    const detail1 = sampleDetailResult({
      proof: proof1Draft,
      revisions: [sampleRevisionItem({ id: REV_1_ID, revisionNo: 1, proofId: PROOF_1_ID })],
      pins: [],
      canManage: true,
    });
    const detail2 = sampleDetailResult({
      proof: proof2Draft,
      revisions: [
        sampleRevisionItem({
          id: REV_P2_ID,
          revisionNo: 1,
          proofId: PROOF_2_ID,
          filename: 'tang-2-v1.png',
        }),
      ],
      pins: [],
      canManage: true,
    });

    const mockApiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST' && path.endsWith('/revisions')) {
        return new Response(
          JSON.stringify({
            revision: sampleRevisionItem({
              id: REV_UPLOADED_ID,
              revisionNo: 2,
              proofId: PROOF_1_ID,
              filename: 'tang-1-v2.png',
            }),
            proof: sampleProofItem({
              id: PROOF_1_ID,
              status: 'in_review',
              currentRevisionNo: 2,
              latestRevisionId: REV_UPLOADED_ID,
            }),
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(new Blob(['png-bytes'], { type: 'image/png' }), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });

    let uploaded = false;
    const releaseDetail1Ref: { fn: (() => void) | null } = { fn: null };
    rpcState.queryHandler = async (path, input) => {
      const args = (input ?? {}) as Record<string, unknown>;
      if (path === 'projects.proofs.list') {
        const items = uploaded ? [proof2Draft] : [proof1Draft, proof2Draft];
        return sampleListResult(items, true);
      }
      if (path === 'projects.proofs.get') {
        if (args.proofId === PROOF_2_ID) return detail2;
        if (uploaded) {
          await new Promise<void>((resolvePromise) => {
            releaseDetail1Ref.fn = resolvePromise;
          });
        }
        return detail1;
      }
      return {};
    };

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectProofsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Showroom Quận 1"
            projectStatus="active"
            canWrite={true}
            canManage={true}
            doApiFetch={mockApiFetch}
          />,
        ),
      );
    });
    await waitForAct(
      () => container.querySelector('[data-testid="proofs-filter-status-draft"]') !== null,
    );

    // Filter to 'draft'
    const draftFilterBtn = container.querySelector('[data-testid="proofs-filter-status-draft"]');
    expect(draftFilterBtn).not.toBeNull();
    await act(async () => {
      draftFilterBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    await waitForAct(() => container.querySelector('[data-testid="proof-upload-input"]') !== null);

    // Upload a revision on Proof 1 (moves Proof 1 to in_review); list refetch returns [proof2Draft]
    // before Proof 1 detail refetch completes, auto-selecting Proof 2.
    uploaded = true;
    const uploadInput = container.querySelector('[data-testid="proof-upload-input"]');
    await act(async () => {
      (uploadInput as unknown as { files: File[] }).files = [
        new File(['png-v2'], 'tang-1-v2.png', { type: 'image/png' }),
      ];
      uploadInput!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitForAct(
      () =>
        container.querySelector('[data-testid="studio-proof-canvas-image"]') !== null &&
        container.textContent.includes('tang-2-v1.png'),
    );
    if (releaseDetail1Ref.fn) {
      await act(async () => {
        releaseDetail1Ref.fn?.();
        await flushAsync(4);
      });
    }

    // Load Proof 2 image and place + submit a pin; composer must close cleanly
    const img2 = container.querySelector('[data-testid="studio-proof-canvas-image"]');
    expect(img2).not.toBeNull();
    await act(async () => {
      img2!.dispatchEvent({ type: 'load', bubbles: false, cancelable: false });
      await flushAsync();
    });
    await act(async () => {
      container.querySelector('[data-testid="studio-proof-canvas-keyboard-pin-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    const pinInput = container.querySelector('[data-testid="studio-pin-body-input"]');
    expect(pinInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(pinInput!, 'Kiểm tra cốt trần tầng 2');
      await flushAsync();
    });
    await act(async () => {
      pinInput!.closest('form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync(8);
    });

    expect(rpcState.pinCreateCalls).toHaveLength(1);
    expect(rpcState.pinCreateCalls[0]?.proofId).toBe(PROOF_2_ID);
    expect(rpcState.pinCreateCalls[0]?.revisionId).toBe(REV_P2_ID);
    expect(container.querySelector('[data-testid="studio-pin-body-input"]')).toBeNull();
  });
});

describe('Wave 38A Slice 2: PortalProofingSection & PublicPortalView integration', () => {
  let domHarness = createScopedDomHarness();
  let createdUrls: string[] = [];
  let revokedUrls: string[] = [];
  let origCreateObjectURL: typeof URL.createObjectURL | undefined;
  let origRevokeObjectURL: typeof URL.revokeObjectURL | undefined;

  beforeEach(() => {
    domHarness = createScopedDomHarness();
    rpcState.queryClient.clear();
    createdUrls = [];
    revokedUrls = [];
    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    let urlSeq = 0;
    URL.createObjectURL = vi.fn(() => {
      urlSeq += 1;
      const next = `blob:portal-proof-${urlSeq}`;
      createdUrls.push(next);
      return next;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (origCreateObjectURL) URL.createObjectURL = origCreateObjectURL;
    if (origRevokeObjectURL) URL.revokeObjectURL = origRevokeObjectURL;
  });

  it('never leaks internal decisionNote on Client Portal and mounts inside PublicPortalView', () => {
    const internalNoteSecret = 'INTERNAL_MARGIN_NOTE_DO_NOT_SHOW';
    const viewWithProof = samplePortalView([
      samplePortalProof({
        status: 'changes_requested',
        decision: 'changes_requested',
        decidedVia: 'internal',
        decidedByName: 'Minh PM',
        decisionNote: internalNoteSecret,
      }),
    ]);
    const html = renderToStaticMarkup(
      wrap('vi', <PublicPortalView token={PORTAL_TOKEN} state={{ kind: 'ok', view: viewWithProof }} />),
    );

    expect(html).toContain('data-testid="client-portal-proofing-section"');
    expect(html).toContain('PRF-001');
    expect(html).not.toContain(internalNoteSecret);
    expect(html).not.toContain(PORTAL_TOKEN);

    // Empty proofs omits the section
    const emptyHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <PublicPortalView token={PORTAL_TOKEN} state={{ kind: 'ok', view: samplePortalView([]) }} />,
      ),
    );
    expect(emptyHtml).not.toContain('data-testid="client-portal-proofing-section"');
  });

  it('fetches blob via POST, submits client pin and 1-click Approve, handles 401 OTP, and revokes blob URLs', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const onPinCreated = vi.fn();
    const onProofDecided = vi.fn();
    const onOtpRequired = vi.fn();
    const calledUrls: string[] = [];

    const mockFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calledUrls.push(url);
      expect(url).not.toContain(PORTAL_TOKEN);
      expect(init?.method).toBe('POST');
      expect(init?.credentials).toBeUndefined();

      if (url.endsWith('/api/projects/portal/proof/file')) {
        return new Response(new Blob(['png-bytes'], { type: 'image/png' }), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url.endsWith('/api/projects/portal/proof/pin')) {
        return new Response(
          JSON.stringify({
            pin: {
              id: PIN_3_ID,
              revisionId: REV_2_ID,
              pinNo: 3,
              pageNo: 1,
              xPct: '50.0000',
              yPct: '50.0000',
              body: 'Sửa màu gạch lát sàn',
              authorKind: 'client',
              authorName: 'Chị Lan',
              status: 'open',
              tainted: true,
              resolvedAt: null,
              createdAt: '2026-12-23T02:00:00Z',
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/projects/portal/proof/decide')) {
        return new Response(
          JSON.stringify({
            proof: {
              id: PROOF_1_ID,
              code: 'PRF-001',
              status: 'approved',
              decision: 'approved',
              decisionRevisionId: REV_2_ID,
              decisionNote: 'Đồng ý thi công',
              decidedVia: 'portal',
              decidedByName: 'Chị Lan',
              decidedAt: '2026-12-23T02:05:00Z',
              tainted: true,
              updatedAt: '2026-12-23T02:05:00Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <PortalProofingSection
            proofs={[samplePortalProof()]}
            allowProofFeedback={true}
            token={PORTAL_TOKEN}
            defaultAuthorName="Chị Lan"
            onPinCreated={onPinCreated}
            onProofDecided={onProofDecided}
            onOtpRequired={onOtpRequired}
            doFetch={mockFetch}
          />,
        ),
      );
    });
    await waitForAct(
      () =>
        createdUrls.length >= 1 &&
        container.querySelector('[data-testid="portal-proof-canvas-image"]') !== null,
    );

    expect(calledUrls).toContain('https://api.ludy.test/api/projects/portal/proof/file');
    expect(createdUrls).toHaveLength(1);

    // Place a client pin via keyboard button (enabled once image loads)
    const portalImg = container.querySelector('[data-testid="portal-proof-canvas-image"]');
    expect(portalImg).not.toBeNull();
    expect(
      container.querySelector('[data-testid="portal-proof-canvas-keyboard-pin-btn"]')!.disabled,
    ).toBe(true);
    await act(async () => {
      portalImg!.dispatchEvent({ type: 'load', bubbles: false, cancelable: false });
      await flushAsync();
    });
    await act(async () => {
      container.querySelector('[data-testid="portal-proof-canvas-keyboard-pin-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    const pinBody = container.querySelector('[data-testid="portal-proof-pin-body"]');
    expect(pinBody).not.toBeNull();
    await act(async () => {
      setFakeInputValue(pinBody!, 'Sửa màu gạch lát sàn');
      await flushAsync();
    });
    await act(async () => {
      pinBody!.closest('form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(onPinCreated).toHaveBeenCalledTimes(1);

    // 1-click Approve confirmation
    await act(async () => {
      container.querySelector('[data-testid="portal-proof-approve-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    const confirmForm = container.querySelector('[data-testid="portal-proof-decision-confirm-form"]');
    expect(confirmForm).not.toBeNull();
    await act(async () => {
      confirmForm!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(onProofDecided).toHaveBeenCalledTimes(1);

    // Unmount and confirm object URL revocation
    await act(async () => {
      root.unmount();
      await flushAsync();
    });
    expect(revokedUrls).toContain('blob:portal-proof-1');

    // Separate mount testing 401 PORTAL_OTP_REQUIRED handling
    const container2 = new FakeDomNode(1, 'div');
    body.appendChild(container2);
    const root2 = createRoot(container2 as unknown as Element);
    domHarness.setMountedRoot(root2);
    const otpFetch: typeof fetch = vi.fn(async () =>
      new Response(JSON.stringify({ code: 'PORTAL_OTP_REQUIRED' }), { status: 401 }),
    ) as unknown as typeof fetch;

    await act(async () => {
      root2.render(
        wrap(
          'vi',
          <PortalProofingSection
            proofs={[samplePortalProof()]}
            allowProofFeedback={true}
            token={PORTAL_TOKEN}
            onOtpRequired={onOtpRequired}
            doFetch={otpFetch}
          />,
        ),
      );
    });
    await waitForAct(() => onOtpRequired.mock.calls.length >= 1);
    expect(onOtpRequired).toHaveBeenCalledTimes(1);
  });

  it('recovers PDF canvas cleanly when page 1 fails and user navigates to page 2, preserving aspect ratio', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    rpcState.pdfRenderPages = [];
    rpcState.pdfFailPages = new Set([1]);
    rpcState.pdfPageCount = 2;

    const pdfBlob = new Blob(['%PDF-1.4\n'], { type: 'application/pdf' });
    const pdfRevision = {
      id: REV_2_ID,
      revisionNo: 2,
      filename: 'drawing-set.pdf',
      contentType: 'application/pdf' as const,
      sizeBytes: 42_000,
      pageCount: 2,
    };
    const labels = {
      canvasAria: 'PDF preview',
      clickToPinHint: 'Click to pin',
      readOnlyHint: 'Read only',
      loadingPreview: 'Loading...',
      loadErrorFallback: 'Load error',
      retryBtn: 'Retry',
      downloadBtn: 'Download',
      unsupportedPreview: 'Unsupported',
      pdfPageLabel: (p: number, total: number) => `Page ${p}/${total}`,
      pdfPrevPageAria: 'Previous',
      pdfNextPageAria: 'Next',
      pdfPageSelectAria: 'Page',
      pdfFallbackTitle: 'PDF fallback',
      pdfFallbackHint: 'Download PDF',
      pinMarkerAria: (n: number, author: string, snippet: string) => `#${n} ${author} ${snippet}`,
      draftPinAria: 'Draft pin',
      addPinKeyboardBtn: 'Add pin',
    };

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let currentPage = 1;
    const renderCanvas = async (page: number) => {
      currentPage = page;
      await act(async () => {
        root.render(
          <ProjectProofCanvas
            revision={pdfRevision}
            blob={pdfBlob}
            blobUrl="blob:pdf-1"
            loading={false}
            error={null}
            pins={[]}
            activePage={currentPage}
            onPageChange={(next) => {
              currentPage = next;
            }}
            selectedPinId={null}
            onSelectPin={() => undefined}
            draftPin={null}
            canPlacePin={true}
            onPlacePin={() => undefined}
            labels={labels}
            testIdPrefix="pdf-test-canvas"
          />,
        );
      });
      await waitForAct(() => rpcState.pdfRenderPages.includes(page));
      await act(async () => {
        await flushAsync(2);
      });
    };

    // Page 1 fails -> fallback shown, canvas still mounted (hidden)
    await renderCanvas(1);
    expect(rpcState.pdfRenderPages).toEqual([1]);
    expect(container.querySelector('[data-testid="pdf-test-canvas-pdf-fallback"]')).not.toBeNull();
    const canvasEl = container.querySelector('[data-testid="pdf-test-canvas-pdf-canvas"]');
    expect(canvasEl).not.toBeNull();
    expect(canvasEl!.getAttribute('class')).toContain('!h-auto');
    expect(canvasEl!.getAttribute('class')).toContain('!w-auto');

    // Page 2 succeeds -> fallback clears, inline width/height cleared for aspect ratio
    await renderCanvas(2);
    expect(rpcState.pdfRenderPages).toEqual([1, 2]);
    expect(container.querySelector('[data-testid="pdf-test-canvas-pdf-fallback"]')).toBeNull();
    expect(canvasEl!.style.width).toBe('');
    expect(canvasEl!.style.height).toBe('');
  });

  it('clears success notices and draft pin/decision state when switching between proofs in the portal', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const proof1 = samplePortalProof({ id: PROOF_1_ID, code: 'PRF-001', title: 'Bản vẽ tầng 1' });
    const proof2 = samplePortalProof({
      id: PROOF_2_ID,
      code: 'PRF-002',
      seqNo: 2,
      title: 'Bản vẽ tầng 2',
      revisions: [
        {
          id: REV_1_ID,
          revisionNo: 1,
          filename: 'floor2-v1.png',
          contentType: 'image/png',
          sizeBytes: 500_000,
          pageCount: 1,
          notes: null,
          createdAt: '2026-12-21T09:00:00Z',
          pins: [],
        },
      ],
      currentRevisionNo: 1,
    });

    const multiFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/projects/portal/proof/file')) {
        return new Response(new Blob(['png'], { type: 'image/png' }), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url.endsWith('/api/projects/portal/proof/decide')) {
        return new Response(
          JSON.stringify({
            proof: {
              id: PROOF_1_ID,
              code: 'PRF-001',
              status: 'approved',
              decision: 'approved',
              decisionRevisionId: REV_2_ID,
              decisionNote: 'Duyệt tầng 1',
              decidedVia: 'portal',
              decidedByName: 'Chị Lan',
              decidedAt: '2026-12-23T02:05:00Z',
              tainted: true,
              updatedAt: '2026-12-23T02:05:00Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <PortalProofingSection
            proofs={[proof1, proof2]}
            allowProofFeedback={true}
            token={PORTAL_TOKEN}
            defaultAuthorName="Chị Lan"
            doFetch={multiFetch}
          />,
        ),
      );
      await flushAsync();
    });

    // Approve Proof 1 -> decision success notice renders
    await act(async () => {
      container.querySelector('[data-testid="portal-proof-approve-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    await act(async () => {
      container.querySelector('[data-testid="portal-proof-decision-confirm-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="portal-proof-decision-success"]')).not.toBeNull();

    // Switch to Proof 2 -> success notice must disappear and Proof 2 decision bar must appear cleanly
    await act(async () => {
      container.querySelector(`[data-testid="portal-proof-tab-${PROOF_2_ID}"]`)!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="portal-proof-decision-success"]')).toBeNull();
    expect(container.querySelector('[data-testid="portal-proof-decision-bar"]')).not.toBeNull();
  });

  it('recovers from 409 PROJECT_PROOF_REVISION_STALE by jumping to the refreshed latest revision', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const onRefresh = vi.fn();
    const initialProof = samplePortalProof();
    const REV_3_ID = '00000000-0000-4000-8000-000000000303';
    const loadedRevisionIds: string[] = [];

    const staleFetch: typeof fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const payload = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/api/projects/portal/proof/file')) {
        loadedRevisionIds.push(String(payload.revisionId ?? ''));
        return new Response(new Blob(['img'], { type: 'image/png' }), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (url.endsWith('/api/projects/portal/proof/decide')) {
        return new Response(JSON.stringify({ code: 'PROJECT_PROOF_REVISION_STALE', message: 'Stale' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <PortalProofingSection
            proofs={[initialProof]}
            allowProofFeedback={true}
            token={PORTAL_TOKEN}
            defaultAuthorName="Chị Lan"
            onRefresh={onRefresh}
            doFetch={staleFetch}
          />,
        ),
      );
    });
    await waitForAct(() => loadedRevisionIds.includes(REV_2_ID));

    // Submit Approve against v2 -> server replies 409 PROJECT_PROOF_REVISION_STALE
    await act(async () => {
      container.querySelector('[data-testid="portal-proof-approve-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    await act(async () => {
      container.querySelector('[data-testid="portal-proof-decision-confirm-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="portal-proof-decision-error"]')).not.toBeNull();

    // Parent refresh delivers v3 prepended ahead of v2
    const refreshedProof: ProjectPortalPublicProof = {
      ...initialProof,
      currentRevisionNo: 3,
      revisions: [
        {
          id: REV_3_ID,
          revisionNo: 3,
          filename: 'phoi-canh-phong-khach-v3.png',
          contentType: 'image/png',
          sizeBytes: 310_000,
          pageCount: 1,
          notes: 'Bản cập nhật v3',
          createdAt: '2026-12-23T09:00:00Z',
          pins: [],
        },
        ...initialProof.revisions,
      ],
    };

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <PortalProofingSection
            proofs={[refreshedProof]}
            allowProofFeedback={true}
            token={PORTAL_TOKEN}
            defaultAuthorName="Chị Lan"
            onRefresh={onRefresh}
            doFetch={staleFetch}
          />,
        ),
      );
    });
    await waitForAct(() => loadedRevisionIds.includes(REV_3_ID));

    expect(loadedRevisionIds).toContain(REV_3_ID);
    // Keep stale warning visible after jump so the client knows their prior decision was not recorded,
    // while switching immediately to v3 with the decision bar ready.
    expect(container.querySelector('[data-testid="portal-proof-decision-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="portal-proof-decision-bar"]')).not.toBeNull();
  });

  it('allows keyboard users to move the draft pin with Arrow and Shift+Arrow keys', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const placed: Array<{ pageNo: number; xPct: string; yPct: string }> = [];
    const baseRevision = sampleRevisionItem({
      id: REV_2_ID,
      revisionNo: 2,
      filename: 'keyboard-move.png',
      contentType: 'image/png',
      pageCount: 1,
    });
    const labels = {
      canvasAria: 'Khung bản duyệt',
      clickToPinHint: 'Nhấp để ghim',
      readOnlyHint: 'Chỉ xem',
      loadingPreview: 'Đang tải',
      loadErrorFallback: 'Lỗi tải',
      retryBtn: 'Thử lại',
      downloadBtn: 'Tải xuống',
      unsupportedPreview: 'Không hỗ trợ',
      pdfPageLabel: (p: number, total: number) => `Trang ${p}/${total}`,
      pdfPrevPageAria: 'Trang trước',
      pdfNextPageAria: 'Trang sau',
      pdfPageSelectAria: 'Chọn trang',
      pdfFallbackTitle: 'Không dựng được trang',
      pdfFallbackHint: 'Tải xuống tệp',
      pinMarkerAria: (n: number, author: string, snippet: string) => `#${n} ${author} ${snippet}`,
      draftPinAria: 'Vị trí ghim mới',
      addPinKeyboardBtn: 'Thêm ghim',
    };

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let currentDraft: { pageNo: number; xPct: string; yPct: string } | null = {
      pageNo: 1,
      xPct: '50.0000',
      yPct: '50.0000',
    };
    const renderCanvas = () =>
      root.render(
        wrap(
          'vi',
          <ProjectProofCanvas
            revision={baseRevision}
            blobUrl="blob:keyboard-move"
            loading={false}
            error={null}
            pins={[]}
            selectedPinId={null}
            draftPin={currentDraft}
            activePage={1}
            canPlacePin={true}
            onPageChange={() => undefined}
            onSelectPin={() => undefined}
            onPlacePin={(coords) => {
              placed.push(coords);
              currentDraft = coords;
            }}
            labels={labels}
            testIdPrefix="kbd-pin-canvas"
          />,
        ),
      );

    await act(async () => {
      renderCanvas();
      await flushAsync();
    });

    const draftBtn = container.querySelector('[data-testid="kbd-pin-canvas-draft-pin"]');
    expect(draftBtn).not.toBeNull();
    await act(async () => {
      draftBtn!.dispatchEvent({
        type: 'keydown',
        key: 'ArrowRight',
        shiftKey: false,
        bubbles: true,
        cancelable: true,
        preventDefault: () => undefined,
      });
      renderCanvas();
      await flushAsync();
    });
    await act(async () => {
      container.querySelector('[data-testid="kbd-pin-canvas-draft-pin"]')!.dispatchEvent({
        type: 'keydown',
        key: 'ArrowUp',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
        preventDefault: () => undefined,
      });
      renderCanvas();
      await flushAsync();
    });

    expect(placed).toEqual([
      { pageNo: 1, xPct: '51.0000', yPct: '50.0000' },
      { pageNo: 1, xPct: '51.0000', yPct: '45.0000' },
    ]);
  });
});

describe('Wave 38A Slice 2: i18n parity, error codes, and UI guardrails', () => {
  function flattenKeys(obj: unknown, prefix = ''): Record<string, string> {
    const out: Record<string, string> = {};
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'string') {
        out[next] = v;
      } else if (v && typeof v === 'object') {
        Object.assign(out, flattenKeys(v, next));
      }
    }
    return out;
  }

  function extractPlaceholders(text: string): string[] {
    return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
  }

  it('maintains 100% VI/EN key and placeholder parity with zero em dashes or coworker chat copy', () => {
    expect(viMessages.nav.projectTabs.proofs).toBeTruthy();
    expect(en.nav.projectTabs.proofs).toBeTruthy();
    expect(viMessages.projects.detail.viewProofs).toBeTruthy();
    expect(en.projects.detail.viewProofs).toBeTruthy();

    const pairs: Array<[unknown, unknown]> = [
      [viMessages.projects.proofs, en.projects.proofs],
      [viMessages.projects.portal.public.proofs, en.projects.portal.public.proofs],
    ];

    for (const [viBranch, enBranch] of pairs) {
      const viFlat = flattenKeys(viBranch);
      const enFlat = flattenKeys(enBranch);
      expect(Object.keys(viFlat).sort()).toEqual(Object.keys(enFlat).sort());
      for (const [key, viVal] of Object.entries(viFlat)) {
        const enVal = enFlat[key]!;
        expect(viVal.trim().length).toBeGreaterThan(0);
        expect(enVal.trim().length).toBeGreaterThan(0);
        expect(viVal).not.toContain('\u2014');
        expect(enVal).not.toContain('\u2014');
        expect(extractPlaceholders(viVal)).toEqual(extractPlaceholders(enVal));
        expect(viVal).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
        expect(enVal).not.toMatch(/Ask\s+(Ly|Uy|Dy|My|Ty)\b/i);
      }
    }
  });

  it('keeps all 11 PROJECT_PROOF_* kernel error codes registered and zero em dashes in new source files', () => {
    const expectedCodes = [
      'PROJECT_PROOFS_MAX',
      'PROJECT_PROOF_ALREADY_APPROVED',
      'PROJECT_PROOF_ARCHIVED',
      'PROJECT_PROOF_NOT_FOUND',
      'PROJECT_PROOF_NO_REVISION',
      'PROJECT_PROOF_PINS_MAX',
      'PROJECT_PROOF_PIN_NOT_FOUND',
      'PROJECT_PROOF_PIN_TASK_ALREADY_LINKED',
      'PROJECT_PROOF_REVISIONS_MAX',
      'PROJECT_PROOF_REVISION_NOT_FOUND',
      'PROJECT_PROOF_REVISION_STALE',
    ];
    for (const code of expectedCodes) {
      expect((KERNEL_ERROR_CODES as readonly string[]).includes(code)).toBe(true);
    }

    const here = dirname(fileURLToPath(import.meta.url));
    const newFiles = [
      '../src/lib/project-proofs.ts',
      '../src/components/projects/project-proof-canvas.tsx',
      '../src/components/projects/project-proofs-panel.tsx',
      '../src/components/projects/portal-proofing-section.tsx',
    ];
    for (const rel of newFiles) {
      const content = readFileSync(resolve(here, rel), 'utf8');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(content).not.toContain('\u2014');
      expect(content).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
    }
  });
});
