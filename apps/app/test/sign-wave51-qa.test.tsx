// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, XSS and confidential-doc guards, org/user scope &
// token-leakage fencing, bilingual VI/EN i18n parity (<=140-char copy ratchet), 375px mobile
// >=44px touch-target / wrapping / a11y, and 100% AI-off QA suite for eSign Wave 51A-51D
// (Wave 52F, Slice 183, #12965).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { act, createElement as h, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type {
  CounterpartyHistoryCurrentEnvelope,
  CounterpartyHistoryEnvelopeCandidate,
} from '../src/features/sign/counterparty-history.ts';
import type { TemplateLibraryInsightInput } from '../src/features/sign/template-library-insights.ts';
import type { PublicSignField, SignEnvelopeSummary } from '../src/lib/sign-api.ts';
import type { CeremonyDraftRecord } from '../src/lib/sign-ceremony-draft.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
    open ? h('div', { 'data-mock': 'sheet' }, children) : null,
  SheetContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    h(
      'div',
      {
        'data-mock': 'sheet-content',
        'data-testid': rest['data-testid'],
        className: typeof rest.className === 'string' ? rest.className : undefined,
      },
      children,
    ),
  SheetHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
  SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
    h('h2', { className }, children),
  SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
    h('p', { className }, children),
  SheetBody: ({ children, className }: { children?: ReactNode; className?: string }) =>
    h('div', { 'data-mock': 'sheet-body', className }, children),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    className,
    params,
    'data-testid': testId,
    onClick,
  }: {
    children?: ReactNode;
    className?: string;
    params?: { slug?: string; id?: string };
    'data-testid'?: string;
    onClick?: () => void;
  }) =>
    h(
      'a',
      {
        href: params?.slug && params?.id ? `/${params.slug}/sign/envelopes/${params.id}` : '#envelope',
        className,
        'data-testid': testId,
        onClick,
      },
      children,
    ),
}));

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  getCurrentOrg: () => 'demo-org',
  orpc: {},
}));

vi.mock('../src/lib/toast.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/toast.ts')>()),
  toast: vi.fn(() => 0),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');

const { QuarterlyPackPreviewCard } = await import(
  '../src/components/sign/quarterly-pack-preview.tsx'
);
const {
  buildQuarterlyPackIndexHtml,
  buildQuarterlyPackSummary,
  escapeQuarterlyPackHtml,
  extractCounterpartyMstFromSigners,
  fetchQuarterEnvelopeMsts,
  formatQuarterlyPackMoney,
  getCurrentVietnamQuarter,
  getQuarterlyPackDateRange,
  quarterlyPackHtmlFilename,
  resolveQuarterFromRegisterPeriod,
} = await import('../src/features/sign/quarterly-pack-index.ts');

const { CeremonyDraftResumeBanner } = await import(
  '../src/components/sign/ceremony-draft-resume-banner.tsx'
);
const {
  CEREMONY_SESSION_DRAFT_STORAGE_PREFIX,
  CEREMONY_SESSION_DRAFT_TTL_MS,
  applyCeremonySessionDraft,
  clearCeremonySessionDraft,
  deriveCeremonySessionDraftKey,
  isCeremonyFieldAutosavable,
  isCeremonySessionDraftAllowed,
  loadCeremonySessionDraft,
  resolveCeremonyDraftResumePlan,
  sanitizeCeremonySessionDraftAnswers,
  saveCeremonySessionDraft,
} = await import('../src/features/sign/ceremony-draft-autosave.ts');

const { TemplateLibraryInsightsStrip } = await import(
  '../src/components/sign/template-library-insights-strip.tsx'
);
const {
  analyzeTemplateLibraryInsights,
  computeIctDaysSinceUpdate,
  filterTemplatesByInsight,
} = await import('../src/features/sign/template-library-insights.ts');

const { CounterpartyHistoryDrawer } = await import(
  '../src/components/sign/counterparty-history-drawer.tsx'
);
const {
  buildCounterpartyHistory,
  extractCounterpartyIdentities,
  filterCounterpartyHistoryItems,
  formatCounterpartyCurrencyTotals,
  normalizeCounterpartyEmail,
} = await import('../src/features/sign/counterparty-history.ts');

await bootstrapDom.teardownScopedDom();

const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const NOW_MS = Date.parse('2026-12-25T05:00:00.000Z'); // 12:00 ICT on 25/12/2026
const XSS = '<script>alert(1)</script>';
const LONG_TITLE = `SuperLongUnbrokenContractTitle2026SuperLongUnbrokenContractTitle2026 ${XSS}`;
const LONG_EMAIL = 'superlongcounterpartyaccounting2026@example.com';
const SAMPLE_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';

// Compute checksum-valid synthetic MSTs dynamically so no literal checksum-valid MST appears in source.
function makeValidMst(prefix9: string): string {
  return `${prefix9}${String(enterpriseCheckDigit(prefix9))}`;
}

const ORG_MST = makeValidMst('990000001');
const COUNTERPARTY_MST = makeValidMst('990000002');
const COUNTERPARTY_BRANCH_MST = `${COUNTERPARTY_MST}-001`;
const OTHER_MST = makeValidMst('990000003');

function renderLocaleStrict(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const intlErrors: string[] = [];
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const html = renderToStaticMarkup(
    h(
      QueryClientProvider,
      { client: qc },
      h(IntlProvider, {
        locale,
        messages: catalog(locale),
        timeZone: 'Asia/Ho_Chi_Minh',
        onError: (err) => {
          intlErrors.push(err.message);
        },
        children: element,
      }),
    ),
  );
  expect(intlErrors, `Unexpected use-intl errors in locale=${locale}`).toEqual([]);
  return html;
}

function openingTag(html: string, testId: string): string {
  const tag = (html.match(/<[a-z][^>]*>/g) ?? []).find((candidate) =>
    candidate.includes(`data-testid="${testId}"`),
  );
  if (!tag) throw new Error(`Element not rendered: ${testId}`);
  return tag;
}

function readNestedRecord(root: unknown, dotPath: string): Record<string, unknown> {
  let cursor: unknown = root;
  for (const segment of dotPath.split('.')) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) {
      throw new Error(`Missing i18n subtree path: ${dotPath} (stopped at ${segment})`);
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  if (!cursor || typeof cursor !== 'object') {
    throw new Error(`Expected object at i18n subtree path: ${dotPath}`);
  }
  return cursor as Record<string, unknown>;
}

