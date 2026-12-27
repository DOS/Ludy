// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted UI tests for Wave 23-2 (#12830):
// - Fail-closed orgMatchesSlug tenant hardening across AccountRulesCard, AddKeywordRuleDialog,
//   BankAccountRulesCard, and BankPartyRulesCard (using useParams({ strict: false }) + orpc.org.get)
// - Clean [slug, entity.legalEntityId] reset of filters, search, open add dialog, and inline remove alerts
// - legalEntityId-scoped orpc.accounts.list in AddKeywordRuleDialog for Global / multi-entity COA
// - Vietnamese accent-folded search + live synchronous DOM search read at CSV click time
// - Formula-safe UTF-8 BOM RFC 4180 CRLF Privacy-Safe Governance Audit CSV builders (NEVER raw bank memo)
// - WCAG 2.5.3 verbatim visible-text prefix in EN & VI, >=44px (min-h-11) targets, tabular-nums,
//   AI-off parity, zero coworker chat controls, zero DOS/An Nhan branding, and 1:1 EN/VI i18n parity.
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankAccountRule, BankPartyRule, CategorizationRule } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  ACCOUNTING_RULES_CSV_REVOKE_DELAY_MS,
  ACCOUNTING_RULES_CSV_UTF8_BOM,
  accountRulesAuditCsvFilename,
  bankAccountRulesAuditCsvFilename,
  bankPartyRulesAuditCsvFilename,
  buildAccountRulesAuditCsv,
  buildBankAccountRulesAuditCsv,
  buildBankPartyRulesAuditCsv,
  downloadAccountingRulesCsv,
  escapeAccountingRulesCsvCell,
  filterAccountRulesBySearch,
  filterBankAccountRulesBySearch,
  filterBankPartyRulesBySearch,
  formatAccountingRulesIntCell,
  neutralizeAccountingRulesCsvFormula,
  resolveOrgMatchesSlug,
  sanitizeAccountingRulesCsvFilename,
} from '../src/lib/accounting-rules-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_VN = '0195d000-0000-7000-8000-0000000000a1';
const ENTITY_US = '0195d000-0000-7000-8000-0000000000b2';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  routeParams: { slug: 'acme-vn' } as { slug?: unknown } | undefined,
  hash: '',
  legalEntityId: '0195d000-0000-7000-8000-0000000000a1' as string | undefined,
  entities: [
    { id: '0195d000-0000-7000-8000-0000000000a1', name: 'Acme Vietnam Co., Ltd', isDefault: true },
    { id: '0195d000-0000-7000-8000-0000000000b2', name: 'Acme US LLC', isDefault: false },
  ],
  org: { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' } as {
    slug?: string;
    role?: string;
    localizationPack?: string;
    baseCurrency?: string;
  } | null,
  orgPending: false,
  accountRules: [] as CategorizationRule[],
  bankAccountRules: [] as BankAccountRule[],
  bankPartyRules: [] as BankPartyRule[],
  accountsByEntity: {} as Record<
    string,
    Array<{ code: string; name: string; parentCode: string | null; rootCode: string; active: boolean; custom: boolean }>
  >,
  queryCalls: [] as Array<{ path: string; input: unknown }>,
  mutationCalls: [] as Array<{ path: string; input: unknown }>,
}));

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ hash: state.hash }),
  useParams: () => state.routeParams,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: state.legalEntityId,
    entities: state.entities,
  }),
}));

