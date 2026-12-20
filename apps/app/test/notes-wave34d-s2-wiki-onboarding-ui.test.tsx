// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34D Slice 2 (Refs #10692): unit, SSR, and mounted DOM tests for Multi-Page Public Wiki Viewer,
// Notebook Wiki Share Dialog, Client Portal Wiki Guide, Onboarding SOP Packs Manager & Member Checklist,
// and i18n/security guardrails.
import { QueryClient, QueryClientProvider, defaultScheduler, notifyManager } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  NOTEBOOK_SHARE_TOKEN_HEADER,
  type NotebookShareLinkItem,
  type NotebookSharePublicView,
  type NoteSummary,
  type ProjectPortalPublicWikiGuide,
  type SopOnboardingMyPendingPack,
  type SopOnboardingPackProgress,
  type SopOnboardingPackSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildPublicWikiShareUrl,
  buildWikiPageTree,
  foldVietnameseText,
  isSafePublicWikiUrl,
  loadPublicWikiShareView,
  parseWikiShareAllowedEmailsInput,
  requestPublicWikiShareOtp,
  resolveWikiPageNeighbors,
  searchWikiPages,
  verifyPublicWikiShareOtp,
  wikiShareTokenOfHash,
} from '../src/lib/note-wiki-share.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div data-mock-dialog="true">{children}</div> : null,
  DialogClose: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  DialogContent: ({
    children,
    closeLabel,
    ...rest
  }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) => (
    <div data-close-label={closeLabel} {...rest}>
      {children}
    </div>
  ),
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

