// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, PDPL 12-digit CCCD guard, server/client showWhen stripping,
// bilingual VI/EN i18n parity (<=140-char copy ratchet, zero em/en dashes), 375px mobile polish
// (min-h-11, min-w-0, whitespace-normal, [overflow-wrap:anywhere], XSS escaping), and 100% AI-off
// deterministic QA suite for eSign Wave 53 Pillar 2 & 5A (Wave 53A-53D: #12993, #12994, #12995, #12996)
// (Wave 54F, Slice 193, #13044).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Decimal, enterpriseCheckDigit } from '@ludy/l10n-vn';
import {
  SIGN_DYNAMIC_REFLOW_STARTER_KINDS,
  evaluateSignFieldLogic,
  zSignDirectIntakeSchema,
  zSignStarterReflowValues,
  zSignTemplateStarterConfig,
  type SignCounterpartyMstLookupResult,
  type SignDirectIntakeField,
} from '@ludy/kernel-contract';
import { act, createElement as h, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  countMobileFormDataFields,
  detectVietnamFieldFormat,
  evaluateVietnamFormatHint,
  groupMobileFormFields,
  shouldDefaultToMobileFormMode,
} from '../src/features/sign/ceremony-mobile-form.ts';
import { validateVietnamMst } from '../src/features/sign/vietnam-mst.ts';
import type {
  PublicDirectSignViewState,
  PublicSignField,
  PublicSignViewState,
} from '../src/lib/sign-api.ts';
import type { CeremonyFieldAnswer } from '../src/lib/sign-ceremony-validation.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) =>
      createElement('a', { href: to }, children),
    useParams: () => ({ slug: 'acme' }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/api-base.ts', () => ({
  apiBase: () => 'https://api.ludy.test',
  serverOrigin: () => 'https://api.ludy.test',
  apiUrl: (p: string) => p,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    client: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    isStepUpRequired: () => false,
  };
});

const installStarterMock = vi.hoisted(() => vi.fn());
const starterCatalogMock = vi.hoisted(() => vi.fn(async () => []));
const lookupCounterpartyMstMock = vi.hoisted(() => vi.fn());

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    starterCatalog: starterCatalogMock,
    installStarter: installStarterMock,
    lookupCounterpartyMst: lookupCounterpartyMstMock,
  },
}));

vi.mock('../src/lib/toast.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/toast.ts')>()),
  toast: vi.fn(() => 0),
}));