vi.mock('../src/components/form-dialog.tsx', async () => {
  const React = await import('react');
  return {
    useLive: () => ({ current: true }),
    FormDialog: (p: {
      title: string;
      submitLabel: string;
      submitDisabled?: boolean;
      onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
      onClose: () => void;
      children: unknown;
    }) =>
      React.createElement(
        'form',
        { 'aria-label': p.title, 'data-testid': 'mock-form-dialog', onSubmit: p.onSubmit },
        p.children as never,
        React.createElement('button', { type: 'submit', disabled: p.submitDisabled }, p.submitLabel),
      ),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts: { input?: unknown } = {}) => {
            const key = path.join('.');
            return {
              queryKey: [...path, opts.input ?? null],
              queryFn: async () => {
                state.queryCalls.push({ path: key, input: opts.input });
                if (key === 'org.get') {
                  if (state.orgPending) return new Promise(() => undefined);
                  return state.org;
                }
                if (key === 'accountRules.list') return [...state.accountRules];
                if (key === 'bankAccountRules.list') return [...state.bankAccountRules];
                if (key === 'bankPartyRules.list') return [...state.bankPartyRules];
                if (key === 'accounts.list') {
                  const le =
                    opts.input && typeof opts.input === 'object' && 'legalEntityId' in opts.input
                      ? String((opts.input as { legalEntityId?: string }).legalEntityId ?? '')
                      : '__default__';
                  return state.accountsByEntity[le] ?? state.accountsByEntity.__default__ ?? [];
                }
                if (key === 'parties.pick') return { items: [], truncated: false };
                return [];
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          const key = path.join('.');
          return (opts: object = {}) => ({
            mutationFn: async (input: unknown) => {
              state.mutationCalls.push({ path: key, input });
              return { id: 'ok' };
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.qc, errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)) };
});

// Bootstrap scoped DOM before react-dom/client so React 19 tracks input/change events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AccountRulesCard, AddKeywordRuleDialog } = await import('../src/routes/account-rules.tsx');
const { BankAccountRulesCard } = await import('../src/routes/bank-account-rules.tsx');
const { BankPartyRulesCard } = await import('../src/routes/bank-party-rules.tsx');

const SAMPLE_ACCOUNT_RULES: CategorizationRule[] = [
  {
    id: '0195d000-0000-7000-8000-000000001001',
    direction: 'purchase',
    vendor: { partyId: '0195d000-0000-7000-8000-000000002001', name: 'Điện lực TP.HCM' },
    matchKind: 'keyword',
    matchText: 'tien dien',
    label: 'Tiền điện văn phòng',
    accountCode: '6422',
    confirmedBy: 'linh@acme.test',
    confirmedAt: '2026-11-20T08:00:00.000Z',
    sourceDocument: { documentId: '0195d000-0000-7000-8000-000000003001', series: 'C26T', number: '0042', invoiceDate: '2026-11-18' },
    corrections: 2,
  },
  {
    id: '0195d000-0000-7000-8000-000000001002',
    direction: 'sale',
    vendor: null,
    matchKind: 'description',
    matchText: 'tu van phan mem',
    label: '=CMD|"/C calc"!A0',
    accountCode: '5113',
    confirmedBy: null,
    confirmedAt: '2026-11-21T09:30:00.000Z',
    sourceDocument: null,
    corrections: 0,
  },
];

const SAMPLE_BANK_ACCOUNT_RULES: BankAccountRule[] = [
  {
    id: '0195d000-0000-7000-8000-000000004001',
    accountCode: '635',
    accountName: 'Chi phí tài chính',
    confirmedBy: 'owner@acme.test',
    confirmedAt: '2026-11-10T08:00:00.000Z',
    voucher: { voucherId: '0195d000-0000-7000-8000-000000005001', code: 'BN00001' },
  },
  {
    id: '0195d000-0000-7000-8000-000000004002',
    accountCode: '6425',
    accountName: '+Phí chuyển khoản',
    confirmedBy: null,
    confirmedAt: '2026-11-12T10:15:00.000Z',
    voucher: { voucherId: '0195d000-0000-7000-8000-000000005002', code: 'BN00009' },
  },
];

const SAMPLE_BANK_PARTY_RULES: BankPartyRule[] = [
  {
    id: '0195d000-0000-7000-8000-000000006001',
    kind: 'account',
    accountMask: '********4455',
    party: { partyId: '0195d000-0000-7000-8000-000000007001', name: 'Công ty Điện lực Miền Nam' },
    confirmedBy: 'kế-toán@acme.test',
    confirmedAt: '2026-11-15T07:00:00.000Z',
    voucher: { voucherId: '0195d000-0000-7000-8000-000000008001', code: 'BN00101' },
  },
  {
    id: '0195d000-0000-7000-8000-000000006002',
    kind: 'text',
    accountMask: null,
    party: { partyId: '0195d000-0000-7000-8000-000000007002', name: '@SUM(A1:A9) Vendor' },
    confirmedBy: null,
    confirmedAt: '2026-11-16T07:00:00.000Z',
    voucher: { voucherId: '0195d000-0000-7000-8000-000000008002', code: 'BN00102' },
  },
];

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'search';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.options) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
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

function renderSsr(node: ReactNode, locale: 'en' | 'vi' = 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('accounting-rules-csv pure helpers (#12830)', () => {
  it('enforces fail-closed resolveOrgMatchesSlug across all route/org combinations', () => {
    expect(resolveOrgMatchesSlug({ slug: 'acme' }, 'acme')).toEqual({ slug: 'acme', orgMatchesSlug: true });
    expect(resolveOrgMatchesSlug({ slug: 'acme' }, 'beta')).toEqual({ slug: 'acme', orgMatchesSlug: false });
    expect(resolveOrgMatchesSlug({ slug: 'acme' }, undefined)).toEqual({ slug: 'acme', orgMatchesSlug: false });
    expect(resolveOrgMatchesSlug({ slug: '' }, 'acme')).toEqual({ slug: undefined, orgMatchesSlug: false });
    expect(resolveOrgMatchesSlug({ slug: undefined }, 'acme')).toEqual({ slug: undefined, orgMatchesSlug: false });
    expect(resolveOrgMatchesSlug({}, 'acme')).toEqual({ slug: undefined, orgMatchesSlug: false });
    expect(resolveOrgMatchesSlug({}, undefined)).toEqual({ slug: undefined, orgMatchesSlug: false });
    expect(resolveOrgMatchesSlug(undefined, 'acme')).toEqual({ slug: undefined, orgMatchesSlug: false });
    expect(resolveOrgMatchesSlug(undefined, undefined)).toEqual({ slug: undefined, orgMatchesSlug: true });
  });

  it('neutralizes formula triggers at index 0, after whitespace, and after invisible Unicode characters', () => {
    const payloads = [
      '=1+1',
      '+SUM(A1:A2)',
      '-2+3',
      '@HYPERLINK("https://evil.test")',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =1+1',
      '\u200B=1+1',
      '\uFEFF+1+1',
      '\u202E-1+1',
      '\u034F@cmd',
      '\u3164=HYPERLINK("x")',
      '\u2800=2+2',
      '\u{E0001}=3+3',
    ];
    for (const payload of payloads) {
      const neutralized = neutralizeAccountingRulesCsvFormula(payload);
      expect(neutralized.startsWith("'"), `expected neutralization for ${JSON.stringify(payload)}`).toBe(true);
      const cell = escapeAccountingRulesCsvCell(payload);
      expect(cell.startsWith('"\'')).toBe(true);
      expect(cell.endsWith('"')).toBe(true);
    }
    expect(neutralizeAccountingRulesCsvFormula('6422')).toBe('6422');
    expect(escapeAccountingRulesCsvCell('A "quoted", value')).toBe('"A ""quoted"", value"');
    expect(formatAccountingRulesIntCell(3)).toBe('3');
    expect(formatAccountingRulesIntCell(0)).toBe('0');
    expect(formatAccountingRulesIntCell(-1)).toBe('"\'-1"');
  });

  it('filters all 3 rule kinds with Vietnamese accent folding and never matches raw bank memo text', () => {
    expect(filterAccountRulesBySearch(SAMPLE_ACCOUNT_RULES, 'dien luc 6422').map((r) => r.id)).toEqual([
      SAMPLE_ACCOUNT_RULES[0]!.id,
    ]);
    expect(filterAccountRulesBySearch(SAMPLE_ACCOUNT_RULES, 'C26T/0042').map((r) => r.id)).toEqual([
      SAMPLE_ACCOUNT_RULES[0]!.id,
    ]);
    expect(
      filterAccountRulesBySearch(SAMPLE_ACCOUNT_RULES, 'moi khach hang', {
        everyVendorLabel: viMessages.accountRules.allVendors,
        everyCustomerLabel: viMessages.accountRules.allCustomers,
      }).map((r) => r.id),
    ).toEqual([SAMPLE_ACCOUNT_RULES[1]!.id]);

    const bankAccountWithHiddenMemo = [
      { ...SAMPLE_BANK_ACCOUNT_RULES[0]!, rawMemo: 'SECRET-SALARY-TRANSFER-999', bankMemo: 'SECRET-MEMO' } as BankAccountRule,
      SAMPLE_BANK_ACCOUNT_RULES[1]!,
    ];
    expect(filterBankAccountRulesBySearch(bankAccountWithHiddenMemo, 'tai chinh bn00001').map((r) => r.id)).toEqual([
      SAMPLE_BANK_ACCOUNT_RULES[0]!.id,
    ]);
    expect(filterBankAccountRulesBySearch(bankAccountWithHiddenMemo, 'SECRET-SALARY-TRANSFER-999')).toEqual([]);

    const bankPartyWithHiddenMemo = [
      { ...SAMPLE_BANK_PARTY_RULES[0]!, memo: 'CONFIDENTIAL-PAYROLL-MEMO', statementText: 'PRIVATE-TEXT' } as BankPartyRule,
      SAMPLE_BANK_PARTY_RULES[1]!,
    ];
    expect(filterBankPartyRulesBySearch(bankPartyWithHiddenMemo, 'dien luc 4455').map((r) => r.id)).toEqual([
      SAMPLE_BANK_PARTY_RULES[0]!.id,
    ]);
    expect(filterBankPartyRulesBySearch(bankPartyWithHiddenMemo, 'CONFIDENTIAL-PAYROLL-MEMO')).toEqual([]);
  });

  it('builds UTF-8 BOM RFC 4180 CRLF privacy-safe Governance Audit CSVs for all 3 cards without ever leaking bank memos', () => {
    const accountCsv = buildAccountRulesAuditCsv({
      orgSlug: 'acme-vn',
      entityName: 'Acme Vietnam',
      rules: SAMPLE_ACCOUNT_RULES,
      labels: {
        headers: en.financeRules.csv.headers,
        directionLabel: (d) => (d === 'sale' ? en.accountRules.directionSale : en.accountRules.directionPurchase),
        matchKindLabel: (k) => (k === 'description' ? en.financeRules.csv.kinds.accountDescription : en.financeRules.csv.kinds.accountKeyword),
        partyScopeLabel: (r) => (r.vendor ? r.vendor.name : r.direction === 'sale' ? en.accountRules.allCustomers : en.accountRules.allVendors),
        formerMemberLabel: en.accountRules.formerMember,
      },
    });
    expect(accountCsv.startsWith(ACCOUNTING_RULES_CSV_UTF8_BOM)).toBe(true);
    expect(accountCsv.endsWith('\r\n')).toBe(true);
    expect(accountCsv.replaceAll('\r\n', '')).not.toContain('\n');
    expect(accountCsv).toContain('"\'=CMD|""/C calc""!A0"');
    expect(accountCsv).toContain('"C26T/0042"');
    expect(accountCsv).toContain('"a former member"');

    const pollutedBankAccount = [
      {
        ...SAMPLE_BANK_ACCOUNT_RULES[0]!,
        bankMemo: 'RAW-BANK-MEMO-DO-NOT-EXPORT',
        rawText: 'SECRET-TRANSFER-NOTE',
        keyHash: 'hmac-sha256-deadbeef',
      } as BankAccountRule,
      SAMPLE_BANK_ACCOUNT_RULES[1]!,
    ];
    const bankAccountCsv = buildBankAccountRulesAuditCsv({
      orgSlug: 'acme-vn',
      entityName: 'Acme Vietnam',
      rules: pollutedBankAccount,
      labels: {
        headers: en.financeRules.csv.headers,
        ruleKindLabel: en.financeRules.csv.kinds.bankAccountHash,
        formerMemberLabel: en.bankAccountRules.formerMember,
      },
    });
    expect(bankAccountCsv.startsWith(ACCOUNTING_RULES_CSV_UTF8_BOM)).toBe(true);
    expect(bankAccountCsv).toContain('"635"');
    expect(bankAccountCsv).toContain('"BN00001"');
    expect(bankAccountCsv).toContain('"\'+Phí chuyển khoản"');
    expect(bankAccountCsv).not.toContain('RAW-BANK-MEMO-DO-NOT-EXPORT');
    expect(bankAccountCsv).not.toContain('SECRET-TRANSFER-NOTE');
    expect(bankAccountCsv).not.toContain('hmac-sha256-deadbeef');

    const pollutedBankParty = [
      {
        ...SAMPLE_BANK_PARTY_RULES[0]!,
        bankMemo: 'PAYROLL-BONUS-SECRET-MEMO',
        description: 'UNMASKED-BANK-LINE',
      } as BankPartyRule,
      SAMPLE_BANK_PARTY_RULES[1]!,
    ];
    const bankPartyCsv = buildBankPartyRulesAuditCsv({
      orgSlug: 'acme-vn',
      entityName: 'Acme Vietnam',
      rules: pollutedBankParty,
      labels: {
        headers: en.financeRules.csv.headers,
        ruleKindLabel: (k) => (k === 'account' ? en.financeRules.csv.kinds.bankPartyAccount : en.financeRules.csv.kinds.bankPartyText),
        formerMemberLabel: en.bankRules.formerMember,
      },
    });
    expect(bankPartyCsv.startsWith(ACCOUNTING_RULES_CSV_UTF8_BOM)).toBe(true);
    expect(bankPartyCsv).toContain('"********4455"');
    expect(bankPartyCsv).toContain('"BN00101"');
    expect(bankPartyCsv).toContain('"\'@SUM(A1:A9) Vendor"');
    expect(bankPartyCsv).not.toContain('PAYROLL-BONUS-SECRET-MEMO');
    expect(bankPartyCsv).not.toContain('UNMASKED-BANK-LINE');
  });

  it('sanitizes audit CSV filenames and performs Blob download with deferred revokeObjectURL', async () => {
    expect(sanitizeAccountingRulesCsvFilename('../../\u202EAcme / Rules?.csv')).toBe('acme-rules.csv');
    expect(accountRulesAuditCsvFilename({ orgSlug: 'Acme VN', entityName: 'Công ty An', date: '2026-12-25' })).toBe(
      'acme-vn-cong-ty-an-account-rules-audit-2026-12-25.csv',
    );
    expect(bankAccountRulesAuditCsvFilename({ orgSlug: 'acme-us' })).toBe('acme-us-bank-account-rules-audit.csv');
    expect(bankPartyRulesAuditCsvFilename({ orgSlug: 'acme-us' })).toBe('acme-us-bank-party-rules-audit.csv');

    const harness = createScopedDomHarness();
    harness.installScopedDom();
    vi.useFakeTimers();
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origCreateElement = document.createElement.bind(document);
    const downloads: Array<{ filename: string; rel: string }> = [];
    const revoked: string[] = [];

    const createSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        rel?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloads.push({ filename: node.download ?? '', rel: node.rel ?? '' });
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);

    URL.createObjectURL = vi.fn(() => 'blob:rules-audit-1');
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });

    try {
      const ok = downloadAccountingRulesCsv('../evil\u200B.csv', `${ACCOUNTING_RULES_CSV_UTF8_BOM}"a"\r\n`);
      expect(ok).toBe(true);
      expect(downloads).toEqual([{ filename: 'evil.csv', rel: 'noopener noreferrer' }]);
      expect(revoked).toEqual([]);
      vi.advanceTimersByTime(ACCOUNTING_RULES_CSV_REVOKE_DELAY_MS);
      expect(revoked).toEqual(['blob:rules-audit-1']);
    } finally {
      createSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
      await harness.teardownScopedDom();
    }
  });
});

