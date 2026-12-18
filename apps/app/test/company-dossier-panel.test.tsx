// SPDX-License-Identifier: AGPL-3.0-only
// SSR and mounted DOM tests for CompanyDossierPanel (#9552 Slice 2b, #9689) in Vietnamese and English.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrmCompanyDossier } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PARTY_ID = '00000000-0000-4000-8000-000000000010';
const DOSSIER_ID = '00000000-0000-4000-8000-000000000020';

function makeDossier(overrides: Partial<CrmCompanyDossier> = {}): CrmCompanyDossier {
  return {
    id: DOSSIER_ID,
    partyId: PARTY_ID,
    dealId: null,
    sourceFileId: null,
    sourceFilename: 'acme-partner-profile-2026.pptx',
    status: 'ready',
    deckClaims: {
      source: 'deterministic',
      pagesRead: 6,
      totalPages: 6,
      truncated: false,
      detectedCompanyName: 'Cong ty Co phan Acme Viet Nam',
      claims: [
        {
          page: 1,
          topic: 'company',
          quote: 'Nha cung cap giai phap kho van tai TP. HCM',
          basis: 'self_reported',
          needsVerification: false,
        },
        {
          page: 4,
          topic: 'traction',
          quote: 'Hon 250 doanh nghiep SME dang su dung he thong',
          basis: 'self_reported',
          needsVerification: true,
        },
      ],
      identifiers: {
        taxCodes: [{ value: '0312345678', kind: 'enterprise', page: 1 }],
        websites: [{ url: 'https://acme.example.vn', host: 'acme.example.vn', page: 1 }],
      },
    },
    publicVerified: {
      mst: {
        status: 'verified',
        taxCode: '0312345678',
        legalName: 'CONG TY CO PHAN ACME VIET NAM',
        address: '123 Le Loi, Quan 1, TP. Ho Chi Minh',
        operatingStatus: 'Dang hoat dong',
        riskLevel: 'ok',
        source: 'vietqr',
        checkedAt: '2026-12-17T08:00:00.000Z',
      },
      website: {
        status: 'reachable',
        normalizedUrl: 'https://acme.example.vn/',
        domain: 'acme.example.vn',
        httpStatus: 200,
        title: 'Acme Viet Nam - Kho van',
        siteName: 'Acme Viet Nam',
        description: 'Giai phap kho van thong minh cho doanh nghiep',
        logoUrl: null,
        probedAt: '2026-12-17T08:00:02.000Z',
      },
      mcpResearch: [
        {
          id: '00000000-0000-4000-8000-000000000031',
          category: 'corporate_structure',
          title: 'Dang ky doanh nghiep',
          summary: 'Cong bo tren cong thong tin doanh nghiep: hoat dong tu 2019.',
          sourceUrl: 'https://dichvuthongtin.dkkd.gov.vn/inf/default.aspx',
          sourceName: 'Cong thong tin quoc gia',
          publishedOn: '2026-12-17',
          attachedAt: '2026-12-17T08:05:00.000Z',
          actorOrigin: 'mcp',
          grantId: '00000000-0000-4000-8000-000000000099',
          tainted: true,
        },
        {
          id: '00000000-0000-4000-8000-000000000032',
          category: 'other',
          title: 'Unsafe link check',
          summary: 'Unsafe link must never render as anchor',
          sourceUrl: 'javascript:alert(1)',
          sourceName: 'Bad Link',
          publishedOn: null,
          attachedAt: '2026-12-17T08:06:00.000Z',
          actorOrigin: 'mcp',
          grantId: '00000000-0000-4000-8000-000000000099',
          tainted: true,
        },
      ],
    },
    unverifiedAndQuestions: {
      gaps: [
        {
          code: 'revenue_unverified',
          topic: 'revenue',
          reason: 'Doanh nghiep chua niem yet khong co bao cao tai chinh cong khai.',
        },
      ],
      questions: [
        {
          topic: 'revenue',
          text: 'Quy mo doanh thu va nang luc giao hang hien tai cua quy cong ty nhu the nao?',
        },
      ],
      smeDisclosure:
        'Doanh nghiep SME chua niem yet tai Viet Nam thuong khong cong bo doanh thu va co cau co dong.',
    },
    createdByUserId: '00000000-0000-4000-8000-000000000001',
    createdAt: '2026-12-17T08:00:05.000Z',
    updatedAt: '2026-12-17T08:05:00.000Z',
    ...overrides,
  };
}

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  dossiers: [] as CrmCompanyDossier[],
  uploadCalls: [] as Array<{ filename: string; requestExternalResearch: boolean }>,
  nextUploaded: null as CrmCompanyDossier | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => ({ items: [...testState.dossiers] }),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationFn: async () => ({}),
            ...opts,
          });
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/company-dossier-upload.ts', () => ({
  uploadCompanyDossier: async (
    file: File,
    opts?: { requestExternalResearch?: boolean },
  ) => {
    testState.uploadCalls.push({
      filename: file.name,
      requestExternalResearch: Boolean(opts?.requestExternalResearch),
    });
    const created = testState.nextUploaded ?? makeDossier();
    if (!testState.dossiers.some((d) => d.id === created.id)) {
      testState.dossiers = [created, ...testState.dossiers];
    }
    return created;
  },
}));

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 tracks events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { CompanyDossierPanel } = await import('../src/components/company-dossier-panel.tsx');