vi.mock('../src/lib/api.ts', () => ({
  clientForOrg: vi.fn(() => ({
    notes: {
      wikiLinks: {
        create: vi.fn(),
        revoke: vi.fn(),
      },
      onboardingPacks: {
        create: vi.fn(),
        update: vi.fn(),
        delete: vi.fn(),
        assign: vi.fn(),
        unassign: vi.fn(),
      },
      sop: {
        acknowledge: vi.fn(async ({ noteId, revision }: { noteId: string; revision?: number }) => ({
          noteId,
          acknowledgedRevision: revision ?? 1,
          acknowledgedAt: '2026-12-20T08:00:00.000Z',
        })),
      },
    },
  })),
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  getCurrentOrg: () => 'acme',
  orpc: {
    org: {
      get: {
        queryOptions: () => ({ queryKey: ['org', 'get'], queryFn: async () => ({ members: [] }) }),
      },
    },
    notes: {
      wikiLinks: {
        key: () => ['notes', 'wikiLinks'],
        list: {
          queryOptions: () => ({ queryKey: ['notes', 'wikiLinks', 'list'], queryFn: async () => [] }),
        },
      },
      onboardingPacks: {
        key: () => ['notes', 'onboardingPacks'],
        list: {
          queryOptions: () => ({ queryKey: ['notes', 'onboardingPacks', 'list'], queryFn: async () => [] }),
        },
        progress: {
          queryOptions: () => ({
            queryKey: ['notes', 'onboardingPacks', 'progress'],
            queryFn: async () => null,
          }),
        },
        myPending: {
          queryOptions: () => ({
            queryKey: ['notes', 'onboardingPacks', 'myPending'],
            queryFn: async () => ({ packs: [] }),
          }),
        },
      },
      sop: {
        key: () => ['notes', 'sop'],
      },
    },
  },
  queryClient: { invalidateQueries: vi.fn() },
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  notesInstalled: () => true,
  refreshNotes: vi.fn(async () => undefined),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { PublicWikiView } = await import('../src/routes/public-wiki.tsx');
const { NotebookWikiShareDialog } = await import(
  '../src/components/notes/notebook-wiki-share-dialog.tsx'
);
const { PortalWikiGuideCard } = await import(
  '../src/components/projects/portal-wiki-guide-card.tsx'
);
const { SopOnboardingPacksPanel } = await import(
  '../src/components/notes/sop-onboarding-packs-panel.tsx'
);
const { MyOnboardingSopCard, countPendingOnboardingSopItems } = await import(
  '../src/components/notes/my-onboarding-sop-card.tsx'
);

function renderWithProviders(locale: 'vi' | 'en', node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function findAllNodes(
  root: FakeDomNode,
  predicate: (node: FakeDomNode) => boolean,
  out: FakeDomNode[] = [],
): FakeDomNode[] {
  if (predicate(root)) out.push(root);
  for (const child of root.childNodes) {
    findAllNodes(child, predicate, out);
  }
  return out;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | undefined {
  return findAllNodes(root, (n) => n.getAttribute('data-testid') === testId)[0];
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
}

const VALID_TOKEN = 'W'.repeat(43);

function makeFiveLevelWikiView(): Extract<NotebookSharePublicView, { requiresEmailOtp: false }> {
  return {
    requiresEmailOtp: false,
    org: 'Acme Corp',
    notebookId: '01950000-0000-7000-8000-000000000100',
    notebookName: 'Company Handbook',
    expiresAt: '2027-06-01T00:00:00.000Z',
    pages: [
      {
        id: '01950000-0000-7000-8000-000000000101',
        parentNoteId: null,
        depth: 0,
        title: 'Trang chủ hướng dẫn',
        body: '# Giới thiệu\n\nXem [[Chính sách hoàn tiền]] và [tài liệu ngoài](https://docs.example.com/guide).\n\n<script>alert(1)</script>',
        tags: ['guide'],
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: '01950000-0000-7000-8000-000000000102',
        parentNoteId: '01950000-0000-7000-8000-000000000101',
        depth: 1,
        title: 'Chính sách hoàn tiền',
        body: '## Quy trình hoàn tiền\n\nKiểm tra hóa đơn trong 7 ngày.',
        tags: [],
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: '01950000-0000-7000-8000-000000000103',
        parentNoteId: '01950000-0000-7000-8000-000000000102',
        depth: 2,
        title: 'Bước 3 Xác nhận',
        body: 'Nội dung cấp 3',
        tags: [],
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: '01950000-0000-7000-8000-000000000104',
        parentNoteId: '01950000-0000-7000-8000-000000000103',
        depth: 3,
        title: 'Bước 4 Phê duyệt',
        body: 'Nội dung cấp 4',
        tags: [],
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: '01950000-0000-7000-8000-000000000105',
        parentNoteId: '01950000-0000-7000-8000-000000000104',
        depth: 4,
        title: 'Bước 5 Lưu trữ',
        body: 'Nội dung cấp 5',
        tags: [],
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ],
  };
}

function makePortalWikiGuide(): ProjectPortalPublicWikiGuide {
  return {
    notebookId: '01950000-0000-7000-8000-000000000200',
    notebookName: 'Client Onboarding Guide',
    pages: [
      {
        id: '01950000-0000-7000-8000-000000000201',
        parentNoteId: null,
        depth: 0,
        title: 'Bắt đầu triển khai',
        body: '## Chuẩn bị\n\nGửi danh sách tài khoản trong tuần đầu tiên.',
        tags: [],
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      {
        id: '01950000-0000-7000-8000-000000000202',
        parentNoteId: '01950000-0000-7000-8000-000000000201',
        depth: 1,
        title: 'Nghiệm thu bàn giao',
        body: '## Tiêu chí nghiệm thu\n\nXác nhận trong vòng 3 ngày làm việc.',
        tags: [],
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
    ],
  };
}

function makePendingPack(): SopOnboardingMyPendingPack {
  return {
    assignmentId: '01950000-0000-7000-8000-000000000301',
    packId: '01950000-0000-7000-8000-000000000302',
    title: 'Sales Week 1 Onboarding',
    description: 'Essential operating procedures for new team members.',
    roleLabel: 'Sales',
    dueOn: '2026-12-31',
    assignedAt: '2026-12-18T00:00:00.000Z',
    totalItems: 2,
    requiredItems: 2,
    acknowledgedCount: 0,
    requiredAcknowledgedCount: 0,
    outdatedCount: 1,
    pendingCount: 1,
    completed: false,
    items: [
      {
        noteId: '01950000-0000-7000-8000-000000000401',
        title: 'Refund Approval SOP',
        position: 0,
        required: true,
        currentRevision: 2,
        acknowledgedRevision: 1,
        acknowledgedAt: '2026-12-10T00:00:00.000Z',
        status: 'outdated',
      },
      {
        noteId: '01950000-0000-7000-8000-000000000402',
        title: 'Customer Handover Checklist',
        position: 1,
        required: true,
        currentRevision: 1,
        acknowledgedRevision: null,
        acknowledgedAt: null,
        status: 'pending',
      },
    ],
  };
}

describe('note-wiki-share helpers (#10692)', () => {
  it('builds /-/wiki#<token> URLs, validates safe public wiki URLs, and rejects unsafe paths', () => {
    expect(buildPublicWikiShareUrl('https://app.ludy.vn/', VALID_TOKEN)).toBe(
      `https://app.ludy.vn/-/wiki#${VALID_TOKEN}`,
    );
    expect(wikiShareTokenOfHash(`#${VALID_TOKEN}`)).toBe(VALID_TOKEN);
    expect(wikiShareTokenOfHash('#short')).toBeNull();

    expect(isSafePublicWikiUrl(`/-/wiki#${VALID_TOKEN}`)).toBe(true);
    expect(isSafePublicWikiUrl(`/-/wiki/${VALID_TOKEN}`)).toBe(true);
    expect(isSafePublicWikiUrl('/-/wiki/../acme/notes')).toBe(false);
    expect(isSafePublicWikiUrl('//evil.example.com/-/wiki/abc')).toBe(false);
    expect(isSafePublicWikiUrl('/acme/notes')).toBe(false);
    expect(isSafePublicWikiUrl(`/-/wiki?token=${VALID_TOKEN}`)).toBe(false);
    expect(isSafePublicWikiUrl('javascript:alert(1)')).toBe(false);
  });

  it('validates email allowlists with deduplication and 20-email cap', () => {
    expect(parseWikiShareAllowedEmailsInput('')).toEqual({ ok: true, emails: null });
    expect(
      parseWikiShareAllowedEmailsInput('Alice@Example.COM, bob@example.com\nalice@example.com'),
    ).toEqual({ ok: true, emails: ['alice@example.com', 'bob@example.com'] });
    expect(parseWikiShareAllowedEmailsInput('bad-email')).toEqual({
      ok: false,
      reason: 'invalid',
    });
    const twentyOne = Array.from({ length: 21 }, (_, idx) => `u${idx}@example.com`).join(',');
    expect(parseWikiShareAllowedEmailsInput(twentyOne)).toEqual({
      ok: false,
      reason: 'tooMany',
    });
  });

  it('transmits wiki token in X-Ludy-Wiki-Token header and never in query string', async () => {
    const fetchMock = vi.fn<
      () => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>
    >(async () => ({
      ok: true,
      status: 200,
      json: async () => makeFiveLevelWikiView(),
    }));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      const res = await loadPublicWikiShareView(VALID_TOKEN);
      expect(res.kind).toBe('ok');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('/api/notes/wiki/view');
      expect(url).not.toContain('?');
      expect(url).not.toContain(VALID_TOKEN);
      expect(init.method).toBe('POST');
      expect(init.credentials).toBe('same-origin');
      expect(init.referrerPolicy).toBe('no-referrer');
      expect((init.headers as Record<string, string>)[NOTEBOOK_SHARE_TOKEN_HEADER]).toBe(
        VALID_TOKEN,
      );

      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ sent: true }),
      });
      const otpReq = await requestPublicWikiShareOtp(VALID_TOKEN, 'client@example.com');
      expect(otpReq.kind).toBe('sent');
      const [otpReqUrl, otpReqInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
      expect(otpReqUrl).toBe('/api/notes/wiki/otp/request');
      expect(otpReqUrl).not.toContain(VALID_TOKEN);
      expect((otpReqInit.headers as Record<string, string>)[NOTEBOOK_SHARE_TOKEN_HEADER]).toBe(
        VALID_TOKEN,
      );

      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ verified: true, sessionToken: 'ws1.valid-session-token-123456' }),
      });
      const verify = await verifyPublicWikiShareOtp(VALID_TOKEN, 'client@example.com', '123456');
      expect(verify.kind).toBe('verified');
      const [otpVerUrl] = fetchMock.mock.calls[2] as unknown as [string, RequestInit];
      expect(otpVerUrl).toBe('/api/notes/wiki/otp/verify');
      expect(otpVerUrl).not.toContain(VALID_TOKEN);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('builds a 5-level tree, supports Vietnamese diacritic-folded search, and computes prev/next neighbors', () => {
    const view = makeFiveLevelWikiView();
    const { roots, flatOrder } = buildWikiPageTree(view.pages);
    expect(roots).toHaveLength(1);
    expect(flatOrder).toHaveLength(5);
    expect(flatOrder.map((n) => n.depth)).toEqual([0, 1, 2, 3, 4]);

    expect(foldVietnameseText('Chính sách hoàn tiền ĐẶC BIỆT')).toBe('chinh sach hoan tien dac biet');
    const hits = searchWikiPages(view.pages, 'hoan tien');
    expect(hits.map((h) => h.page.title)).toContain('Chính sách hoàn tiền');

    const nav = resolveWikiPageNeighbors(flatOrder, flatOrder[2]!.id);
    expect(nav.prev?.id).toBe(flatOrder[1]!.id);
    expect(nav.next?.id).toBe(flatOrder[3]!.id);
  });
});

describe('PublicWikiView (#10692)', () => {
  it('renders opaque invalid alert and 6-digit OTP gate without exposing wiki content', () => {
    const invalidHtml = renderWithProviders('vi', <PublicWikiView state={{ kind: 'invalid' }} />);
    expect(invalidHtml).toContain('data-testid="public-wiki-invalid"');
    expect(invalidHtml).toContain('role="alert"');

    const otpHtml = renderWithProviders(
      'en',
      <PublicWikiView
        state={{
          kind: 'ok',
          view: {
            requiresEmailOtp: true,
            org: 'Acme Corp',
            expiresAt: '2027-06-01T00:00:00.000Z',
          },
        }}
        token={VALID_TOKEN}
      />,
    );
    expect(otpHtml).toContain('data-testid="public-wiki-otp-gate"');
    expect(otpHtml).toContain('data-testid="public-wiki-otp-email-input"');
    expect(otpHtml).not.toContain('data-testid="public-wiki-content"');
  });

  it('renders 5-level tree, Auto-ToC, safe escaped Markdown, no internal slug links, and no-referrer external links', () => {
    const html = renderWithProviders(
      'vi',
      <PublicWikiView state={{ kind: 'ok', view: makeFiveLevelWikiView() }} token={VALID_TOKEN} />,
    );
    expect(html).toContain('data-testid="public-wiki-content"');
    expect(html).toContain('data-testid="public-wiki-sidebar"');
    expect(html).toContain('data-testid="public-wiki-toc"');
    expect(html).toContain('Company Handbook');
    expect(html).toContain('Bước 5 Lưu trữ');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
    expect(html).toMatch(/referrerpolicy="no-referrer"/i);
    expect(html).not.toContain('/acme/notes');
  });

  describe('interactive DOM navigation & search', () => {
    const domHarness = createScopedDomHarness();
    let clients: QueryClient[] = [];

    beforeEach(() => {
      clients = [];
      notifyManager.setScheduler(queueMicrotask);
    });

    afterEach(async () => {
      for (const qc of clients) qc.clear();
      notifyManager.setScheduler(defaultScheduler);
      await domHarness.teardownScopedDom();
    });

    it('switches pages via sidebar tree and next button', async () => {
      const container = domHarness.installScopedDom();
      const root = createRoot(container as unknown as Element);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      clients.push(qc);
      const view = makeFiveLevelWikiView();

      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <IntlProvider locale="en" timeZone={DEFAULT_TIME_ZONE} messages={catalog('en')}>
              <PublicWikiView state={{ kind: 'ok', view }} token={VALID_TOKEN} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushMicrotasks();

      const nextBtn = findByTestId(container, 'public-wiki-next-btn');
      expect(nextBtn).toBeDefined();
      await act(async () => {
        clickNode(nextBtn!);
      });
      await flushMicrotasks();
      expect(container.textContent).toContain('Chính sách hoàn tiền');

      const leafBtn = findByTestId(
        container,
        `public-wiki-page-btn-${view.pages[4]!.id}`,
      );
      expect(leafBtn).toBeDefined();
      await act(async () => {
        clickNode(leafBtn!);
      });
      await flushMicrotasks();
      expect(container.textContent).toContain('Nội dung cấp 5');

      await act(async () => {
        root.unmount();
      });
    });
  });
});

describe('NotebookWikiShareDialog (#10692)', () => {
  const sampleLink: NotebookShareLinkItem = {
    id: '01950000-0000-7000-8000-000000000501',
    notebookId: '01950000-0000-7000-8000-000000000100',
    requireOtp: true,
    allowedEmails: ['client@example.com', 'ops@example.com'],
    expiresAt: '2027-06-01T00:00:00.000Z',
    revokedAt: null,
    createdBy: '01950000-0000-7000-8000-000000000011',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    active: true,
  };

  it('refuses private notebooks and mounts advisorSlot on shared org notebooks', () => {
    const privateHtml = renderWithProviders(
      'en',
      <NotebookWikiShareDialog
        open
        onOpenChange={() => undefined}
        slug="acme"
        notebookId="01950000-0000-7000-8000-000000000100"
        notebookName="Private Notes"
        notebookVisibility="private"
      />,
    );
    expect(privateHtml).toContain('data-testid="notebook-wiki-share-private-blocked"');
    expect(privateHtml).not.toContain('data-testid="notebook-wiki-share-create-btn"');

    const sharedHtml = renderWithProviders(
      'en',
      <NotebookWikiShareDialog
        open
        onOpenChange={() => undefined}
        slug="acme"
        notebookId="01950000-0000-7000-8000-000000000100"
        notebookName="Company Handbook"
        notebookVisibility="org"
        linksOverride={[sampleLink]}
        advisorSlot={<div data-testid="wave34d-s3-slot">Freshness Slot</div>}
      />,
    );
    expect(sharedHtml).toContain('data-testid="notebook-wiki-share-create-btn"');
    expect(sharedHtml).toContain('data-testid="notebook-wiki-share-advisor-slot"');
    expect(sharedHtml).toContain('data-testid="wave34d-s3-slot"');
    expect(sharedHtml).toContain(`data-testid="notebook-wiki-share-revoke-${sampleLink.id}"`);
  });
});

describe('PortalWikiGuideCard (#10692)', () => {
  it('renders collapsible guide with Auto-ToC and ignores unsafe publicWikiUrl values', () => {
    const safeHtml = renderWithProviders(
      'vi',
      <PortalWikiGuideCard
        wikiGuide={makePortalWikiGuide()}
        publicWikiUrl={`/-/wiki#${VALID_TOKEN}`}
      />,
    );
    expect(safeHtml).toContain('data-testid="client-portal-wiki-guide-section"');
    expect(safeHtml).toContain('Client Onboarding Guide');
    expect(safeHtml).toContain('Bắt đầu triển khai');
    expect(safeHtml).toContain(`/-/wiki#${VALID_TOKEN}`);
    expect(safeHtml).not.toContain('/acme/notes');

    const unsafeHtml = renderWithProviders(
      'vi',
      <PortalWikiGuideCard
        wikiGuide={makePortalWikiGuide()}
        publicWikiUrl="/acme/notes/internal"
      />,
    );
    expect(unsafeHtml).not.toContain('/acme/notes/internal');
  });
});

describe('SopOnboardingPacksPanel & MyOnboardingSopCard (#10692)', () => {
  const sampleSopNote: NoteSummary = {
    id: '01950000-0000-7000-8000-000000000401',
    authorUserId: '01950000-0000-7000-8000-000000000011',
    mine: true,
    title: 'Refund Approval SOP',
    tags: [],
    visibility: 'org',
    editableByOrg: true,
    pinned: false,
    archivedAt: null,
    deletedAt: null,
    notebookId: null,
    parentNoteId: null,
    docKind: 'sop',
    sopStatus: 'active',
    reviewDueOn: '2027-06-01',
    verifiedAt: '2026-12-01T00:00:00.000Z',
    verifiedBy: null,
    revision: 2,
    updatedAt: '2026-12-18T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    tainted: false,
  };

  const samplePack: SopOnboardingPackSummary = {
    id: '01950000-0000-7000-8000-000000000302',
    title: 'Sales Week 1 Onboarding',
    description: 'Essential operating procedures.',
    roleLabel: 'Sales',
    active: true,
    itemCount: 1,
    requiredItemCount: 1,
    assigneeCount: 1,
    items: [
      {
        id: '01950000-0000-7000-8000-000000000399',
        noteId: sampleSopNote.id,
        title: sampleSopNote.title,
        revision: 2,
        sopStatus: 'active',
        position: 0,
        required: true,
      },
    ],
    createdBy: '01950000-0000-7000-8000-000000000011',
    updatedBy: '01950000-0000-7000-8000-000000000011',
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
  };

  const sampleProgress: SopOnboardingPackProgress = {
    pack: samplePack,
    assignees: [
      {
        assignmentId: '01950000-0000-7000-8000-000000000301',
        assigneeUserId: '01950000-0000-7000-8000-000000000022',
        assigneeName: 'Lan Tran',
        dueOn: '2026-12-31',
        assignedAt: '2026-12-18T00:00:00.000Z',
        totalItems: 1,
        requiredItems: 1,
        acknowledgedCount: 0,
        requiredAcknowledgedCount: 0,
        outdatedCount: 1,
        pendingCount: 0,
        completed: false,
        items: [
          {
            noteId: sampleSopNote.id,
            title: sampleSopNote.title,
            position: 0,
            required: true,
            currentRevision: 2,
            acknowledgedRevision: 1,
            acknowledgedAt: '2026-12-10T00:00:00.000Z',
            status: 'outdated',
          },
        ],
      },
    ],
  };

  it('mounts advisorSlot, manager controls for owners, and read-only notice for members', () => {
    const ownerHtml = renderWithProviders(
      'en',
      <SopOnboardingPacksPanel
        slug="acme"
        role="owner"
        activeOrgSops={[sampleSopNote]}
        packsOverride={[samplePack]}
        progressOverride={sampleProgress}
        membersOverride={[
          {
            userId: '01950000-0000-7000-8000-000000000022',
            email: 'lan@example.com',
            displayName: 'Lan Tran',
            role: 'member',
          },
        ]}
        advisorSlot={<span data-testid="s3-freshness-slot">Audit</span>}
      />,
    );
    expect(ownerHtml).toContain('data-testid="sop-onboarding-advisor-slot"');
    expect(ownerHtml).toContain('data-testid="s3-freshness-slot"');
    expect(ownerHtml).toContain('data-testid="sop-packs-create-btn"');
    expect(ownerHtml).toContain('data-testid="sop-pack-assign-form"');
    expect(ownerHtml).toContain('Lan Tran');

    const memberHtml = renderWithProviders(
      'en',
      <SopOnboardingPacksPanel
        slug="acme"
        role="member"
        activeOrgSops={[sampleSopNote]}
        packsOverride={[samplePack]}
        progressOverride={sampleProgress}
      />,
    );
    expect(memberHtml).toContain('data-testid="sop-onboarding-manager-hint"');
    expect(memberHtml).not.toContain('data-testid="sop-packs-create-btn"');
    expect(memberHtml).not.toContain('data-testid="sop-pack-assign-form"');
  });

  it('counts pending and outdated items and hides MyOnboardingSopCard when all items are acknowledged', () => {
    const pack = makePendingPack();
    expect(countPendingOnboardingSopItems([pack])).toEqual({
      pendingCount: 1,
      outdatedCount: 1,
      totalCount: 2,
    });

    const compactHtml = renderWithProviders(
      'vi',
      <MyOnboardingSopCard slug="acme" role="member" variant="compact" packsOverride={[pack]} />,
    );
    expect(compactHtml).toContain('data-testid="my-onboarding-sop-card-compact"');
    expect(compactHtml).toContain('Refund Approval SOP');

    const donePack: SopOnboardingMyPendingPack = {
      ...pack,
      acknowledgedCount: 2,
      requiredAcknowledgedCount: 2,
      outdatedCount: 0,
      pendingCount: 0,
      completed: true,
      items: pack.items.map((item) => ({
        ...item,
        acknowledgedRevision: item.currentRevision,
        status: 'acknowledged' as const,
      })),
    };
    const doneHtml = renderWithProviders(
      'en',
      <MyOnboardingSopCard slug="acme" role="member" packsOverride={[donePack]} />,
    );
    expect(doneHtml).toBe('');
  });

  describe('interactive 1-click SOP acknowledgement', () => {
    const domHarness = createScopedDomHarness();
    let clients: QueryClient[] = [];

    beforeEach(() => {
      clients = [];
      notifyManager.setScheduler(queueMicrotask);
    });

    afterEach(async () => {
      for (const qc of clients) qc.clear();
      notifyManager.setScheduler(defaultScheduler);
      await domHarness.teardownScopedDom();
    });

    it('invokes notes.sop.acknowledge on 1-click and updates pending item live', async () => {
      const container = domHarness.installScopedDom();
      const root = createRoot(container as unknown as Element);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      clients.push(qc);
      const ackSpy = vi.fn(async () => undefined);
      const pack = makePendingPack();

      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <IntlProvider locale="en" timeZone={DEFAULT_TIME_ZONE} messages={catalog('en')}>
              <MyOnboardingSopCard
                slug="acme"
                role="member"
                packsOverride={[pack]}
                onAcknowledgeOverride={ackSpy}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushMicrotasks();

      const ackBtn = findByTestId(container, `onboarding-sop-ack-${pack.items[0]!.noteId}`);
      expect(ackBtn).toBeDefined();
      await act(async () => {
        clickNode(ackBtn!);
      });
      await flushMicrotasks();

      expect(ackSpy).toHaveBeenCalledWith({
        noteId: pack.items[0]!.noteId,
        revision: 2,
      });
      expect(findByTestId(container, `my-onboarding-item-${pack.items[0]!.noteId}`)).toBeUndefined();
      expect(findByTestId(container, `my-onboarding-item-${pack.items[1]!.noteId}`)).toBeDefined();

      await act(async () => {
        root.unmount();
      });
    });
  });
});

describe('Wave 34D Slice 2 i18n copy & guardrails (#10692)', () => {
  it('fixes SOP_ONBOARDING_PACKS_LIMIT copy to 100 in both EN and VI', () => {
    expect(en.kernelErrors.codes.SOP_ONBOARDING_PACKS_LIMIT).toContain('100');
    expect(en.kernelErrors.codes.SOP_ONBOARDING_PACKS_LIMIT).not.toContain('50');
    expect(viMessages.kernelErrors.codes.SOP_ONBOARDING_PACKS_LIMIT).toContain('100');
    expect(viMessages.kernelErrors.codes.SOP_ONBOARDING_PACKS_LIMIT).not.toContain('50');
  });

  it('keeps EN/VI keys in parity with zero em/en dashes and zero hardcoded coworker names', () => {
    const namespaces: Array<[Record<string, string>, Record<string, string>]> = [
      [en.publicWiki, viMessages.publicWiki],
      [en.notes.wikiShare, viMessages.notes.wikiShare],
      [en.notes.onboardingPacks, viMessages.notes.onboardingPacks],
    ];
    for (const [enNs, viNs] of namespaces) {
      expect(Object.keys(enNs).sort()).toEqual(Object.keys(viNs).sort());
      for (const value of [...Object.values(enNs), ...Object.values(viNs)]) {
        expect(value).not.toMatch(/[—–]/);
        expect(value).not.toMatch(/\b(?:Vy|Ly|Uy|Dy|My|Ty)\b/);
      }
    }
  });
});