describe('Mounted UI tenant hardening, entity COA scoping, live search, and CSV export (#12830)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.routeParams = { slug: 'acme-vn' };
    state.hash = '';
    state.legalEntityId = ENTITY_VN;
    state.org = { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    state.orgPending = false;
    state.accountRules = [...SAMPLE_ACCOUNT_RULES];
    state.bankAccountRules = [...SAMPLE_BANK_ACCOUNT_RULES];
    state.bankPartyRules = [...SAMPLE_BANK_PARTY_RULES];
    state.accountsByEntity = {
      [ENTITY_VN]: [
        { code: '6422', name: 'Chi phí quản lý doanh nghiệp', parentCode: '642', rootCode: '642', active: true, custom: false },
        { code: '5113', name: 'Doanh thu cung cấp dịch vụ', parentCode: '511', rootCode: '511', active: true, custom: false },
      ],
      [ENTITY_US]: [
        { code: '5100', name: 'Software Subscriptions', parentCode: '5000', rootCode: '5000', active: true, custom: false },
        { code: '4000', name: 'Operating Revenue', parentCode: null, rootCode: '4000', active: true, custom: false },
      ],
    };
    state.queryCalls = [];
    state.mutationCalls = [];
    setActiveLocale('en');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mountNode(node: ReactNode, locale: 'en' | 'vi' = 'en'): Promise<{
    container: FakeDomNode;
    rerender: (next: ReactNode) => Promise<void>;
  }> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const wrap = (child: ReactNode) => (
      <QueryClientProvider client={state.qc}>
        <I18nProvider>{child}</I18nProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(wrap(node));
      await flushAsync();
    });
    return {
      container,
      rerender: async (next: ReactNode) => {
        await act(async () => {
          root.render(wrap(next));
          await flushAsync();
        });
      },
    };
  }

  it('fails closed across all 3 rule cards when route slug does not match org.data.slug', async () => {
    state.routeParams = { slug: 'acme-us' };
    state.org = { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    state.hash = '#bank-account-rules';
    // Seed stale cached data from previous tenant to verify zero leakage.
    state.qc.setQueryData(['org', 'get', null], state.org);
    state.qc.setQueryData(['accountRules', 'list', { legalEntityId: ENTITY_VN }], SAMPLE_ACCOUNT_RULES);
    state.qc.setQueryData(['bankAccountRules', 'list', { legalEntityId: ENTITY_VN }], SAMPLE_BANK_ACCOUNT_RULES);
    state.qc.setQueryData(['bankPartyRules', 'list', { legalEntityId: ENTITY_VN }], SAMPLE_BANK_PARTY_RULES);

    const { container } = await mountNode(
      <>
        <AccountRulesCard canManage />
        <BankAccountRulesCard canManage />
        <BankPartyRulesCard canManage />
      </>,
      'en',
    );

    // None of the rule lists should fire while org.slug !== route.slug.
    expect(state.queryCalls.some((c) => c.path === 'accountRules.list')).toBe(false);
    expect(state.queryCalls.some((c) => c.path === 'bankAccountRules.list')).toBe(false);
    expect(state.queryCalls.some((c) => c.path === 'bankPartyRules.list')).toBe(false);

    // Zero stale rows, zero add/remove/CSV actions while mismatched.
    expect(container.textContent).not.toContain('Tiền điện văn phòng');
    expect(container.textContent).not.toContain('Chi phí tài chính');
    expect(container.textContent).not.toContain('Công ty Điện lực Miền Nam');
    expect(container.querySelector('[data-testid="account-rules-export-csv"]')).toBeNull();
    expect(container.querySelector('[data-testid="bank-account-rules-export-csv"]')).toBeNull();
    expect(container.querySelector('[data-testid="bank-party-rules-export-csv"]')).toBeNull();
    expect(container.querySelector('[data-testid="account-rules-skeleton"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="bank-account-rules-skeleton"]')).not.toBeNull();

    // Also verify BankPartyRulesCard when expanded via #bank-party-rules fails closed on org mismatch.
    await domHarness.teardownScopedDom();
    state.hash = '#bank-party-rules';
    const partyMount = await mountNode(<BankPartyRulesCard canManage />, 'en');
    expect(partyMount.container.textContent).not.toContain('Công ty Điện lực Miền Nam');
    expect(partyMount.container.querySelector('[data-testid="bank-party-rules-export-csv"]')).toBeNull();
    expect(partyMount.container.querySelector('[data-testid="bank-party-rules-skeleton"]')).not.toBeNull();
  });

  it('passes active legalEntityId into orpc.accounts.list in AddKeywordRuleDialog for Global COA', async () => {
    state.routeParams = { slug: 'acme-us' };
    state.org = { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    state.legalEntityId = ENTITY_US;

    const { container } = await mountNode(<AddKeywordRuleDialog rules={[]} onClose={() => undefined} />, 'en');
    await waitUntil(() => container.textContent.includes('5100'), 'Global US entity COA loaded');

    expect(
      state.queryCalls.some(
        (call) =>
          call.path === 'accounts.list' &&
          typeof call.input === 'object' &&
          call.input !== null &&
          (call.input as { legalEntityId?: string }).legalEntityId === ENTITY_US,
      ),
    ).toBe(true);
    // Purchase direction on Global COA shows 5xxx expense/COGS and excludes 4xxx revenue.
    expect(container.textContent).toContain('5100 · Software Subscriptions');
    expect(container.textContent).not.toContain('4000 · Operating Revenue');
    expect(container.textContent).not.toContain('6422 · Chi phí quản lý doanh nghiệp');

    // Switching to Sale direction on Global COA shows 4xxx revenue and excludes 5xxx expense.
    const dirSelect = container.querySelector('[data-testid="account-rule-direction-select"]')!;
    await act(async () => {
      setSelectValue(dirSelect, 'sale');
    });
    expect(container.textContent).toContain('4000 · Operating Revenue');
    expect(container.textContent).not.toContain('5100 · Software Subscriptions');
  });

  it('resets filters, search, and open AddKeywordRuleDialog cleanly on [slug, entity.legalEntityId] switch', async () => {
    const { container, rerender } = await mountNode(<AccountRulesCard canManage />, 'en');
    await waitUntil(() => container.querySelector('[data-testid="account-rules-search"]') !== null, 'account rules mounted');

    const searchInput = container.querySelector('[data-testid="account-rules-search"]')!;
    const directionSelect = container.querySelector('[data-testid="account-rules-direction-filter"]')!;
    await act(async () => {
      setSelectValue(directionSelect, 'purchase');
      setInputValue(searchInput, 'dien');
    });
    expect(container.querySelector('ul')?.querySelectorAll('li')).toHaveLength(1);

    // Open the AddKeywordRuleDialog.
    const addBtn = container.querySelectorAll('button').find((btn) => btn.textContent === en.accountRules.addTitle)!;
    await act(async () => {
      clickNode(addBtn);
    });
    expect(container.querySelector('[data-testid="mock-form-dialog"]')).not.toBeNull();

    // Switch active legal entity -> filters, search, and open dialog must reset immediately.
    state.legalEntityId = ENTITY_US;
    await rerender(<AccountRulesCard canManage />);
    await waitUntil(() => container.querySelector('[data-testid="account-rules-search"]') !== null, 'rerendered after entity switch');

    expect(container.querySelector('[data-testid="mock-form-dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="account-rules-search"]')?.value).toBe('');
    expect(container.querySelector('ul')?.querySelectorAll('li')).toHaveLength(2);
  });

  it('resets search and inline remove confirmation on BankAccountRulesCard and BankPartyRulesCard when slug changes', async () => {
    state.hash = '#bank-account-rules';
    const { container, rerender } = await mountNode(<BankAccountRulesCard canManage />, 'en');
    await waitUntil(() => container.querySelector('[data-testid="bank-account-rules-search"]') !== null, 'bank account rules mounted');

    const searchInput = container.querySelector('[data-testid="bank-account-rules-search"]')!;
    await act(async () => {
      setInputValue(searchInput, '635');
    });
    expect(container.querySelector('ul')?.querySelectorAll('li')).toHaveLength(1);

    const removeBtn = container.querySelector('button[aria-label="Remove the rule for account 635"]')!;
    await act(async () => {
      clickNode(removeBtn);
    });
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    // Switch tenant slug and match org -> search and inline confirmation alert must reset.
    state.routeParams = { slug: 'acme-us' };
    state.org = { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    state.qc.setQueryData(['org', 'get', null], state.org);
    await rerender(<BankAccountRulesCard canManage />);
    await waitUntil(() => container.querySelector('[data-testid="bank-account-rules-search"]') !== null, 'bank account rules after slug switch');

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[data-testid="bank-account-rules-search"]')?.value).toBe('');
    expect(container.querySelector('ul')?.querySelectorAll('li')).toHaveLength(2);

    // Repeat the same search + inline confirm reset check for BankPartyRulesCard.
    await domHarness.teardownScopedDom();
    state.hash = '#bank-party-rules';
    const partyMount = await mountNode(<BankPartyRulesCard canManage />, 'en');
    await waitUntil(
      () => partyMount.container.querySelector('[data-testid="bank-party-rules-search"]') !== null,
      'bank party rules mounted',
    );
    const partySearch = partyMount.container.querySelector('[data-testid="bank-party-rules-search"]')!;
    await act(async () => {
      setInputValue(partySearch, '4455');
    });
    expect(partyMount.container.querySelector('ul')?.querySelectorAll('li')).toHaveLength(1);
    const partyRemove = partyMount.container.querySelector('button[aria-label="Remove the rule matching Công ty Điện lực Miền Nam"]')!;
    await act(async () => {
      clickNode(partyRemove);
    });
    expect(partyMount.container.querySelector('[role="alert"]')).not.toBeNull();

    state.routeParams = { slug: 'acme-vn' };
    state.org = { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    state.qc.setQueryData(['org', 'get', null], state.org);
    await partyMount.rerender(<BankPartyRulesCard canManage />);
    await waitUntil(
      () => partyMount.container.querySelector('[data-testid="bank-party-rules-search"]') !== null,
      'bank party rules after slug switch',
    );
    expect(partyMount.container.querySelector('[role="alert"]')).toBeNull();
    expect(partyMount.container.querySelector('[data-testid="bank-party-rules-search"]')?.value).toBe('');
    expect(partyMount.container.querySelector('ul')?.querySelectorAll('li')).toHaveLength(2);
  });

  it('reads live search synchronously at CSV click time and exports formula-safe privacy-safe CSV on all 3 cards', async () => {
    state.hash = '#bank-party-rules';
    const { container } = await mountNode(
      <>
        <AccountRulesCard canManage={false} />
        <BankPartyRulesCard canManage={false} />
      </>,
      'en',
    );
    await waitUntil(
      () =>
        container.querySelector('[data-testid="account-rules-export-csv"]') !== null &&
        container.querySelector('[data-testid="bank-party-rules-export-csv"]') !== null,
      'CSV buttons rendered for read-only viewer',
    );

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origCreateElement = document.createElement.bind(document);
    const blobs: Blob[] = [];
    const filenames: string[] = [];

    const createSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          filenames.push(node.download ?? '');
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);

    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      blobs.push(blob as Blob);
      return `blob:test-${blobs.length}`;
    });
    URL.revokeObjectURL = vi.fn();

    try {
      // Mutate DOM input value synchronously right before click without waiting for deferred render.
      const accountSearch = container.querySelector('[data-testid="account-rules-search"]')!;
      fakeValueSetter.call(accountSearch, '5113');
      const accountCsvBtn = container.querySelector('[data-testid="account-rules-export-csv"]')!;
      await act(async () => {
        clickNode(accountCsvBtn);
      });

      const partySearch = container.querySelector('[data-testid="bank-party-rules-search"]')!;
      fakeValueSetter.call(partySearch, '4455');
      const partyCsvBtn = container.querySelector('[data-testid="bank-party-rules-export-csv"]')!;
      await act(async () => {
        clickNode(partyCsvBtn);
      });

      expect(blobs).toHaveLength(2);
      expect(filenames[0]).toContain('account-rules-audit.csv');
      expect(filenames[1]).toContain('bank-party-rules-audit.csv');

      const readBlobUtf8WithBom = async (blob: Blob): Promise<string> =>
        new TextDecoder('utf-8', { ignoreBOM: true }).decode(await blob.arrayBuffer());

      const accountCsvText = await readBlobUtf8WithBom(blobs[0]!);
      expect(accountCsvText.startsWith(ACCOUNTING_RULES_CSV_UTF8_BOM)).toBe(true);
      expect(accountCsvText).toContain('"5113"');
      expect(accountCsvText).toContain('"\'=CMD|""/C calc""!A0"');
      expect(accountCsvText).not.toContain('"6422"');

      const partyCsvText = await readBlobUtf8WithBom(blobs[1]!);
      expect(partyCsvText.startsWith(ACCOUNTING_RULES_CSV_UTF8_BOM)).toBe(true);
      expect(partyCsvText).toContain('"********4455"');
      expect(partyCsvText).toContain('"BN00101"');
      expect(partyCsvText).not.toContain('BN00102');
    } finally {
      createSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }

    // Exercise BankAccountRulesCard live synchronous search + CSV click export as well.
    await domHarness.teardownScopedDom();
    state.hash = '#bank-account-rules';
    const bankAccountMount = await mountNode(<BankAccountRulesCard canManage={false} />, 'en');
    await waitUntil(
      () => bankAccountMount.container.querySelector('[data-testid="bank-account-rules-export-csv"]') !== null,
      'bank account CSV button rendered',
    );
    const origCreateEl2 = document.createElement.bind(document);
    const baBlobs: Blob[] = [];
    const baFilenames: string[] = [];
    const createSpy2 = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateEl2(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          baFilenames.push(node.download ?? '');
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      baBlobs.push(blob as Blob);
      return `blob:ba-test-${baBlobs.length}`;
    });
    URL.revokeObjectURL = vi.fn();
    try {
      const baSearch = bankAccountMount.container.querySelector('[data-testid="bank-account-rules-search"]')!;
      fakeValueSetter.call(baSearch, '6425');
      const baCsvBtn = bankAccountMount.container.querySelector('[data-testid="bank-account-rules-export-csv"]')!;
      await act(async () => {
        clickNode(baCsvBtn);
      });
      expect(baBlobs).toHaveLength(1);
      expect(baFilenames[0]).toContain('bank-account-rules-audit.csv');
      const baCsvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await baBlobs[0]!.arrayBuffer());
      expect(baCsvText.startsWith(ACCOUNTING_RULES_CSV_UTF8_BOM)).toBe(true);
      expect(baCsvText).toContain('"6425"');
      expect(baCsvText).toContain('"\'+Phí chuyển khoản"');
      expect(baCsvText).not.toContain('"635"');
    } finally {
      createSpy2.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('enforces WCAG 2.5.3 verbatim visible-text prefix, >=44px targets, tabular-nums, EN/VI parity, and Vy-only / AGPL guardrails', () => {
    // 1:1 EN/VI key parity + zero em dashes + WCAG 2.5.3 prefix verification.
    expect(Object.keys(en.financeRules.search).sort()).toEqual(Object.keys(viMessages.financeRules.search).sort());
    expect(Object.keys(en.financeRules.csv).sort()).toEqual(Object.keys(viMessages.financeRules.csv).sort());
    expect(Object.keys(en.financeRules.csv.headers).sort()).toEqual(Object.keys(viMessages.financeRules.csv.headers).sort());
    expect(Object.keys(en.financeRules.csv.kinds).sort()).toEqual(Object.keys(viMessages.financeRules.csv.kinds).sort());

    for (const msgs of [en.financeRules, viMessages.financeRules] as const) {
      expect(msgs.csv.exportAccountRulesAria.startsWith(msgs.csv.export)).toBe(true);
      expect(msgs.csv.exportBankAccountRulesAria.startsWith(msgs.csv.export)).toBe(true);
      expect(msgs.csv.exportBankPartyRulesAria.startsWith(msgs.csv.export)).toBe(true);
      expect(msgs.search.clearBankAccountRulesAria.startsWith(msgs.search.clear)).toBe(true);
      expect(msgs.search.clearBankPartyRulesAria.startsWith(msgs.search.clear)).toBe(true);
      expect(JSON.stringify(msgs)).not.toContain('—');
    }

    // Seed caches for SSR check in both EN and VI.
    state.qc.setQueryData(['org', 'get', null], state.org);
    state.qc.setQueryData(['accountRules', 'list', { legalEntityId: ENTITY_VN }], SAMPLE_ACCOUNT_RULES);
    state.qc.setQueryData(['bankAccountRules', 'list', { legalEntityId: ENTITY_VN }], SAMPLE_BANK_ACCOUNT_RULES);
    state.qc.setQueryData(['bankPartyRules', 'list', { legalEntityId: ENTITY_VN }], SAMPLE_BANK_PARTY_RULES);

    for (const [locale, msgs] of [
      ['en', en],
      ['vi', viMessages],
    ] as const) {
      state.hash = '#bank-account-rules';
      const accountHtml = renderSsr(<AccountRulesCard canManage />, locale);
      const bankAccountHtml = renderSsr(<BankAccountRulesCard canManage />, locale);
      state.hash = '#bank-party-rules';
      const bankPartyHtml = renderSsr(<BankPartyRulesCard canManage />, locale);

      for (const html of [accountHtml, bankAccountHtml, bankPartyHtml]) {
        expect(html).toContain('min-h-11');
        expect(html).toContain('tabular-nums');
        expect(html).toContain(msgs.financeRules.csv.export);
        expect(html).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
        expect(html).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
        expect(html).not.toMatch(/\bAn\s+Nh[àâ]n\b/i);
      }
    }

    // Verify zero em dashes or DOS/An Nhan branding in our new library source.
    const libSrc = readFileSync(new URL('../src/lib/accounting-rules-csv.ts', import.meta.url), 'utf8');
    expect(libSrc).not.toContain('—');
    expect(libSrc).not.toMatch(/\bAn\s+Nh[àâ]n\b/i);
  });
});