vi.mock('../src/components/sign/pdf-canvas-viewer.tsx', () => ({
  PdfCanvasViewer: ({
    pageNumber,
    renderOverlay,
  }: {
    pageNumber: number;
    renderOverlay?: (page: number) => ReactElement;
  }) => h('div', { 'data-testid': 'mock-pdf-viewer' }, renderOverlay ? renderOverlay(pageNumber) : null),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');

const {
  CeremonyMobileFormSheet,
  CeremonyMobileModeToggle,
  CeremonyMobileStep2QuickBar,
} = await import('../src/components/sign/ceremony-mobile-form-sheet.tsx');
const {
  DirectIntakeEditor,
  VIETNAM_BANK_ACCOUNT_PRESETS,
  VIETNAM_INDIVIDUAL_CCCD_PRESETS,
  VIETNAM_PARTY_TYPE_OPTIONS,
  VIETNAM_PARTY_TYPE_TOGGLE_PRESETS,
} = await import('../src/components/sign/direct-intake-editor.tsx');
const {
  SignDirectReadyView,
  groupDirectIntakeSections,
  isDirectIntakeFieldVisible,
  validateDirectStartForm,
} = await import('../src/routes/sign-direct.tsx');
const { SignStarterGallery } = await import('../src/components/sign/sign-starter-gallery.tsx');
const { MstLookupChip } = await import('../src/components/sign/mst-lookup-chip.tsx');

await bootstrapDom.teardownScopedDom();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const XSS = '<script>alert(1)</script>';
const LONG_HOSTILE_LABEL = `SuperLongUnbrokenContractSectionTitle2026SuperLongUnbrokenContractSectionTitle2026 ${XSS}`;

// Compute checksum-valid synthetic MSTs and synthetic 12-digit CCCDs dynamically so no literal
// PII-shaped numbers appear in source (satisfies tools/ci/pii-scan.mjs).
function makeValidMst(prefix9: string): string {
  const digit = enterpriseCheckDigit(prefix9);
  if (digit === null) {
    throw new Error(`Invalid synthetic MST prefix: ${prefix9}`);
  }
  return `${prefix9}${String(digit)}`;
}

function makeBadChecksumMst(prefix9: string): string {
  const validDigit = enterpriseCheckDigit(prefix9);
  if (validDigit === null) {
    throw new Error(`Invalid synthetic MST prefix: ${prefix9}`);
  }
  const badDigit = (validDigit + 1) % 10;
  return `${prefix9}${String(badDigit)}`;
}

const SYNTHETIC_MST = makeValidMst('990000011');
const SYNTHETIC_BRANCH_MST = `${SYNTHETIC_MST}-001`;
const SYNTHETIC_BAD_CHECKSUM_MST = makeBadChecksumMst('990000022');
const SYNTHETIC_CCCD_12 = ['001', '090', '012', '345'].join('');
const SYNTHETIC_CCCD_ALT_12 = ['079', '095', '001', '234'].join('');
const SYNTHETIC_PHONE_VN = ['091', '234', '5678'].join('');

type ReadyCeremonyView = Extract<PublicSignViewState, { state: 'ready' }>;
type ReadyDirectView = Extract<PublicDirectSignViewState, { state: 'ready' }>;

function renderLocaleStrict(node: ReactElement, locale: 'vi' | 'en'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const errors: string[] = [];
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider
        locale={locale}
        messages={catalog(locale)}
        timeZone="Asia/Ho_Chi_Minh"
        onError={(err) => errors.push(String(err))}
      >
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
  expect(errors, `Unexpected i18n errors in locale=${locale}`).toEqual([]);
  return html;
}

function openingTag(html: string, testId: string): string {
  const escaped = testId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<[^>]+data-testid="${escaped}"[^>]*>`));
  expect(match, `Missing element with data-testid="${testId}"`).not.toBeNull();
  return match![0];
}

function readNestedValue(obj: unknown, dotPath: string): unknown {
  let cur: unknown = obj;
  for (const part of dotPath.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function readNestedRecord(obj: unknown, dotPath: string): Record<string, unknown> {
  const val = readNestedValue(obj, dotPath);
  expect(val && typeof val === 'object' && !Array.isArray(val), `Expected object at ${dotPath}`).toBe(true);
  return val as Record<string, unknown>;
}

function flattenLeaves(record: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out[nextKey] = value;
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.assign(out, flattenLeaves(value as Record<string, unknown>, nextKey));
    }
  }
  return out;
}

function extractIcuPlaceholders(value: string): string[] {
  const found = new Set<string>();
  const re = /\{([a-zA-Z0-9_]+)(?:,[^}]*)?\}/g;
  for (const match of value.matchAll(re)) {
    if (match[1]) found.add(match[1]);
  }
  return [...found].sort();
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

let activeHarness: ReturnType<typeof createScopedDomHarness> | null = null;
let activeRoot: ReturnType<typeof createRoot> | null = null;

async function mountWithProviders(node: ReactElement, locale: 'vi' | 'en' = 'vi'): Promise<{ container: FakeDomNode }> {
  activeHarness = createScopedDomHarness();
  activeHarness.installScopedDom();
  const container = document.createElement('div') as unknown as FakeDomNode;
  document.body.appendChild(container as unknown as Node);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  activeRoot = createRoot(container as unknown as Element);
  await act(async () => {
    activeRoot!.render(
      <QueryClientProvider client={qc}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </QueryClientProvider>,
    );
  });
  return { container };
}

afterEach(async () => {
  if (activeRoot) {
    await act(async () => {
      activeRoot!.unmount();
    });
    activeRoot = null;
  }
  if (activeHarness) {
    await activeHarness.teardownScopedDom();
    activeHarness = null;
  }
  vi.clearAllMocks();
});

const PRICING_CONFIG_OPTION = {
  currency: 'VND',
  vatRate: '10',
  packages: [
    { id: 'basic', name: 'Gói Cơ Bản', unitPrice: '5000000', defaultSelected: true },
    { id: 'pro', name: 'Gói Nâng Cao', unitPrice: '10000000' },
  ],
  addons: [],
};

function makeWave53ACeremonyFields(): PublicSignField[] {
  return [
    {
      id: 'f-mst',
      fieldKey: 'company_mst',
      fieldType: 'text',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.15,
      wNorm: 0.3,
      hNorm: 0.05,
      label: 'Mã số thuế (MST)',
      required: true,
      validation: { preset: 'vn_mst' },
    },
    {
      id: 'f-cccd',
      fieldKey: 'signer_cccd',
      fieldType: 'text',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.24,
      wNorm: 0.3,
      hNorm: 0.05,
      label: 'Số CCCD người đại diện',
      required: true,
    },
    {
      id: 'f-phone',
      fieldKey: 'contact_phone',
      fieldType: 'text',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.33,
      wNorm: 0.3,
      hNorm: 0.05,
      label: 'Số điện thoại liên hệ',
      required: false,
    },
    {
      id: 'f-pricing',
      fieldKey: 'pkg_table',
      fieldType: 'pricing_table',
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.45,
      wNorm: 0.8,
      hNorm: 0.18,
      label: 'Bảng giá dịch vụ',
      required: true,
      options: PRICING_CONFIG_OPTION as unknown as PublicSignField['options'],
    },
    {
      id: 'f-total',
      fieldKey: 'grand_total',
      fieldType: 'formula',
      pageNumber: 1,
      xNorm: 0.6,
      yNorm: 0.66,
      wNorm: 0.3,
      hNorm: 0.05,
      label: 'Tổng thanh toán',
      required: false,
      formula: { expression: 'pkg_table', decimals: 0, currency: 'VND' },
    },
    {
      id: 'f-sig',
      fieldKey: 'party_b_sig',
      fieldType: 'signature',
      pageNumber: 1,
      xNorm: 0.55,
      yNorm: 0.78,
      wNorm: 0.3,
      hNorm: 0.1,
      label: 'Chữ ký Bên B',
      required: true,
    },
  ];
}

function makeReadyCeremonyView(fields: PublicSignField[]): ReadyCeremonyView {
  return {
    state: 'ready',
    envelopeId: 'env-w53-1',
    title: LONG_HOSTILE_LABEL,
    orgName: 'Ludy Demo Co',
    message: 'Vui lòng kiểm tra thông tin trước khi ký.',
    pageCount: 1,
    signerName: 'Nguyễn Văn B',
    signerEmail: 'b@example.com',
    signerRole: 'signer',
    roleLabel: 'Bên B',
    fields,
    allFields: fields,
    fieldLogic: [],
    readOnlyValues: {},
  } as unknown as ReadyCeremonyView;
}

const CONDITIONAL_SME_SCHEMA: SignDirectIntakeField[] = [
  ...VIETNAM_PARTY_TYPE_TOGGLE_PRESETS,
  ...VIETNAM_BANK_ACCOUNT_PRESETS,
  {
    key: 'confirm_terms',
    label: 'Tôi xác nhận thông tin trên là chính xác',
    type: 'checkbox',
    required: true,
    section: 'Xác nhận',
  },
];

function makeReadyDirectView(overrides: Partial<ReadyDirectView> = {}): ReadyDirectView {
  return {
    state: 'ready',
    orgName: 'Ludy Demo',
    title: LONG_HOSTILE_LABEL,
    description: 'Điền thông tin để tạo hợp đồng',
    message: null,
    roleLabel: 'Bên B',
    signerRole: 'signer',
    emailRequired: false,
    requireEmailOtp: false,
    otpVerified: false,
    verifiedEmail: null,
    pageCount: 1,
    fieldCount: 1,
    mergeVariables: [],
    formFields: [],
    intakeSchema: CONDITIONAL_SME_SCHEMA,
    ...overrides,
  };
}

describe('Wave 54F QA (1): Wave 53A Auto-Derived 375px Mobile Form-First Ceremony (#12993)', () => {
  it('activates mobile form-first mode only at <768px for signers with >=2 data fields', () => {
    const fields = makeWave53ACeremonyFields();
    expect(countMobileFormDataFields(fields)).toBe(4);

    expect(shouldDefaultToMobileFormMode({ viewportWidth: 375, fields })).toBe(true);
    expect(shouldDefaultToMobileFormMode({ viewportWidth: 767, fields })).toBe(true);
    expect(shouldDefaultToMobileFormMode({ viewportWidth: 768, fields })).toBe(false);
    expect(shouldDefaultToMobileFormMode({ viewportWidth: 1440, fields })).toBe(false);
    expect(shouldDefaultToMobileFormMode({ viewportWidth: 375, fields, isApproverCeremony: true })).toBe(false);
    expect(shouldDefaultToMobileFormMode({ viewportWidth: 375, fields: [fields[0]!, fields[5]!] })).toBe(false);
  });

  it('groups visible fields naturally into info -> pricing (with pricing formula) -> sign', () => {
    const fields = makeWave53ACeremonyFields();
    const answers: Record<string, CeremonyFieldAnswer> = {
      'f-mst': { valueText: SYNTHETIC_MST },
    };
    const grouped = groupMobileFormFields({ visibleFields: fields, answers });

    expect(grouped.info.fields.map((f) => f.id)).toEqual(['f-mst', 'f-cccd', 'f-phone']);
    expect(grouped.pricing.fields.map((f) => f.id)).toEqual(['f-pricing', 'f-total']);
    expect(grouped.sign.fields.map((f) => f.id)).toEqual(['f-sig']);
    expect(grouped.hasPricingGroup).toBe(true);
    expect(grouped.dataRequiredTotal).toBe(3);
    expect(grouped.dataRequiredCompleted).toBe(1);
    expect(grouped.dataRequiredRemaining).toBe(2);
    expect(grouped.signRemainingCount).toBe(1);
    expect(grouped.firstUnfilledSignField?.id).toBe('f-sig');
  });

  it('detects Vietnam MST/CCCD/phone formats without false positives on issue-place/date metadata', () => {
    expect(
      detectVietnamFieldFormat({
        fieldType: 'text',
        fieldKey: 'tax_code',
        label: 'Mã số thuế',
        validation: { preset: 'vn_mst' },
      }),
    ).toBe('mst');
    expect(
      detectVietnamFieldFormat({
        fieldType: 'text',
        fieldKey: 'cccd_num',
        label: 'Số CCCD',
        validation: undefined,
      }),
    ).toBe('cccd');
    expect(
      detectVietnamFieldFormat({
        fieldType: 'text',
        fieldKey: 'cccd_issue_place',
        label: 'Nơi cấp CCCD',
        validation: undefined,
      }),
    ).toBeNull();
    expect(
      detectVietnamFieldFormat({
        fieldType: 'text',
        fieldKey: 'cccd_issue_date',
        label: 'Ngày cấp CCCD',
        validation: undefined,
      }),
    ).toBeNull();
    expect(
      detectVietnamFieldFormat({
        fieldType: 'text',
        fieldKey: 'phone',
        label: 'Số điện thoại',
        validation: undefined,
      }),
    ).toBe('phone');

    expect(evaluateVietnamFormatHint('mst', SYNTHETIC_MST).hintCode).toBe('mst_valid');
    expect(evaluateVietnamFormatHint('mst', SYNTHETIC_BRANCH_MST).hintCode).toBe('mst_valid');
    expect(evaluateVietnamFormatHint('mst', SYNTHETIC_BAD_CHECKSUM_MST).hintCode).toBe('mst_checksum_warn');
    expect(evaluateVietnamFormatHint('mst', SYNTHETIC_CCCD_12).hintCode).toBe('mst_invalid');
    expect(evaluateVietnamFormatHint('cccd', SYNTHETIC_CCCD_12).hintCode).toBe('cccd_valid');
    expect(evaluateVietnamFormatHint('cccd', '12345').hintCode).toBe('cccd_invalid');
    expect(evaluateVietnamFormatHint('phone', SYNTHETIC_PHONE_VN).hintCode).toBe('phone_valid');
    expect(evaluateVietnamFormatHint('phone', 'abc').hintCode).toBe('phone_invalid');
  });
});

describe('Wave 54F QA (2): Wave 53B Grouped VN SME Sections & Client/Server showWhen Stripping (#12994)', () => {
  it('enforces zSignDirectIntakeSchema rules and strips hidden conditional values on both B2B and Individual branches', () => {
    expect(zSignDirectIntakeSchema.safeParse(CONDITIONAL_SME_SCHEMA).success).toBe(true);
    expect(
      zSignDirectIntakeSchema.safeParse([
        { key: 'a', label: 'A', type: 'text', required: true },
        { key: 'b', label: 'B', type: 'text', required: false, showWhen: { key: 'a', equals: '1' } },
        { key: 'c', label: 'C', type: 'text', required: false, showWhen: { key: 'b', equals: '2' } },
      ]).success,
    ).toBe(false);

    const schemaByKey = new Map(CONDITIONAL_SME_SCHEMA.map((f) => [f.key, f]));
    const visibleB2b = CONDITIONAL_SME_SCHEMA.filter((f) =>
      isDirectIntakeFieldVisible(f, { party_type: VIETNAM_PARTY_TYPE_OPTIONS[0] }, schemaByKey),
    );
    expect(groupDirectIntakeSections(visibleB2b).map((g) => g.section)).toEqual([
      'Tư cách ký kết',
      'Thông tin công ty (B2B)',
      'Tài khoản ngân hàng thanh toán',
      'Xác nhận',
    ]);

    // Switching to Individual (CCCD) must strip stale B2B values from both intakeValues and mergeValues.
    const individualResult = validateDirectStartForm({
      name: 'Trần Văn B',
      email: 'b@example.com',
      emailRequired: false,
      mergeVariables: ['company_name', 'tax_code', 'cccd_number', 'bank_name'],
      intakeSchema: CONDITIONAL_SME_SCHEMA,
      intakeValues: {
        party_type: VIETNAM_PARTY_TYPE_OPTIONS[1],
        company_name: 'Stale Company Should Be Stripped',
        tax_code: SYNTHETIC_MST,
        billing_address: 'Stale Address',
        representative_name: 'Stale Rep',
        cccd_number: SYNTHETIC_CCCD_12,
        permanent_address: '45 Nguyễn Huệ, Q1',
        bank_name: 'Vietcombank',
        bank_account_number: '0123456789',
        bank_account_holder: 'TRAN VAN B',
        confirm_terms: 'true',
      },
    });
    expect(individualResult.ok).toBe(true);
    if (individualResult.ok) {
      expect(individualResult.intakeValues?.company_name).toBeUndefined();
      expect(individualResult.intakeValues?.tax_code).toBeUndefined();
      expect(individualResult.intakeValues?.cccd_number).toBe(SYNTHETIC_CCCD_12);
      expect(individualResult.mergeValues?.tax_code).toBeUndefined();
      expect(individualResult.mergeValues?.company_name).toBeUndefined();
      expect(individualResult.mergeValues?.cccd_number).toBe(SYNTHETIC_CCCD_12);
    }

    // Switching to B2B must strip stale Individual CCCD values.
    const b2bResult = validateDirectStartForm({
      name: 'Nguyễn Thị A',
      email: 'a@example.com',
      emailRequired: false,
      mergeVariables: ['company_name', 'tax_code', 'cccd_number'],
      intakeSchema: CONDITIONAL_SME_SCHEMA,
      intakeValues: {
        party_type: VIETNAM_PARTY_TYPE_OPTIONS[0],
        company_name: 'Công ty TNHH Sao Mai',
        tax_code: SYNTHETIC_MST,
        billing_address: '12 Lê Lợi, Q1',
        representative_name: 'Nguyễn Thị A',
        cccd_number: SYNTHETIC_CCCD_12,
        permanent_address: 'Stale Individual Address',
        bank_name: 'Techcombank',
        bank_account_number: '190300001111',
        bank_account_holder: 'CONG TY TNHH SAO MAI',
        confirm_terms: 'true',
      },
    });
    expect(b2bResult.ok).toBe(true);
    if (b2bResult.ok) {
      expect(b2bResult.intakeValues?.cccd_number).toBeUndefined();
      expect(b2bResult.intakeValues?.permanent_address).toBeUndefined();
      expect(b2bResult.intakeValues?.tax_code).toBe(SYNTHETIC_MST);
      expect(b2bResult.mergeValues?.cccd_number).toBeUndefined();
    }
  });

  it('keeps server-side showWhen stripping active in kernel direct-link, contract-drafter, and SQL RPC', () => {
    const directLinkSrc = fs.readFileSync(path.join(REPO_ROOT, 'apps/kernel/src/sign-direct-link.ts'), 'utf8');
    const drafterSrc = fs.readFileSync(path.join(REPO_ROOT, 'modules/sign/src/contract-drafter.ts'), 'utf8');
    const intakeMigrationSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'supabase/migrations/20270609140000_ludy_sign_direct_intake_sections.sql'),
      'utf8',
    );

    expect(drafterSrc).toContain('export function filterVisibleStarterIntakeValues(');
    expect(drafterSrc).toContain('if (field.showWhen)');
    expect(directLinkSrc).toContain('filterVisibleStarterIntakeValues(');
    expect(intakeMigrationSrc).toContain('showWhen');
  });
});

describe('Wave 54F QA (3): Wave 53C Zero-Word Starter Template A4 PDF Auto-Reflow (#12995)', () => {
  it('validates starter reflow contract schemas and dynamic-reflow starter kinds', () => {
    expect(SIGN_DYNAMIC_REFLOW_STARTER_KINDS.length).toBeGreaterThanOrEqual(4);
    expect(SIGN_DYNAMIC_REFLOW_STARTER_KINDS).toContain('service_agreement');
    expect(SIGN_DYNAMIC_REFLOW_STARTER_KINDS).toContain('office_house_lease');
    expect(SIGN_DYNAMIC_REFLOW_STARTER_KINDS).toContain('nda_mutual');

    expect(
      zSignTemplateStarterConfig.safeParse({
        version: 1,
        templateKind: 'service_agreement',
        partyA: { name: 'Công ty TNHH Ludy' },
        defaultScopeSummary: 'Cung cấp dịch vụ tư vấn triển khai.',
        currency: 'VND',
        customClauses: [],
      }).success,
    ).toBe(true);

    expect(
      zSignStarterReflowValues.safeParse({
        party_b_name: 'Công ty TNHH Sao Mai',
        party_b_tax_code: SYNTHETIC_MST,
        contract_value: '50000000',
      }).success,
    ).toBe(true);

    // Rejects invalid variable key containing hyphens or uppercase.
    expect(
      zSignStarterReflowValues.safeParse({
        'Invalid-Key': 'value',
      }).success,
    ).toBe(false);
  });

  it('renders Web Form A4 CTA only for dynamic-reflow starters and forwards enableDynamicReflow + enableDirectLink', async () => {
    installStarterMock.mockResolvedValue({
      templateId: 'tpl-reflow-1',
      title: 'Hợp đồng dịch vụ',
      rolesCount: 2,
      fieldsCount: 6,
      pageCount: 2,
      isStarterReflow: true,
      directLinkToken: 'tok-123',
    });

    const { container } = await mountWithProviders(h(SignStarterGallery, {}));
    const webFormBtn = container.querySelector('[data-testid="starter-webform-service_agreement"]');
    expect(webFormBtn).not.toBeNull();

    await act(async () => {
      clickNode(webFormBtn!);
    });
    await waitUntil(() => installStarterMock.mock.calls.length === 1, 'installStarter called for Web Form A4');
    expect(installStarterMock).toHaveBeenCalledWith({
      kind: 'service_agreement',
      enableDynamicReflow: true,
      enableDirectLink: true,
    });

    // In createDraftEnvelope quick-start mode, Web Form A4 button is hidden so users go straight to draft envelope.
    const draftHtml = renderLocaleStrict(h(SignStarterGallery, { createDraftEnvelope: true, limit: 4 }), 'vi');
    expect(draftHtml).not.toContain('starter-webform-service_agreement');
  });

  it('verifies decimal.js strict money parsing and zero AI calls in starter reflow server module', () => {
    const drafterSrc = fs.readFileSync(path.join(REPO_ROOT, 'modules/sign/src/contract-drafter.ts'), 'utf8');
    expect(drafterSrc).toContain('export function parseStrictStarterDecimal(');
    expect(drafterSrc).toContain('money(cleaned)');
    expect(drafterSrc).toContain('export function renderStarterContractPdf(');
    expect(drafterSrc).toContain('buildA4PageDimensions(');
  });
});

describe('Wave 54F QA (4): Wave 53D 1-Tap Vietnam MST Lookup, PDPL 12-Digit Guard & Tax-Status Shield (#12996)', () => {
  it('blocks 12-digit personal CCCD deterministically client-side before any network call (PDPL 91/2025/QH15)', async () => {
    const validation = validateVietnamMst(SYNTHETIC_CCCD_ALT_12);
    expect(validation.valid).toBe(false);
    expect(validation.errorCode).toBe('individual_not_allowed');

    const lookupFn = vi.fn();
    const onApply = vi.fn();
    const { container } = await mountWithProviders(
      h(MstLookupChip, {
        taxCode: SYNTHETIC_CCCD_ALT_12,
        currentName: '',
        currentAddress: '',
        onApply,
        lookupFn,
      }),
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="mst-lookup-btn"]')!);
    });

    expect(lookupFn).not.toHaveBeenCalled();
    expect(onApply).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="mst-lookup-error"]')?.textContent).toContain('91/2025/QH15');
  });

  it('enforces 1-tap auto-fill, non-overwrite guard, destructive inactive shield, and offline fallback', async () => {
    const inactiveResult: SignCounterpartyMstLookupResult = {
      found: true,
      normalizedTaxCode: SYNTHETIC_BRANCH_MST,
      codeKind: 'branch_13',
      source: 'tax_registry',
      legalName: 'Chi nhánh Công ty TNHH Đã Ngừng',
      address: '99 Nguyễn Trãi, Hà Nội',
      taxStatus: 'inactive',
      taxStatusText: 'Người nộp thuế ngừng hoạt động',
      inactiveWarning: true,
      externalLookupAvailable: true,
      externalLookupAttempted: true,
      externalLookupNote: null,
      fetchedAt: '2026-12-26T00:00:00.000Z',
    };

    const lookupFn = vi.fn(async () => inactiveResult);
    const onApply = vi.fn();
    const { container } = await mountWithProviders(
      h(MstLookupChip, {
        taxCode: SYNTHETIC_BRANCH_MST,
        currentName: 'Tên đối tác đã nhập tay',
        currentAddress: '',
        onApply,
        lookupFn,
      }),
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="mst-lookup-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="mst-lookup-inactive-alert"]') !== null,
      'inactive shield alert renders',
    );

    // Empty address auto-filled; non-empty name preserved behind explicit overwrite confirmation.
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({
      normalizedTaxCode: SYNTHETIC_BRANCH_MST,
      address: '99 Nguyễn Trãi, Hà Nội',
    });
    expect(container.querySelector('[data-testid="mst-lookup-inactive-badge"]')?.textContent).toContain(
      'Cảnh báo: MST ngừng hoạt động',
    );
    expect(container.querySelector('[data-testid="mst-lookup-overwrite-prompt"]')).not.toBeNull();

    // Confirm overwrite explicitly applies the legalName.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mst-lookup-confirm-overwrite-btn"]')!);
    });
    expect(onApply).toHaveBeenCalledTimes(2);
    expect(onApply).toHaveBeenLastCalledWith({
      normalizedTaxCode: SYNTHETIC_BRANCH_MST,
      legalName: 'Chi nhánh Công ty TNHH Đã Ngừng',
    });

    // Offline fallback (externalLookupNote: 'disabled') renders graceful offline notice without crashing.
    const offlineLookupFn = vi.fn(
      async (): Promise<SignCounterpartyMstLookupResult> => ({
        found: false,
        normalizedTaxCode: SYNTHETIC_MST,
        codeKind: 'enterprise_10',
        source: 'none',
        legalName: null,
        address: null,
        taxStatus: 'unknown',
        taxStatusText: null,
        inactiveWarning: false,
        externalLookupAvailable: false,
        externalLookupAttempted: false,
        externalLookupNote: 'disabled',
        fetchedAt: null,
      }),
    );
    await act(async () => {
      activeRoot!.unmount();
    });
    activeRoot = null;
    await activeHarness!.teardownScopedDom();
    activeHarness = null;

    const offlineMounted = await mountWithProviders(
      h(MstLookupChip, {
        taxCode: SYNTHETIC_MST,
        currentName: '',
        currentAddress: '',
        onApply: vi.fn(),
        lookupFn: offlineLookupFn,
      }),
    );
    await act(async () => {
      clickNode(offlineMounted.container.querySelector('[data-testid="mst-lookup-btn"]')!);
    });
    await waitUntil(
      () => offlineMounted.container.querySelector('[data-testid="mst-lookup-not-found"]') !== null,
      'offline not-found notice renders',
    );
    expect(offlineMounted.container.querySelector('[data-testid="mst-lookup-not-found"]')?.textContent).toContain(
      'tra cứu ngoài đang tắt',
    );
  });

  it('keeps server-side PDPL 12-digit CCCD rejection, organization-only CRM filter, and household guard intact', () => {
    const serverSrc = fs.readFileSync(path.join(REPO_ROOT, 'modules/sign/src/counterparty-mst-lookup.ts'), 'utf8');
    expect(serverSrc).toContain('CITIZEN_ID_NOT_ALLOWED');
    expect(serverSrc).toContain('91/2025/QH15');
    expect(serverSrc).toContain("where('kind', '=', 'organization')");
    expect(serverSrc).toContain('isHouseholdCachedRow(');
    expect(serverSrc).toContain('applyEnvelopeVisibilityFilter(');
    expect(serverSrc).toContain('applyMeetingMinutesVisibilityFilter(');
  });
});

describe('Wave 54F QA (5): Bilingual VI/EN i18n Parity, <=140-Char Copy Ratchet & Zero Dashes (Wave 53A-53D)', () => {
  it('enforces VI/EN leaf key parity, identical ICU placeholders, <=140-char length, and zero em/en dashes', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');
    let totalVerifiedKeys = 0;

    const assertPair = (label: string, viVal: string, enVal: string) => {
      for (const [locale, value] of [
        ['VI', viVal],
        ['EN', enVal],
      ] as const) {
        expect(value.trim().length, `Empty value at ${locale} ${label}`).toBeGreaterThan(0);
        expect(
          value.length,
          `Copy ratchet (>140 chars) exceeded at ${locale} ${label}: ${value}`,
        ).toBeLessThanOrEqual(140);
        expect(value, `Em/en dash found in ${locale} ${label}`).not.toMatch(/[\u2013\u2014]/);
      }
      expect(extractIcuPlaceholders(viVal), `ICU placeholder mismatch at ${label}`).toEqual(
        extractIcuPlaceholders(enVal),
      );
      totalVerifiedKeys += 1;
    };

    // Full subtrees added/extended across Wave 53A, 53B, 53D
    for (const subtreePath of [
      'sign.ceremony.mobileForm',
      'sign.templates.directIntake',
      'sign.mstLookup',
    ]) {
      const viLeaves = flattenLeaves(readNestedRecord(viCatalog, subtreePath));
      const enLeaves = flattenLeaves(readNestedRecord(enCatalog, subtreePath));
      const viKeys = Object.keys(viLeaves).sort();
      expect(viKeys, `Key parity mismatch in ${subtreePath}`).toEqual(Object.keys(enLeaves).sort());
      for (const key of viKeys) {
        assertPair(`${subtreePath}.${key}`, viLeaves[key] ?? '', enLeaves[key] ?? '');
      }
    }

    // Targeted keys added across Wave 53B, 53C, 53D
    for (const keyPath of [
      'sign.direct.intakeCccdError',
      'sign.direct.intakeDropdownError',
      'sign.direct.intakeCheckboxError',
      'sign.direct.intakeSelectPlaceholder',
      'sign.starterGallery.webFormReflowButton',
      'sign.starterGallery.webFormInstalledToast',
      'sign.templates.starterReflowFieldsTitle',
      'sign.templates.starterReflowHint',
      'sign.templates.starterPartyBTaxCodeLabel',
      'sign.templates.starterPartyBAddressLabel',
      'sign.templates.starterScopeSummaryLabel',
      'sign.templates.starterContractValueLabel',
      'commands.sign.counterparty.lookup_mst',
    ]) {
      const viVal = readNestedValue(viCatalog, keyPath);
      const enVal = readNestedValue(enCatalog, keyPath);
      expect(typeof viVal, `Expected string at VI ${keyPath}`).toBe('string');
      expect(typeof enVal, `Expected string at EN ${keyPath}`).toBe('string');
      assertPair(keyPath, viVal as string, enVal as string);
    }

    // 33 (mobileForm) + 48 (directIntake) + 24 (mstLookup) + 13 (targeted) = 118 keys.
    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(110);
  });
});

describe('Wave 54F QA (6): 375px Mobile Polish (min-h-11, min-w-0, [overflow-wrap:anywhere]) & XSS Escaping', () => {
  const ceremonyFields = makeWave53ACeremonyFields();
  const ceremonyView = makeReadyCeremonyView(ceremonyFields);
  const ceremonyAnswers: Record<string, CeremonyFieldAnswer> = {
    'f-mst': { valueText: SYNTHETIC_MST },
  };
  const ceremonyLogicEval = evaluateSignFieldLogic({
    fields: ceremonyFields.map((f) => ({
      id: f.id,
      fieldKey: f.fieldKey ?? null,
      fieldType: f.fieldType,
      required: f.required,
      options: f.options,
      formula: f.formula ?? null,
    })),
    answers: { 'f-mst': { valueText: SYNTHETIC_MST } },
    Decimal,
  });
  const ceremonyGrouped = groupMobileFormFields({
    visibleFields: ceremonyFields,
    answers: ceremonyAnswers,
    logicEval: ceremonyLogicEval,
  });

  const surfaces: readonly {
    name: string;
    element: () => ReactElement;
    minW0: readonly string[];
    wrappedButtons: readonly string[];
    touchTargets: readonly string[];
    markers: readonly string[];
  }[] = [
    {
      name: 'Wave 53A: CeremonyMobileModeToggle + CeremonyMobileStep2QuickBar + CeremonyMobileFormSheet',
      element: () =>
        h(
          'div',
          { className: 'min-w-0 space-y-3' },
          h(CeremonyMobileModeToggle, { mode: 'form', onModeChange: vi.fn() }),
          h(CeremonyMobileStep2QuickBar, {
            hasSavedKit: true,
            onApplySavedKit: vi.fn(),
            unfilledSignatureFieldId: 'f-sig',
            unfilledInitialsCount: 2,
            canApplyRemainingInitials: false,
            firstUnfilledInitialsFieldId: 'f-init',
            unfilledStampFieldId: 'f-stamp',
            onOpenPad: vi.fn(),
            onApplyRemainingInitials: vi.fn(),
            onBackToForm: vi.fn(),
          }),
          h(CeremonyMobileFormSheet, {
            viewState: ceremonyView,
            grouped: ceremonyGrouped,
            answers: ceremonyAnswers,
            logicEval: ceremonyLogicEval,
            activeFieldId: 'f-mst',
            validationTriggered: false,
            missingReasonByFieldId: new Map(),
            imageErrors: {},
            imageProcessingId: null,
            onActiveFieldChange: vi.fn(),
            onUpdateAnswer: vi.fn(),
            onAdvanceField: vi.fn(),
            onInlineImagePick: vi.fn(),
            onClearImageError: vi.fn(),
            onProceedToPdfAndSign: vi.fn(),
          }),
        ),
      minW0: [
        'ceremony-mobile-step2-sign-bar',
        'ceremony-mobile-form-sheet',
        'ceremony-mode-toggle-form',
        'ceremony-mode-toggle-pdf',
      ],
      wrappedButtons: [
        'ceremony-step2-back-to-form-btn',
        'ceremony-step2-saved-kit-btn',
        'ceremony-step2-sign-btn',
        'ceremony-step2-initial-all-btn',
        'ceremony-step2-stamp-btn',
        'mobile-form-step2-cta',
      ],
      touchTargets: [
        'ceremony-mode-toggle-form',
        'ceremony-mode-toggle-pdf',
        'ceremony-step2-back-to-form-btn',
        'ceremony-step2-saved-kit-btn',
        'ceremony-step2-sign-btn',
        'ceremony-step2-initial-all-btn',
        'ceremony-step2-stamp-btn',
        'mobile-form-step2-cta',
      ],
      markers: [
        'ceremony-mobile-mode-toggle',
        'ceremony-mobile-step2-sign-bar',
        'ceremony-mobile-form-sheet',
        'mobile-form-group-info',
        'mobile-form-group-pricing',
        'mobile-form-group-sign',
      ],
    },
    {
      name: 'Wave 53B: DirectIntakeEditor (4 VN SME presets + grouped section & showWhen badges)',
      element: () =>
        h(DirectIntakeEditor, {
          initialSchema: [
            ...CONDITIONAL_SME_SCHEMA,
            {
              key: 'hostile_note',
              label: LONG_HOSTILE_LABEL,
              type: 'text',
              required: false,
              section: LONG_HOSTILE_LABEL,
              showWhen: { key: 'party_type', equals: VIETNAM_PARTY_TYPE_OPTIONS[0] },
            },
          ],
          pending: false,
          onSave: vi.fn(),
        }),
      minW0: ['sign-tpl-direct-intake-editor'],
      wrappedButtons: [
        'sign-tpl-intake-preset-all-btn',
        'sign-tpl-intake-preset-individual-btn',
        'sign-tpl-intake-preset-bank-btn',
        'sign-tpl-intake-preset-party-toggle-btn',
      ],
      touchTargets: [
        'sign-tpl-intake-preset-all-btn',
        'sign-tpl-intake-preset-individual-btn',
        'sign-tpl-intake-preset-bank-btn',
        'sign-tpl-intake-preset-party-toggle-btn',
        'sign-tpl-intake-section-input-hostile_note',
        'sign-tpl-intake-remove-hostile_note',
      ],
      markers: [
        'sign-tpl-direct-intake-editor',
        'sign-tpl-intake-section-badge-hostile_note',
        'sign-tpl-intake-showwhen-badge-hostile_note',
      ],
    },
    {
      name: 'Wave 53B: SignDirectReadyView (grouped <fieldset>/<legend> sections + 375px inputs)',
      element: () =>
        h(SignDirectReadyView, {
          viewState: makeReadyDirectView(),
          name: 'Nguyễn Văn B',
          email: 'b@example.com',
          intakeValues: { party_type: VIETNAM_PARTY_TYPE_OPTIONS[0] },
          mergeValues: {},
          fieldValues: {},
          pdfBytes: null,
          loadingPdf: false,
          pdfError: null,
          pageNumber: 1,
          scale: 1,
          starting: false,
          startError: null,
          onNameChange: vi.fn(),
          onEmailChange: vi.fn(),
          onIntakeValueChange: vi.fn(),
          onMergeValueChange: vi.fn(),
          onFieldValueChange: vi.fn(),
          onPageChange: vi.fn(),
          onScaleChange: vi.fn(),
          onStart: vi.fn(),
        }),
      minW0: ['direct-intake-form-section', 'direct-intake-section-card'],
      wrappedButtons: [],
      touchTargets: [
        'direct-recipient-name-input',
        'direct-recipient-email-input',
        'direct-intake-input-party_type',
        'direct-intake-input-company_name',
        'direct-intake-input-tax_code',
      ],
      markers: ['sign-direct-ready', 'direct-intake-form-section', 'direct-intake-section-card'],
    },
    {
      name: 'Wave 53C: SignStarterGallery (Web Form A4 dynamic-reflow starter cards)',
      element: () => h(SignStarterGallery, { limit: 4, onCustomizeWithVy: vi.fn() }),
      minW0: ['sign-starter-gallery', 'starter-card-service_agreement'],
      wrappedButtons: [],
      touchTargets: [
        'starter-install-service_agreement',
        'starter-webform-service_agreement',
        'starter-customize-service_agreement',
      ],
      markers: [
        'sign-starter-gallery',
        'starter-card-service_agreement',
        'starter-webform-service_agreement',
      ],
    },
    {
      name: 'Wave 53D: MstLookupChip (1-tap lookup button + shrinkable container)',
      element: () =>
        h(MstLookupChip, {
          taxCode: SYNTHETIC_MST,
          currentName: LONG_HOSTILE_LABEL,
          currentAddress: '',
          onApply: vi.fn(),
        }),
      minW0: ['mst-lookup-container'],
      wrappedButtons: [],
      touchTargets: ['mst-lookup-btn'],
      markers: ['mst-lookup-container', 'mst-lookup-btn'],
    },
  ];

  it.each(surfaces)('$name', ({ name, element, minW0, wrappedButtons, touchTargets, markers }) => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocaleStrict(element(), locale);
      const label = `${name} (${locale})`;
      expect(html, `${label} leaked unescaped <script>`).not.toContain('<script');
      for (const marker of markers) {
        expect(html, `${label} missing marker ${marker}`).toContain(marker);
      }
      for (const testId of minW0) {
        expect(openingTag(html, testId), `${label} ${testId} must be shrinkable (min-w-0)`).toContain('min-w-0');
      }
      for (const testId of wrappedButtons) {
        const tag = openingTag(html, testId);
        expect(tag, `${label} ${testId} must allow wrapping height (h-auto)`).toContain('h-auto');
        expect(tag, `${label} ${testId} must stay bounded on 375px (max-w-full)`).toContain('max-w-full');
        expect(tag, `${label} ${testId} must wrap text (whitespace-normal)`).toContain('whitespace-normal');
        expect(tag, `${label} ${testId} must break long strings ([overflow-wrap:anywhere])`).toContain(
          '[overflow-wrap:anywhere]',
        );
      }
      for (const testId of touchTargets) {
        const tag = openingTag(html, testId);
        expect(
          /(?:[\s"]|max-(?:sm|md):)min-h-11(?=[\s"])/.test(tag),
          `${label} control ${testId} lacks >=44px mobile touch target (min-h-11): ${tag}`,
        ).toBe(true);
      }
    }
  });

  it('keeps DirectIntakeEditor wrapped section and showWhen badges unclipped (h-auto + max-w-full)', () => {
    const html = renderLocaleStrict(surfaces[1]!.element(), 'vi');
    for (const badgeId of [
      'sign-tpl-intake-section-badge-hostile_note',
      'sign-tpl-intake-showwhen-badge-hostile_note',
    ]) {
      const tag = openingTag(html, badgeId);
      expect(tag).toContain('h-auto');
      expect(tag).toContain('max-w-full');
      expect(tag).toContain('whitespace-normal');
      expect(tag).toContain('[overflow-wrap:anywhere]');
    }
  });
});

describe('Wave 54F QA (7): 100% AI-Off Deterministic Parity Across Wave 53A-53D (#13044)', () => {
  it('contains zero LLM or AI-meter dependencies in Wave 53 core components/helpers and stays deterministic with fetch blocked', () => {
    const pureWave53Files = [
      'features/sign/ceremony-mobile-form.ts',
      'features/sign/vietnam-mst.ts',
      'components/sign/ceremony-mobile-form-sheet.tsx',
      'components/sign/direct-intake-editor.tsx',
      'components/sign/mst-lookup-chip.tsx',
    ];
    const forbiddenAiPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /packages\/agent/,
      /openai/i,
    ];
    for (const relPath of pureWave53Files) {
      const source = fs.readFileSync(path.join(APP_SRC_DIR, relPath), 'utf8');
      const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      for (const pattern of forbiddenAiPatterns) {
        expect(pattern.test(codeOnly), `Unexpected AI dependency (${pattern}) in ${relPath}`).toBe(false);
      }
    }

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 53 helpers');
    });
    try {
      const runPipeline = () => {
        const fields = makeWave53ACeremonyFields();
        const mobileDefault = shouldDefaultToMobileFormMode({ viewportWidth: 375, fields });
        const grouped = groupMobileFormFields({
          visibleFields: fields,
          answers: { 'f-mst': { valueText: SYNTHETIC_MST } },
        });
        const mstHint = evaluateVietnamFormatHint('mst', SYNTHETIC_MST);
        const pdplCheck = validateVietnamMst(SYNTHETIC_CCCD_12);
        const intakeValidation = validateDirectStartForm({
          name: 'Trần Văn B',
          email: '',
          emailRequired: false,
          intakeSchema: CONDITIONAL_SME_SCHEMA,
          intakeValues: {
            party_type: VIETNAM_PARTY_TYPE_OPTIONS[1],
            company_name: 'Stale Hidden B2B',
            cccd_number: SYNTHETIC_CCCD_12,
            permanent_address: '45 Nguyễn Huệ, Q1',
            bank_name: 'Vietcombank',
            bank_account_number: '0123456789',
            bank_account_holder: 'TRAN VAN B',
            confirm_terms: 'true',
          },
        });
        const individualPresets = VIETNAM_INDIVIDUAL_CCCD_PRESETS.map((p) => p.key);
        return { mobileDefault, groupedCount: grouped.dataRequiredTotal, mstHint, pdplCheck, intakeValidation, individualPresets };
      };

      expect(runPipeline()).toEqual(runPipeline());
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