function flattenLeaves(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [key, val] of Object.entries(obj)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      Object.assign(out, flattenLeaves(val as Record<string, unknown>, nextKey));
    } else if (typeof val === 'string') {
      out[nextKey] = val;
    } else {
      throw new Error(`Unexpected non-string i18n leaf at ${nextKey}`);
    }
  }
  return out;
}

function extractIcuPlaceholders(message: string): string[] {
  const matches = [...message.matchAll(/\{\s*([a-zA-Z0-9_]+)\s*(?=[},])/g)].map((m) => m[1] ?? '');
  return [...new Set(matches)].sort();
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function makeEnvelopeSummary(overrides: Partial<SignEnvelopeSummary> = {}): SignEnvelopeSummary {
  return {
    id: 'env-q4-1',
    title: 'Hợp đồng cung cấp dịch vụ quý 4/2026',
    status: 'completed',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: 'file-source-1',
    inspectStatus: 'passed',
    sealStatus: 'sealed',
    pageCount: 4,
    version: 1,
    createdBy: 'user-1',
    routingMode: 'parallel',
    folderId: null,
    folderName: null,
    certificateCode: 'LUDY-2026-0401',
    createdAt: '2026-10-10T02:00:00.000Z',
    updatedAt: '2026-10-15T04:00:00.000Z',
    sentAt: '2026-10-10T03:00:00.000Z',
    completedAt: '2026-10-15T04:00:00.000Z',
    voidedAt: null,
    expiredAt: null,
    expiresAt: null,
    signerSummary: {
      total: 2,
      signed: 2,
      waitingForMe: false,
    },
    recipients: [
      { displayName: 'Công ty Cổ phần Đối Tác A', initials: 'DT', signerRole: 'signer', status: 'signed' },
    ],
    ...overrides,
  };
}

function makePublicField(overrides: Partial<PublicSignField> & Pick<PublicSignField, 'id' | 'fieldType'>): PublicSignField {
  return {
    documentId: 'doc-1',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    wNorm: 0.25,
    hNorm: 0.06,
    label: 'Trường nhập liệu',
    required: true,
    fieldKey: null,
    fontSizePt: null,
    options: null,
    condition: null,
    formula: null,
    validation: null,
    ...overrides,
  };
}

function makeTemplateInsightInput(
  overrides: Partial<TemplateLibraryInsightInput> & Pick<TemplateLibraryInsightInput, 'id' | 'title'>,
): TemplateLibraryInsightInput {
  return {
    status: 'active',
    inspectStatus: 'passed',
    roleCount: 2,
    nonCcRoleCount: 2,
    signerRoleCount: 2,
    signerRolesWithoutSignature: 0,
    fieldCount: 4,
    directLink: { enabled: true, usesCount: 0 },
    createdAt: '2026-10-01T02:00:00.000Z',
    updatedAt: '2026-12-20T02:00:00.000Z',
    ...overrides,
  };
}

const domHarness = createScopedDomHarness();

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

function mount(element: ReactElement, locale: 'vi' | 'en' = 'vi') {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const render = (next: ReactElement) => {
    act(() => {
      root.render(
        h(
          QueryClientProvider,
          { client: qc },
          h(IntlProvider, {
            locale,
            messages: catalog(locale),
            timeZone: 'Asia/Ho_Chi_Minh',
            children: next,
          }),
        ),
      );
    });
  };
  render(element);
  const find = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
  const click = async (testId: string) => {
    const node = find(testId);
    expect(node, `Missing ${testId}`).not.toBeNull();
    await act(async () => {
      node?.focus();
      node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
  };
  return { body, render, find, click };
}

describe('Wave 52F QA (1): Quarterly Accountant Pack Preview & Printable A4 Index (51A, #12914) (#12965)', () => {
  it('computes ICT quarters, Decimal currency totals, MST/HR guards, and XSS-escaped A4 HTML', () => {
    expect(getCurrentVietnamQuarter(new Date(NOW_MS))).toEqual({ year: 2026, quarter: 4 });
    expect(resolveQuarterFromRegisterPeriod({ mode: 'month', year: 2026, month: 11, quarter: 1 })).toEqual({
      year: 2026,
      quarter: 4,
    });
    expect(getQuarterlyPackDateRange(2026, 4, 'vi')).toMatchObject({
      key: '2026-Q4',
      dateFrom: '2026-10-01',
      dateTo: '2026-12-31',
      label: 'Quý 4/2026',
    });

    // Phone numbers in roleLabel/title must never match as MST; own org MST must be skipped.
    expect(
      extractCounterpartyMstFromSigners(
        [
          { roleLabel: `Bên A (MST ${ORG_MST})`, signerRole: 'signer' },
          { roleLabel: 'Giám đốc 0901234567', signerRole: 'signer' },
          { roleLabel: `Bên B (MST ${COUNTERPARTY_BRANCH_MST})`, signerRole: 'signer' },
        ],
        ORG_MST,
      ),
    ).toBe(COUNTERPARTY_BRANCH_MST);

    const envelopes: SignEnvelopeSummary[] = [
      makeEnvelopeSummary({
        id: 'env-vnd-1',
        title: `Hợp đồng tư vấn ${XSS}`,
        completedAt: '2026-10-15T04:00:00.000Z',
      }),
      makeEnvelopeSummary({
        id: 'env-vnd-2',
        title: 'Hợp đồng thiết kế 0901234567',
        completedAt: '2026-11-20T04:00:00.000Z',
      }),
      makeEnvelopeSummary({
        id: 'env-usd-1',
        title: 'Master Software License',
        completedAt: '2026-12-01T04:00:00.000Z',
      }),
      makeEnvelopeSummary({
        id: 'env-hr-secret',
        title: 'HĐLĐ Lương Bí Mật',
        sourceKind: 'hr_contract',
        completedAt: '2026-11-05T04:00:00.000Z',
      }),
      makeEnvelopeSummary({
        id: 'env-q3-out',
        title: 'Hợp đồng quý 3',
        completedAt: '2026-09-30T16:59:59.000Z', // 23:59:59 ICT on 30/09/2026
      }),
    ];

    const summary = buildQuarterlyPackSummary({
      envelopes,
      year: 2026,
      quarter: 4,
      locale: 'vi',
      orgTaxCode: ORG_MST,
      mstByEnvelopeId: {
        'env-vnd-1': COUNTERPARTY_MST,
        'env-vnd-2': null,
        'env-usd-1': null,
      },
      uncheckedMstIds: ['env-usd-1'],
      valueByEnvelopeId: {
        'env-vnd-1': { contractValue: '100000000.10', currency: 'VND' },
        'env-vnd-2': { contractValue: '250000000.20', currency: 'VND' },
        'env-usd-1': { contractValue: '12500.55', currency: 'USD' },
        'env-hr-secret': { contractValue: '999999999', currency: 'VND' },
      },
      hashMap: {
        'env-vnd-1': { sha256: SAMPLE_SHA, hashKind: 'sealed', status: 'verified', verified: true },
      },
    });

    expect(summary.totalDocuments).toBe(3);
    expect(summary.excludedHrCount).toBe(1);
    expect(summary.verifiedHashCount).toBe(1);
    expect(summary.missingMstCount).toBe(1);
    expect(summary.uncheckedMstCount).toBe(1);
    expect(summary.currencyTotals).toEqual([
      {
        currency: 'VND',
        total: '350000000.3',
        formatted: formatQuarterlyPackMoney('350000000.3', 'VND', 'vi'),
        documentCount: 2,
      },
      {
        currency: 'USD',
        total: '12500.55',
        formatted: formatQuarterlyPackMoney('12500.55', 'USD', 'vi'),
        documentCount: 1,
      },
    ]);

    // When orgTaxCodeUnknown is true, never mark counterparty MSTs as confirmed.
    const unknownOrgSummary = buildQuarterlyPackSummary({
      envelopes: [envelopes[0]!],
      year: 2026,
      quarter: 4,
      locale: 'vi',
      orgTaxCodeUnknown: true,
      mstByEnvelopeId: { 'env-vnd-1': COUNTERPARTY_MST },
    });
    expect(unknownOrgSummary.orgTaxCodeUnknown).toBe(true);
    expect(unknownOrgSummary.uncheckedMstCount).toBe(1);
    expect(unknownOrgSummary.rows[0]?.mst).toBeNull();

    expect(escapeQuarterlyPackHtml(`<a>"x"'y'\`&`)).toBe('&lt;a&gt;&quot;x&quot;&#39;y&#39;&#96;&amp;');
    expect(quarterlyPackHtmlFilename('2026-Q4', '2026-12-25', true)).toBe(
      'ludy-quarterly-pack-index-2026-Q4-partial-2026-12-25.html',
    );

    const html = buildQuarterlyPackIndexHtml({
      summary,
      locale: 'vi',
      orgName: `Công ty ${XSS}`,
      generatedAtLabel: '25/12/2026 12:00',
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('HĐLĐ Lương Bí Mật');
    expect(html).not.toContain('999.999.999');
    expect(html).not.toContain('999999999');
  });

  it('tracks failed MST lookups separately and renders QuarterlyPackPreviewCard stats cleanly', async () => {
    let attempts = 0;
    const { mstByEnvelopeId, failedEnvelopeIds } = await fetchQuarterEnvelopeMsts(
      ['e-ok', 'e-retry', 'e-fail'],
      async (id) => {
        if (id === 'e-ok') {
          return { signers: [{ roleLabel: `Bên B (MST ${COUNTERPARTY_MST})`, signerRole: 'signer' }] };
        }
        if (id === 'e-retry') {
          attempts += 1;
          if (attempts === 1) throw { status: 429, retryAfterSeconds: 1 };
          return { signers: [{ roleLabel: `Bên B (MST ${OTHER_MST})`, signerRole: 'signer' }] };
        }
        throw new Error('network down');
      },
      { orgTaxCode: ORG_MST, sleep: async () => {} },
    );
    expect(mstByEnvelopeId).toEqual({ 'e-ok': COUNTERPARTY_MST, 'e-retry': OTHER_MST });
    expect(failedEnvelopeIds).toEqual(['e-fail']);

    const { find } = mount(
      h(QuarterlyPackPreviewCard, {
        envelopes: [
          makeEnvelopeSummary({ id: 'e-1', title: 'Hợp đồng A' }),
          makeEnvelopeSummary({ id: 'e-hr', title: 'HĐLĐ Mật', sourceKind: 'hr_contract' }),
        ],
        period: { mode: 'quarter', year: 2026, month: 10, quarter: 4 },
        locale: 'vi',
        orgTaxCode: ORG_MST,
        mstByEnvelopeId: { 'e-1': null },
        valueByEnvelopeId: { 'e-1': { contractValue: '50000000', currency: 'VND' } },
      }),
    );

    expect(find('sign-quarterly-pack-doc-count')?.textContent).toBe('1');
    expect(find('sign-quarterly-pack-missing-mst-count')?.textContent).toBe('1');
    expect(find('sign-quarterly-pack-missing-mst-alert')).not.toBeNull();
    expect(find('sign-quarterly-pack-excluded-hr')).not.toBeNull();
    expect(find('sign-quarterly-pack-currency-VND')?.textContent).toContain('50.000.000 VND');
  });
});

describe('Wave 52F QA (2): External Signer Ceremony Session-Safe Autosave & Resume Banner (51B, #12915) (#12965)', () => {
  it('fences raw signing tokens, excludes sensitive fields/data URIs, enforces 2h TTL and isolation', () => {
    const rawToken = 'sign_live_secret_token_9876543210_do_not_leak';
    const key = deriveCeremonySessionDraftKey(rawToken);
    expect(key).not.toBeNull();
    expect(key!.startsWith(CEREMONY_SESSION_DRAFT_STORAGE_PREFIX)).toBe(true);
    expect(key).not.toContain(rawToken);
    expect(key).not.toContain('9876543210');
    expect(deriveCeremonySessionDraftKey('   ')).toBeNull();

    // In-person and approver ceremonies must never persist session drafts.
    expect(isCeremonySessionDraftAllowed({ isInPerson: true, inPersonIsolated: false })).toBe(false);
    expect(isCeremonySessionDraftAllowed({ inPersonMode: true, inPersonIsolated: false })).toBe(false);
    expect(isCeremonySessionDraftAllowed({ isApproverCeremony: true, inPersonIsolated: false })).toBe(false);
    expect(isCeremonySessionDraftAllowed({ inPersonIsolated: true })).toBe(false);
    expect(isCeremonySessionDraftAllowed({ inPersonIsolated: false })).toBe(true);

    const fields: PublicSignField[] = [
      makePublicField({ id: 'f-text', fieldType: 'text' }),
      makePublicField({ id: 'f-check', fieldType: 'checkbox' }),
      makePublicField({ id: 'f-drop', fieldType: 'dropdown', options: ['Gói A', 'Gói B'] }),
      makePublicField({ id: 'f-sig', fieldType: 'signature' }),
      makePublicField({ id: 'f-init', fieldType: 'initials' }),
      makePublicField({ id: 'f-stamp', fieldType: 'stamp' }),
      makePublicField({ id: 'f-attach', fieldType: 'attachment' }),
      makePublicField({ id: 'f-kyc', fieldType: 'text', fieldKey: 'cccd_photo_front' }),
    ];

    expect(isCeremonyFieldAutosavable(fields[0]!)).toBe(true);
    expect(isCeremonyFieldAutosavable(fields[3]!)).toBe(false);
    expect(isCeremonyFieldAutosavable(fields[7]!)).toBe(false);

    const storage = createMemoryStorage();
    const saved = saveCeremonySessionDraft(
      rawToken,
      {
        'f-text': { valueText: 'Nguyễn Văn An' },
        'f-check': { valueChecked: true },
        'f-drop': { valueText: 'Gói A' },
        'f-sig': { valueText: 'data:image/png;base64,SECRET_SIGNATURE' },
        'f-init': { valueText: 'NVA' },
        'f-stamp': { valueText: 'data:image/png;base64,STAMP' },
        'f-attach': { valueText: 'file-123' },
        'f-kyc': { valueText: 'sensitive-kyc' },
      },
      { fields, storage, now: NOW_MS, inPersonIsolated: false },
    );
    expect(saved).toBe(true);

    // Inspect raw storage: zero raw token, zero signatures/KYC/data URIs.
    const storedKey = storage.key(0)!;
    const storedRaw = storage.getItem(storedKey)!;
    expect(storedKey).not.toContain(rawToken);
    expect(storedRaw).not.toContain(rawToken);
    expect(storedRaw).not.toContain('SECRET_SIGNATURE');
    expect(storedRaw).not.toContain('STAMP');
    expect(storedRaw).not.toContain('sensitive-kyc');

    const loaded = loadCeremonySessionDraft(rawToken, {
      storage,
      now: NOW_MS + 30_000,
      inPersonIsolated: false,
    });
    expect(loaded?.answers).toEqual({
      'f-text': { valueText: 'Nguyễn Văn An' },
      'f-check': { valueChecked: true },
      'f-drop': { valueText: 'Gói A' },
    });

    // Rejects data URIs even in allowed text fields.
    expect(
      sanitizeCeremonySessionDraftAnswers(
        { 'f-text': { valueText: 'data:image/png;base64,AAA' } },
        fields,
      ),
    ).toEqual({});

    // Expires after 2-hour TTL and cleans up storage.
    expect(
      loadCeremonySessionDraft(rawToken, {
        storage,
        now: NOW_MS + CEREMONY_SESSION_DRAFT_TTL_MS + 1,
        inPersonIsolated: false,
      }),
    ).toBeNull();
    expect(storage.length).toBe(0);

    // Validates dropdown options on restore and layers newer session draft over device draft without losing signatures.
    const sessionDraft = {
      version: 1 as const,
      savedAt: NOW_MS + 5_000,
      answers: {
        'f-text': { valueText: 'Giá trị mới nhất' },
        'f-drop': { valueText: 'Invalid Option' },
      },
    };
    const applied = applyCeremonySessionDraft(sessionDraft, fields);
    expect(applied.restoredFieldCount).toBe(1);
    expect(applied.answers['f-drop']).toBeUndefined();

    const deviceDraft: CeremonyDraftRecord = {
      version: 1,
      savedAt: NOW_MS,
      answers: {
        'f-text': { valueText: 'Giá trị cũ' },
        'f-sig': {
          signaturePngDataUrl: 'data:image/png;base64,DEVICE_SIG',
          signatureKind: 'drawn',
        },
      },
    };
    const plan = resolveCeremonyDraftResumePlan({
      sessionDraft,
      deviceDraft,
      viewFields: fields,
    });
    expect(plan?.source).toBe('device');
    const merged = plan!.apply();
    expect(merged.answers['f-text']?.valueText).toBe('Giá trị mới nhất');
    expect(merged.answers['f-sig']?.signaturePngDataUrl).toBe('data:image/png;base64,DEVICE_SIG');

    // Graceful handling when storage throws QuotaExceededError.
    const throwingStorage: Storage = {
      ...createMemoryStorage(),
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };
    expect(
      saveCeremonySessionDraft(rawToken, { 'f-text': { valueText: 'ok' } }, {
        fields,
        storage: throwingStorage,
        now: NOW_MS,
        inPersonIsolated: false,
      }),
    ).toBe(false);

    clearCeremonySessionDraft(rawToken, { storage });
  });

  it('triggers 1-click Restore and Discard in CeremonyDraftResumeBanner and hides when fieldCount <= 0', async () => {
    const onRestore = vi.fn();
    const onDiscard = vi.fn();
    const { find, click, render } = mount(
      h(CeremonyDraftResumeBanner, {
        fieldCount: 3,
        savedAt: NOW_MS,
        onRestore,
        onDiscard,
      }),
    );

    expect(find('ceremony-draft-resume-banner')).not.toBeNull();
    await click('ceremony-draft-resume-restore-btn');
    await click('ceremony-draft-resume-discard-btn');
    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(onDiscard).toHaveBeenCalledTimes(1);

    render(
      h(CeremonyDraftResumeBanner, {
        fieldCount: 0,
        savedAt: NOW_MS,
        onRestore,
        onDiscard,
      }),
    );
    expect(find('ceremony-draft-resume-banner')).toBeNull();
  });
});

describe('Wave 52F QA (3): Template Library Usage Insights & Stale-Template Advisor Strip (51C, #12916) (#12965)', () => {
  it('computes ICT staleness (>90d), incomplete reasons, top-used ranking, and archived exclusions', () => {
    // SSR safety: nowMs = null skips staleness checks cleanly.
    expect(computeIctDaysSinceUpdate('2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', null)).toBeNull();
    expect(computeIctDaysSinceUpdate('2026-09-26T02:00:00.000Z', '2026-09-26T02:00:00.000Z', NOW_MS)).toBe(90);
    expect(computeIctDaysSinceUpdate('2026-09-25T02:00:00.000Z', '2026-09-25T02:00:00.000Z', NOW_MS)).toBe(91);

    const templates: TemplateLibraryInsightInput[] = [
      makeTemplateInsightInput({
        id: 'tpl-top',
        title: 'HĐ Dịch vụ chuẩn',
        directLink: { enabled: true, usesCount: 18 },
        updatedAt: '2026-12-20T02:00:00.000Z',
      }),
      makeTemplateInsightInput({
        id: 'tpl-stale',
        title: 'HĐ Thuê văn phòng cũ',
        directLink: { enabled: true, usesCount: 4 },
        updatedAt: '2026-08-01T02:00:00.000Z',
      }),
      makeTemplateInsightInput({
        id: 'tpl-incomplete',
        title: 'Biên bản bàn giao nháp',
        status: 'draft',
        roleCount: 0,
        nonCcRoleCount: 0,
        fieldCount: 0,
        inspectStatus: 'failed',
        updatedAt: '2026-12-24T02:00:00.000Z',
      }),
      makeTemplateInsightInput({
        id: 'tpl-archived',
        title: 'Mẫu lưu trữ cũ',
        status: 'archived',
        roleCount: 0,
        nonCcRoleCount: 0,
        fieldCount: 0,
        directLink: { enabled: true, usesCount: 99 },
        updatedAt: '2025-01-01T02:00:00.000Z',
      }),
    ];

    const insights = analyzeTemplateLibraryInsights(templates, { nowMs: NOW_MS });
    expect(insights.totalTemplates).toBe(4);
    expect(insights.activeTemplates).toBe(2);
    expect(insights.draftTemplates).toBe(1);
    expect(insights.archivedTemplates).toBe(1);
    expect(insights.totalDirectLinkUses).toBe(22); // excludes archived 99
    expect(insights.staleCount).toBe(1); // excludes archived
    expect(insights.needsAttentionCount).toBe(1); // excludes archived
    expect(insights.byId.get('tpl-incomplete')?.incompleteReasons).toEqual([
      'inspection_failed',
      'zero_signer_roles',
      'zero_fields',
    ]);
    expect(insights.topUsedTemplates.map((t) => t.id)).toEqual(['tpl-top', 'tpl-stale']);

    expect(filterTemplatesByInsight(templates, 'most_used', insights).map((t) => t.id)).toEqual([
      'tpl-top',
      'tpl-stale',
    ]);
    expect(filterTemplatesByInsight(templates, 'needs_attention', insights).map((t) => t.id)).toEqual([
      'tpl-incomplete',
    ]);
    expect(filterTemplatesByInsight(templates, 'stale', insights).map((t) => t.id)).toEqual([
      'tpl-stale',
    ]);
  });

  it('toggles expand/collapse, filters by pill, and selects top-used template in TemplateLibraryInsightsStrip', async () => {
    const templates = [
      makeTemplateInsightInput({
        id: 'tpl-1',
        title: 'HĐ Dịch vụ',
        directLink: { enabled: true, usesCount: 12 },
      }),
      makeTemplateInsightInput({
        id: 'tpl-2',
        title: 'HĐ Cũ',
        updatedAt: '2026-06-01T02:00:00.000Z',
      }),
    ];
    const insights = analyzeTemplateLibraryInsights(templates, { nowMs: NOW_MS });
    const onFilterChange = vi.fn();
    const onSelectTemplate = vi.fn();

    const { find, click } = mount(
      h(TemplateLibraryInsightsStrip, {
        insights,
        activeFilter: 'all',
        onFilterChange,
        onSelectTemplate,
      }),
    );

    expect(find('sign-tpl-insights-body')).not.toBeNull();
    await click('sign-tpl-insights-pill-stale');
    expect(onFilterChange).toHaveBeenCalledWith('stale');

    await click('sign-tpl-insights-top-item-tpl-1');
    expect(onSelectTemplate).toHaveBeenCalledWith('tpl-1');

    await click('sign-tpl-insights-toggle');
    expect(find('sign-tpl-insights-body')).toBeNull();
    expect(find('sign-tpl-insights-toggle')?.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('Wave 52F QA (4): Envelope Counterparty History Drawer (51D, #12917) (#12965)', () => {
  it('matches email/MST, excludes org self-identity & unauthorized confidential docs, and deduplicates chain Decimal totals', () => {
    expect(normalizeCounterpartyEmail('  Partner@Example.VN ')).toBe('partner@example.vn');
    expect(normalizeCounterpartyEmail('invalid-email')).toBeNull();

    const current: CounterpartyHistoryCurrentEnvelope = {
      id: 'env-cur',
      title: 'Hợp đồng khung 2026 0901234567',
      signers: [
        { name: 'Nội bộ', email: 'me@example.com', userId: 'u-1', roleLabel: `Bên A (MST ${ORG_MST})` },
        {
          name: 'Đối tác ABC',
          email: 'Partner@Example.VN',
          roleLabel: `Bên B (MST ${COUNTERPARTY_MST})`,
        },
      ],
    };

    const identity = extractCounterpartyIdentities(current, {
      orgMemberEmails: ['me@example.com'],
      orgTaxCode: ORG_MST,
    });
    expect(identity.emails).toEqual(['partner@example.vn']);
    expect(identity.mstDigits).toEqual([COUNTERPARTY_MST]);

    const candidates: CounterpartyHistoryEnvelopeCandidate[] = [
      {
        id: 'env-cur',
        title: 'Hợp đồng khung 2026',
        status: 'completed',
        sourceKind: 'standalone',
        chainRootId: 'chain-1',
        completedAt: '2026-12-20T04:00:00.000Z',
        contractValue: '120000000.50',
        currency: 'VND',
        counterpartyEmail: 'partner@example.vn',
        counterpartyMst: COUNTERPARTY_MST,
      },
      {
        id: 'env-amend',
        title: 'Phụ lục gia hạn cùng chuỗi',
        status: 'completed',
        sourceKind: 'standalone',
        chainRootId: 'chain-1',
        completedAt: '2026-11-10T04:00:00.000Z',
        contractValue: '120000000.50', // same chainRootId -> must NOT double-count
        currency: 'VND',
        counterpartyMst: COUNTERPARTY_BRANCH_MST, // branch matches enterprise MST
      },
      {
        id: 'env-usd',
        title: 'Consulting Retainer',
        status: 'completed',
        sourceKind: 'standalone',
        completedAt: '2026-12-10T04:00:00.000Z',
        contractValue: '5000.25',
        currency: 'USD',
        counterpartyEmail: 'partner@example.vn',
      },
      {
        id: 'env-pending',
        title: 'Báo giá chờ ký',
        status: 'sent',
        sourceKind: 'standalone',
        sentAt: '2026-12-24T04:00:00.000Z',
        counterpartyEmail: 'partner@example.vn',
      },
      {
        id: 'env-hr-unauth',
        title: 'HĐLĐ không được phép xem',
        status: 'completed',
        sourceKind: 'hr_contract',
        completedAt: '2026-12-01T04:00:00.000Z',
        contractValue: '900000000',
        currency: 'VND',
        counterpartyEmail: 'partner@example.vn',
      },
      {
        id: 'env-minutes-unauth',
        title: 'Biên bản họp HĐQT bảo mật',
        status: 'completed',
        sourceKind: 'meeting_minutes',
        completedAt: '2026-12-02T04:00:00.000Z',
        counterpartyEmail: 'partner@example.vn',
      },
      {
        id: 'env-other',
        title: 'HĐ Đối tác khác',
        status: 'completed',
        sourceKind: 'standalone',
        counterpartyEmail: 'someoneelse@example.com',
        counterpartyMst: OTHER_MST,
      },
    ];

    const history = buildCounterpartyHistory(current, candidates, {
      authorizedEnvelopeIds: ['env-cur', 'env-amend', 'env-usd', 'env-pending'],
      orgMemberEmails: ['me@example.com'],
      orgTaxCode: ORG_MST,
    });

    expect(history.excludedConfidentialCount).toBe(2);
    expect(history.counts).toEqual({ total: 4, completed: 3, pending: 1, declined: 0, other: 0 });
    expect(history.items.find((i) => i.envelopeId === 'env-cur')?.matchedBy).toBe('both');
    expect(history.items.find((i) => i.envelopeId === 'env-amend')?.matchedBy).toBe('mst');
    expect(history.completedTotalsByCurrency).toEqual([
      { currency: 'VND', total: '120000000.5', count: 1 },
      { currency: 'USD', total: '5000.25', count: 1 },
    ]);
    expect(formatCounterpartyCurrencyTotals(history.completedTotalsByCurrency, 'vi', 'Chưa có')).toContain(
      '120.000.000,5',
    );
    expect(filterCounterpartyHistoryItems(history.items, 'pending')).toHaveLength(1);
  });

  it('filters status pills, announces excluded confidential docs, and fails closed on orgScopeError in DOM', async () => {
    const current: CounterpartyHistoryCurrentEnvelope = {
      id: 'env-1',
      signers: [{ name: 'Đối tác', email: 'partner@example.vn' }],
    };
    const candidates: CounterpartyHistoryEnvelopeCandidate[] = [
      {
        id: 'env-1',
        title: 'Hợp đồng hiện tại',
        status: 'completed',
        sourceKind: 'standalone',
        completedAt: '2026-12-20T04:00:00.000Z',
        counterpartyEmail: 'partner@example.vn',
      },
      {
        id: 'env-2',
        title: 'Hợp đồng chờ ký',
        status: 'sent',
        sourceKind: 'standalone',
        sentAt: '2026-12-24T04:00:00.000Z',
        counterpartyEmail: 'partner@example.vn',
      },
      {
        id: 'env-hr',
        title: 'HĐLĐ Mật',
        status: 'completed',
        sourceKind: 'hr_contract',
        counterpartyEmail: 'partner@example.vn',
      },
    ];

    const { find, click, render } = mount(
      h(CounterpartyHistoryDrawer, {
        open: true,
        onOpenChange: vi.fn(),
        slug: 'acme',
        currentEnvelope: current,
        candidatesOverride: candidates,
        authorizedEnvelopeIdsOverride: ['env-1', 'env-2'],
      }),
    );

    expect(find('sign-counterparty-history-confidential-alert')).not.toBeNull();
    expect(find('sign-counterparty-history-item-env-1')).not.toBeNull();
    expect(find('sign-counterparty-history-item-env-2')).not.toBeNull();
    expect(find('sign-counterparty-history-item-env-hr')).toBeNull();

    await click('sign-counterparty-history-filter-pending');
    expect(find('sign-counterparty-history-item-env-1')).toBeNull();
    expect(find('sign-counterparty-history-item-env-2')).not.toBeNull();

    const onRetryOrgScope = vi.fn();
    render(
      h(CounterpartyHistoryDrawer, {
        open: true,
        onOpenChange: vi.fn(),
        slug: 'acme',
        currentEnvelope: current,
        candidatesOverride: candidates,
        orgScopeError: true,
        onRetryOrgScope,
      }),
    );
    expect(find('sign-counterparty-history-org-error')).not.toBeNull();
    expect(find('sign-counterparty-history-item-env-1')).toBeNull();
    expect(find('sign-counterparty-history-item-env-2')).toBeNull();
    expect(find('sign-counterparty-history-totals')).toBeNull();
    await click('sign-counterparty-history-org-retry-btn');
    expect(onRetryOrgScope).toHaveBeenCalledTimes(1);
  });
});

describe('Wave 52F QA (5): Bilingual VI/EN i18n parity, <=140-char copy ratchet & zero dashes across Wave 51A-51D (#12965)', () => {
  it('enforces VI/EN leaf key parity, identical ICU placeholders, <=140-char length, and zero em/en dashes', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');
    let totalVerifiedKeys = 0;

    for (const subtreePath of [
      'sign.quarterlyPack',
      'sign.ceremony.draftResume',
      'sign.templateInsights',
      'sign.counterpartyHistory',
    ]) {
      const viLeaves = flattenLeaves(readNestedRecord(viCatalog, subtreePath));
      const enLeaves = flattenLeaves(readNestedRecord(enCatalog, subtreePath));
      const viKeys = Object.keys(viLeaves).sort();
      expect(viKeys, `Key parity mismatch in ${subtreePath}`).toEqual(Object.keys(enLeaves).sort());

      for (const key of viKeys) {
        const viVal = viLeaves[key] ?? '';
        const enVal = enLeaves[key] ?? '';
        for (const [locale, value] of [
          ['VI', viVal],
          ['EN', enVal],
        ] as const) {
          const label = `${locale} ${subtreePath}.${key}`;
          expect(value.trim().length, `Empty value at ${label}`).toBeGreaterThan(0);
          expect(value.length, `Copy ratchet (>140 chars) exceeded at ${label}: ${value}`).toBeLessThanOrEqual(140);
          expect(value, `Em/en dash found in ${label}`).not.toMatch(/[\u2013\u2014]/);
        }
        expect(extractIcuPlaceholders(viVal), `ICU placeholder mismatch at ${subtreePath}.${key}`).toEqual(
          extractIcuPlaceholders(enVal),
        );
        totalVerifiedKeys += 1;
      }
    }

    // 99 leaves across the 4 Wave 51 subtrees: a dropped subtree fails here.
    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(99);
  });
});

describe('Wave 52F QA (6): 375px mobile >=44px touch targets, min-w-0, wrapping & XSS in VI and EN (#12965)', () => {
  const sampleInsights = analyzeTemplateLibraryInsights(
    [
      makeTemplateInsightInput({
        id: 'tpl-hostile',
        title: LONG_TITLE,
        directLink: { enabled: true, usesCount: 7 },
      }),
      makeTemplateInsightInput({
        id: 'tpl-stale',
        title: 'HĐ cũ',
        updatedAt: '2026-06-01T02:00:00.000Z',
        fieldCount: 0,
      }),
    ],
    { nowMs: NOW_MS },
  );

  const surfaces: readonly {
    name: string;
    element: () => ReactElement;
    minControls: number;
    minW0: readonly string[];
    wrapping: readonly string[];
    markers: readonly string[];
    hostile?: boolean;
  }[] = [
    {
      name: 'QuarterlyPackPreviewCard (hostile title + missing MST)',
      element: () =>
        h(QuarterlyPackPreviewCard, {
          envelopes: [makeEnvelopeSummary({ id: 'env-h', title: LONG_TITLE })],
          period: { mode: 'quarter', year: 2026, month: 10, quarter: 4 },
          locale: 'vi',
          orgTaxCode: ORG_MST,
          mstByEnvelopeId: { 'env-h': null },
          valueByEnvelopeId: { 'env-h': { contractValue: '88000000', currency: 'VND' } },
        }),
      minControls: 2,
      minW0: ['sign-quarterly-pack-preview', 'sign-quarterly-pack-currency-VND'],
      wrapping: ['sign-quarterly-pack-print-btn', 'sign-quarterly-pack-download-btn'],
      markers: [
        'sign-quarterly-pack-preview',
        'sign-quarterly-pack-quarter-badge',
        'sign-quarterly-pack-missing-mst-alert',
      ],
      hostile: true,
    },
    {
      name: 'CeremonyDraftResumeBanner (active session draft)',
      element: () =>
        h(CeremonyDraftResumeBanner, {
          fieldCount: 4,
          savedAt: NOW_MS,
          onRestore: vi.fn(),
          onDiscard: vi.fn(),
        }),
      minControls: 2,
      minW0: ['ceremony-draft-resume-banner'],
      wrapping: ['ceremony-draft-resume-restore-btn', 'ceremony-draft-resume-discard-btn'],
      markers: ['role="status"', 'aria-live="polite"', 'ceremony-draft-resume-banner'],
    },
    {
      name: 'TemplateLibraryInsightsStrip (expanded + hostile title)',
      element: () =>
        h(TemplateLibraryInsightsStrip, {
          insights: sampleInsights,
          activeFilter: 'all',
          onFilterChange: vi.fn(),
          onSelectTemplate: vi.fn(),
        }),
      minControls: 6,
      minW0: [
        'sign-tpl-insights-strip',
        'sign-tpl-insights-metric-total',
        'sign-tpl-insights-metric-most-used',
        'sign-tpl-insights-metric-needs-attention',
        'sign-tpl-insights-metric-stale',
      ],
      wrapping: [
        'sign-tpl-insights-pill-all',
        'sign-tpl-insights-pill-most_used',
        'sign-tpl-insights-pill-needs_attention',
        'sign-tpl-insights-pill-stale',
        'sign-tpl-insights-top-item-tpl-hostile',
        'sign-tpl-insights-advisor-hint',
      ],
      markers: ['sign-tpl-insights-strip', 'sign-tpl-insights-top-used'],
      hostile: true,
    },
    {
      name: 'CounterpartyHistoryDrawer (open + hostile title + long email chip)',
      element: () =>
        h(CounterpartyHistoryDrawer, {
          open: true,
          onOpenChange: vi.fn(),
          slug: 'acme',
          currentEnvelope: {
            id: 'env-cur',
            title: LONG_TITLE,
            signers: [
              {
                name: LONG_TITLE,
                email: LONG_EMAIL,
                roleLabel: `Bên B (MST ${COUNTERPARTY_MST})`,
              },
            ],
          },
          candidatesOverride: [
            {
              id: 'env-cur',
              title: LONG_TITLE,
              status: 'completed',
              sourceKind: 'standalone',
              completedAt: '2026-12-20T04:00:00.000Z',
              contractValue: '150000000',
              currency: 'VND',
              counterpartyEmail: LONG_EMAIL,
              counterpartyMst: COUNTERPARTY_MST,
            },
            {
              id: 'env-prev',
              title: 'Hợp đồng cũ',
              status: 'sent',
              sourceKind: 'standalone',
              sentAt: '2026-12-22T04:00:00.000Z',
              counterpartyEmail: LONG_EMAIL,
            },
          ],
          authorizedEnvelopeIdsOverride: ['env-cur', 'env-prev'],
        }),
      minControls: 5,
      minW0: [
        'sign-counterparty-history-drawer',
        'sign-counterparty-history-kpi-completed',
        'sign-counterparty-history-kpi-pending',
        'sign-counterparty-history-kpi-declined',
        'sign-counterparty-history-item-env-cur',
      ],
      wrapping: ['sign-counterparty-history-email-chip', 'sign-counterparty-history-mst-chip'],
      markers: [
        'sign-counterparty-history-drawer',
        'sign-counterparty-history-identity',
        'sign-counterparty-history-open-env-prev',
      ],
      hostile: true,
    },
  ];

  it.each(surfaces)('$name', ({ name, element, minControls, minW0, wrapping, markers, hostile }) => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocaleStrict(element(), locale);
      const label = `${name} (${locale})`;
      expect(html, `${label} leaked unescaped markup`).not.toContain('<script');
      if (hostile) expect(html, `${label} dropped the user text`).toContain('&lt;script&gt;');
      for (const marker of markers) {
        expect(html, `${label} missing marker ${marker}`).toContain(marker);
      }
      for (const testId of minW0) {
        expect(openingTag(html, testId), `${label} ${testId} must be shrinkable (min-w-0)`).toContain('min-w-0');
      }
      for (const testId of wrapping) {
        expect(openingTag(html, testId), `${label} ${testId} must wrap`).toContain('[overflow-wrap:anywhere]');
      }

      const controls = (html.match(/<(?:button|a|input)\b[^>]*>/g) ?? []).filter(
        (tag) => !/\baria-hidden="true"/.test(tag),
      );
      expect(controls.length, `${label} control count`).toBeGreaterThanOrEqual(minControls);
      for (const tag of controls) {
        expect(/[\s"]min-h-11(?=[\s"])/.test(tag), `${label} control lacks a 44px touch target: ${tag}`).toBe(true);
      }
    }
  });

  it('keeps CounterpartyHistoryDrawer email/MST chips and wrapped buttons wrappable on 375px (h-auto + whitespace-normal)', () => {
    const drawerHtml = renderLocaleStrict(surfaces[3]!.element(), 'vi');
    for (const testId of ['sign-counterparty-history-email-chip', 'sign-counterparty-history-mst-chip']) {
      const tag = openingTag(drawerHtml, testId);
      expect(tag).toContain('h-auto');
      expect(tag).toContain('whitespace-normal');
      expect(tag).toContain('[overflow-wrap:anywhere]');
    }

    const packHtml = renderLocaleStrict(surfaces[0]!.element(), 'vi');
    for (const testId of ['sign-quarterly-pack-print-btn', 'sign-quarterly-pack-download-btn']) {
      const tag = openingTag(packHtml, testId);
      expect(tag).toContain('h-auto');
      expect(tag).toContain('whitespace-normal');
    }

    const bannerHtml = renderLocaleStrict(surfaces[1]!.element(), 'vi');
    for (const testId of ['ceremony-draft-resume-restore-btn', 'ceremony-draft-resume-discard-btn']) {
      const tag = openingTag(bannerHtml, testId);
      expect(tag).toContain('h-auto');
      expect(tag).toContain('whitespace-normal');
    }
  });
});

describe('Wave 52F QA (7): 100% AI-off deterministic parity across Wave 51A-51D modules (#12965)', () => {
  it('contains no LLM or AI availability dependency in any Wave 51A-51D module and zero network calls in pure helpers', () => {
    const forbiddenAiPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /\bfetch\s*\(/,
      /\bapiFetch\b/,
      /packages\/agent/,
      /openai/i,
    ];
    const allWave51Files = [
      'features/sign/quarterly-pack-index.ts',
      'components/sign/quarterly-pack-preview.tsx',
      'features/sign/ceremony-draft-autosave.ts',
      'components/sign/ceremony-draft-resume-banner.tsx',
      'features/sign/template-library-insights.ts',
      'components/sign/template-library-insights-strip.tsx',
      'features/sign/counterparty-history.ts',
      'components/sign/counterparty-history-drawer.tsx',
    ];
    for (const relPath of allWave51Files) {
      const source = fs.readFileSync(path.join(APP_SRC_DIR, relPath), 'utf8');
      for (const pattern of forbiddenAiPatterns) {
        expect(pattern.test(source), `Unexpected AI/network dependency (${pattern}) in ${relPath}`).toBe(false);
      }
    }

    const pureHelperFiles = allWave51Files.filter((relPath) => relPath.startsWith('features/sign/'));
    for (const relPath of pureHelperFiles) {
      const source = fs.readFileSync(path.join(APP_SRC_DIR, relPath), 'utf8');
      const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(/\borpc\b/.test(codeOnly), `Unexpected orpc dependency in ${relPath}`).toBe(false);
      expect(/\bsignApi\b/.test(codeOnly), `Unexpected signApi dependency in ${relPath}`).toBe(false);
    }
  });

  it('returns identical deterministic output for identical input with zero network calls', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 51 helpers');
    });
    try {
      const run = () => {
        const quarterly = buildQuarterlyPackSummary({
          envelopes: [makeEnvelopeSummary({ id: 'det-1' })],
          year: 2026,
          quarter: 4,
          locale: 'vi',
          orgTaxCode: ORG_MST,
          mstByEnvelopeId: { 'det-1': COUNTERPARTY_MST },
          valueByEnvelopeId: { 'det-1': { contractValue: '75000000', currency: 'VND' } },
        });
        const draftKey = deriveCeremonySessionDraftKey('deterministic-token-123');
        const sanitizedDraft = sanitizeCeremonySessionDraftAnswers(
          { f1: { valueText: 'Hello' }, f2: { valueChecked: true } },
          [makePublicField({ id: 'f1', fieldType: 'text' }), makePublicField({ id: 'f2', fieldType: 'checkbox' })],
        );
        const insights = analyzeTemplateLibraryInsights(
          [makeTemplateInsightInput({ id: 't1', title: 'Mẫu A', directLink: { enabled: true, usesCount: 5 } })],
          { nowMs: NOW_MS },
        );
        const history = buildCounterpartyHistory(
          { id: 'c1', signers: [{ email: 'a@example.com', roleLabel: `MST ${COUNTERPARTY_MST}` }] },
          [
            {
              id: 'c1',
              title: 'HĐ 1',
              status: 'completed',
              sourceKind: 'standalone',
              completedAt: '2026-12-20T04:00:00.000Z',
              contractValue: '10000000',
              currency: 'VND',
              counterpartyEmail: 'a@example.com',
            },
          ],
          { authorizedEnvelopeIds: ['c1'], orgTaxCode: ORG_MST },
        );
        return {
          quarterly,
          draftKey,
          sanitizedDraft,
          insightsTotal: insights.totalTemplates,
          insightsTop: insights.topUsedTemplates,
          history,
        };
      };
      expect(run()).toEqual(run());
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