function renderPanel(props: {
  locale?: 'vi' | 'en';
  canEdit?: boolean;
  dossiers?: CrmCompanyDossier[];
  partyId?: string;
}) {
  const locale = props.locale ?? 'vi';
  setActiveLocale(locale);
  const partyId = props.partyId ?? PARTY_ID;
  testState.queryClient.setQueryData(['crm', 'dossier', 'list', { partyId, limit: 10 }], {
    items: props.dossiers ?? [makeDossier()],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>
        <CompanyDossierPanel partyId={partyId} canEdit={props.canEdit ?? true} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('CompanyDossierPanel (#9552 Slice 2b)', () => {
  beforeEach(() => {
    testState.queryClient.clear();
  });

  afterEach(() => {
    setActiveLocale('vi');
  });

  it('renders 3-column verifiable dossier in Vietnamese with page citations, MST/Website/MCP blocks, and 1-click apply', () => {
    const html = renderPanel({ locale: 'vi', canEdit: true });
    expect(html).toContain('data-testid="company-dossier-panel"');
    expect(html).toContain('data-testid="dossier-col-claims"');
    expect(html).toContain('data-testid="dossier-col-verified"');
    expect(html).toContain('data-testid="dossier-col-gaps"');
    // Column 1: Deck claims & page citations
    expect(html).toContain('Trang 1');
    expect(html).toContain('Trang 4');
    expect(html).toContain('Hon 250 doanh nghiep SME dang su dung he thong');
    // Column 2: MST, Website, and MCP cited research (only https:// links rendered as anchors)
    expect(html).toContain('CONG TY CO PHAN ACME VIET NAM');
    expect(html).toContain('0312345678');
    expect(html).toContain('https://acme.example.vn/');
    expect(html).toContain('https://dichvuthongtin.dkkd.gov.vn/inf/default.aspx');
    expect(html).not.toContain('href="javascript:');
    // Column 3: Unverified gaps & suggested meeting questions
    expect(html).toContain('data-testid="dossier-sme-disclosure"');
    expect(html).toContain('Quy mo doanh thu va nang luc giao hang hien tai cua quy cong ty nhu the nao?');
    // Editor controls present; no coworker chatbot buttons
    expect(html).toContain('data-testid="dossier-dropzone"');
    expect(html).toContain('data-testid="dossier-apply-btn"');
    expect(html).toContain('data-testid="dossier-request-research-btn"');
    expect(html).not.toContain('Hỏi Dy');
    expect(html).not.toContain('Hoi Dy');
  });

  it('renders in English and hides upload/apply/MCP controls for read-only viewers', () => {
    const html = renderPanel({ locale: 'en', canEdit: false });
    expect(html).toContain('data-testid="company-dossier-panel"');
    expect(html).toContain('1. Deck Claims');
    expect(html).toContain('2. Publicly Verified');
    expect(html).toContain('3. Unverified &amp; Questions');
    expect(html).toContain('Page 1');
    expect(html).toContain('Page 4');
    expect(html).not.toContain('data-testid="dossier-dropzone"');
    expect(html).not.toContain('data-testid="dossier-apply-btn"');
    expect(html).not.toContain('data-testid="dossier-request-research-btn"');
  });

  it('shows empty state when no dossier has been analyzed yet', () => {
    const html = renderPanel({ locale: 'vi', canEdit: true, dossiers: [] });
    expect(html).toContain('data-testid="company-dossier-panel"');
    expect(html).toContain('data-testid="dossier-empty"');
    expect(html).not.toContain('data-testid="dossier-col-claims"');
    expect(html).toContain('data-testid="dossier-dropzone"');
  });
});

function toggleCheckboxByTestId(root: FakeDomNode, testId: string, checked: boolean): FakeDomNode {
  const cb = root.querySelector(`[data-testid="${testId}"]`);
  if (!cb) throw new Error(`Checkbox ${testId} not found`);
  const input = cb.parentNode?.querySelectorAll('input').find((el) => el.type === 'checkbox');
  if (!input) throw new Error(`Hidden checkbox input for ${testId} not found`);
  input.checked = checked;
  input.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  return cb;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('CompanyDossierPanel mounted DOM behavior (#9689)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.dossiers = [];
    testState.uploadCalls = [];
    testState.nextUploaded = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mountPanel(dossiers: CrmCompanyDossier[]): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    testState.dossiers = [...dossiers];
    testState.queryClient.setQueryData(['crm', 'dossier', 'list', { partyId: PARTY_ID, limit: 10 }], {
      items: [...dossiers],
    });
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <CompanyDossierPanel partyId={PARTY_ID} canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  function currentRefetchInterval(): number | false {
    const query = testState.queryClient
      .getQueryCache()
      .find({ queryKey: ['crm', 'dossier', 'list', { partyId: PARTY_ID, limit: 10 }], exact: true });
    const observer = query?.observers[0];
    const opt = observer?.options.refetchInterval;
    if (typeof opt === 'function') {
      return opt(query as never) ?? false;
    }
    return opt ?? false;
  }

  it('starts 60s research polling after upload when external research checkbox is checked, and stays idle when unchecked', async () => {
    let fakeNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);

    const created1 = makeDossier({
      id: '00000000-0000-4000-8000-000000000021',
      sourceFilename: 'pitch-no-mcp.pptx',
    });
    testState.nextUploaded = created1;

    const container = await mountPanel([]);
    expect(currentRefetchInterval()).toBe(false);

    // 1. Upload WITHOUT checking requestMcpOnUpload: polling remains disabled.
    const dropzone = container.querySelector('[data-testid="dossier-dropzone"]')!;
    await act(async () => {
      dropzone.dispatchEvent({
        type: 'drop',
        bubbles: true,
        cancelable: true,
        dataTransfer: { files: [{ name: 'pitch-no-mcp.pptx' }] },
      });
    });
    await waitUntil(
      () =>
        testState.uploadCalls.length === 1 &&
        container.textContent.includes('pitch-no-mcp.pptx') &&
        !container.querySelector('[data-testid="dossier-upload-btn"]')?.disabled,
      'first upload without MCP settles',
    );
    expect(testState.uploadCalls[0]).toEqual({
      filename: 'pitch-no-mcp.pptx',
      requestExternalResearch: false,
    });
    expect(currentRefetchInterval()).toBe(false);

    // 2. Check requestMcpOnUpload and upload: 60s research polling timer starts immediately.
    const created2 = makeDossier({
      id: '00000000-0000-4000-8000-000000000022',
      sourceFilename: 'pitch-with-mcp.pptx',
    });
    testState.nextUploaded = created2;

    await act(async () => {
      toggleCheckboxByTestId(container, 'dossier-mcp-checkbox', true);
    });
    expect(container.querySelector('[data-testid="dossier-mcp-checkbox"]')?.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      dropzone.dispatchEvent({
        type: 'drop',
        bubbles: true,
        cancelable: true,
        dataTransfer: { files: [{ name: 'pitch-with-mcp.pptx' }] },
      });
    });
    await waitUntil(
      () => testState.uploadCalls.length === 2 && currentRefetchInterval() === 10_000,
      'upload with MCP starts 60s polling',
    );
    expect(testState.uploadCalls[1]).toEqual({
      filename: 'pitch-with-mcp.pptx',
      requestExternalResearch: true,
    });
    fakeNow += 59_000;
    expect(currentRefetchInterval()).toBe(10_000);
    fakeNow += 2_000;
    expect(currentRefetchInterval()).toBe(false);
  });

  it('resets confirmOverwriteVerified and selectedFields when switching between history dossiers', async () => {
    const dossierA = makeDossier({
      id: '00000000-0000-4000-8000-000000000023',
      sourceFilename: 'deck-v1.pptx',
    });
    const dossierB = makeDossier({
      id: '00000000-0000-4000-8000-000000000024',
      sourceFilename: 'deck-v2.pptx',
    });

    const container = await mountPanel([dossierA, dossierB]);

    // Default state on dossierA: all fields checked, overwrite unchecked.
    expect(container.querySelector('[data-testid="dossier-field-tax_code"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-testid="dossier-field-website"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-testid="dossier-overwrite-checkbox"]')?.getAttribute('aria-checked')).toBe('false');

    // Uncheck tax_code and check confirmOverwriteVerified on dossierA.
    await act(async () => {
      toggleCheckboxByTestId(container, 'dossier-field-tax_code', false);
      toggleCheckboxByTestId(container, 'dossier-overwrite-checkbox', true);
    });
    expect(container.querySelector('[data-testid="dossier-field-tax_code"]')?.getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('[data-testid="dossier-overwrite-checkbox"]')?.getAttribute('aria-checked')).toBe('true');

    // Switch to dossierB via history button: both selectedFields and confirmOverwriteVerified reset cleanly.
    const historyBtnB = container.querySelector(`[data-testid="dossier-history-${dossierB.id}"]`)!;
    await act(async () => {
      clickNode(historyBtnB);
    });
    expect(container.querySelector('[data-testid="dossier-field-tax_code"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-testid="dossier-field-website"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-testid="dossier-field-address"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-testid="dossier-overwrite-checkbox"]')?.getAttribute('aria-checked')).toBe('false');
  });
});
