// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Voided & Reversed Voucher Recovery Hub (#12207):
// - Vietnamese-diacritic-insensitive search across reference, counterparty, memo, reason, and entry IDs
// - Direct #entry-<reversalEntryId> Journal deep-link hash
// - Formula-safe RFC 4180 CRLF UTF-8 BOM CSV export with canonical decimal strings, filename sanitization,
//   and deferred URL.revokeObjectURL cleanup
// - accounting-motion classes, role="status" aria-live="polite" result count, >= 44px mobile targets,
//   full vi/en i18n parity, AI-off & Vy-only guardrails.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinanceRecoveryVoidedListResult, VoucherRecoveryItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  VOUCHER_RECOVERY_CSV_REVOKE_DELAY_MS,
  VOUCHER_RECOVERY_CSV_UTF8_BOM,
  buildVoucherRecoveryCsv,
  downloadVoucherRecoveryCsv,
  escapeVoucherRecoveryCsvCell,
  filterVoucherRecoveryItems,
  formatVoucherRecoveryDecimalCell,
  neutralizeVoucherRecoveryCsvFormula,
  normalizeVoucherRecoverySearchText,
  sanitizeVoucherRecoveryCsvFilename,
  voucherRecoveryCsvFilename,
  type VoucherRecoveryCsvLabels,
} from '../src/lib/voucher-recovery-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  result: null as FinanceRecoveryVoidedListResult | null,
  capturedLinks: [] as Array<{
    to?: string | undefined;
    hash?: string | undefined;
    search?: Record<string, unknown> | undefined;
    testId?: string | undefined;
  }>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: 'demo-org' }),
    useNavigate: () => vi.fn(),
    Link: ({
      children,
      to,
      hash,
      search,
      className,
      'aria-label': ariaLabel,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to?: string;
      hash?: string | undefined;
      search?: Record<string, unknown> | undefined;
      className?: string;
      'aria-label'?: string;
      'data-testid'?: string;
    }) => {
      testState.capturedLinks.push({ to, hash, search, testId });
      const baseHref = typeof to === 'string' ? to : '#';
      const href = hash ? `${baseHref}#${hash}` : baseHref;
      return (
        <a
          href={href}
          className={className}
          aria-label={ariaLabel}
          data-hash={hash ?? ''}
          data-testid={testId}
        >
          {children}
        </a>
      );
    },
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: '0190a000-0000-7000-8000-000000000001',
    entities: [],
  }),
}));

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((next: string) => void) | undefined }>({
    value: '',
  });
  return {
    Tabs: ({
      value = '',
      onValueChange,
      children,
      ...rest
    }: {
      value?: string | undefined;
      onValueChange?: ((next: string) => void) | undefined;
      children?: ReactNode;
      [k: string]: unknown;
    }) =>
      h(
        TabsCtx.Provider,
        { value: { value, onValueChange } },
        h('div', { 'data-slot': 'tabs', ...rest }, children),
      ),
    TabsList: ({
      children,
      variant: _variant,
      ...rest
    }: {
      children?: ReactNode;
      variant?: string;
      [k: string]: unknown;
    }) => h('div', { role: 'tablist', 'data-slot': 'tabs-list', ...rest }, children),
    TabsTrigger: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value,
          'data-slot': 'tabs-trigger',
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
    TabsContent: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      return ctx.value === value
        ? h('div', { role: 'tabpanel', 'data-slot': 'tabs-content', ...rest }, children)
        : null;
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: async () =>
              path[0] === 'org' && path[1] === 'get'
                ? { slug: 'demo-org', localizationPack: 'vn', baseCurrency: 'VND' }
                : testState.result,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({ mutationFn: async () => ({}), ...opts });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    errorMessage: String,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VoucherRecoveryPage } = await import('../src/routes/voucher-recovery.tsx');

const EN_CSV_LABELS: VoucherRecoveryCsvLabels = {
  headers: { ...en.voucherRecovery.csv.headers },
  itemKind: { ...en.voucherRecovery.itemKind },
};

function makeItem(overrides: Partial<VoucherRecoveryItem>): VoucherRecoveryItem {
  return {
    id: '0190a000-0000-7000-8000-000000000101',
    kind: 'cash_voucher',
    reference: 'PC-2026-001',
    voucherDate: '2026-11-15',
    reversedDate: '2026-11-20',
    reversedAt: '2026-11-20T08:00:00.000Z',
    reversalEntryId: '0190a000-0000-7000-8000-000000000201',
    originalEntryId: '0190a000-0000-7000-8000-000000000301',
    amount: '1500000',
    currency: 'VND',
    partyId: null,
    partyName: 'Công ty TNHH Đà Nẵng',
    originalMemo: 'Chi tiền văn phòng phẩm tháng 11',
    reason: 'Nhập sai số tiền thuế GTGT',
    recoveryMemo: 'Lập lại từ PC-2026-001',
    direction: null,
    voucherType: 'cash_payment',
    cashAccount: '1111',
    ...overrides,
  };
}

function makeSeedResult(items: VoucherRecoveryItem[]): FinanceRecoveryVoidedListResult {
  return {
    legalEntityId: '0190a000-0000-7000-8000-000000000001',
    days: 90,
    kind: 'all',
    counts: {
      total: items.length,
      document: items.filter((item) => item.kind === 'document').length,
      cashVoucher: items.filter((item) => item.kind === 'cash_voucher').length,
      journalVoucher: items.filter((item) => item.kind === 'journal_voucher').length,
    },
    items,
  };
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

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return findAllNodes(root, (n) => n.getAttribute('data-testid') === testId)[0] ?? null;
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'search';
  }
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function collectLeafEntries(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out.push([fullKey, value]);
    } else if (value && typeof value === 'object') {
      out.push(...collectLeafEntries(value as Record<string, unknown>, fullKey));
    }
  }
  return out.sort(([a], [b]) => a.localeCompare(b));
}

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
}

describe('voucher recovery search & normalization (#12207)', () => {
  const cashItem = makeItem({});
  const saleInvoice = makeItem({
    id: '0190a000-0000-7000-8000-000000000102',
    kind: 'document',
    direction: 'sale',
    voucherType: null,
    cashAccount: null,
    reference: 'HD-2026-088',
    reversalEntryId: '0190a000-0000-7000-8000-000000000202',
    originalEntryId: '0190a000-0000-7000-8000-000000000302',
    partyName: 'Nguyễn Minh Quân',
    originalMemo: 'Bán hàng đợt 2',
    reason: 'Hủy hóa đơn điều chỉnh thuế suất',
    recoveryMemo: 'Xuất lại HD-2026-088',
  });
  const journalItem = makeItem({
    id: '0190a000-0000-7000-8000-000000000103',
    kind: 'journal_voucher',
    direction: null,
    voucherType: null,
    cashAccount: null,
    reference: 'NVK-2026-019',
    reversalEntryId: '0190a000-0000-7000-8000-000000000203',
    originalEntryId: null,
    partyName: null,
    originalMemo: 'Kết chuyển chi phí khấu hao',
    reason: 'Đảo bút toán chọn nhầm kỳ',
    recoveryMemo: 'Ghi lại NVK-2026-019',
  });

  const fixture = [cashItem, saleInvoice, journalItem];

  it('folds Vietnamese diacritics, đ/Đ, case, and whitespace cleanly', () => {
    expect(normalizeVoucherRecoverySearchText('  Công ty   TNHH Đà Nẵng  ')).toBe(
      'cong ty tnhh da nang',
    );
    expect(normalizeVoucherRecoverySearchText('Đảo Bút Toán')).toBe('dao but toan');
  });

  it('matches reference, counterparty, memo, reason, and entry IDs with Vietnamese diacritic insensitivity', () => {
    expect(filterVoucherRecoveryItems(fixture, 'all', 'pc-2026-001')).toEqual([cashItem]);
    expect(filterVoucherRecoveryItems(fixture, 'all', 'da nang')).toEqual([cashItem]);
    expect(filterVoucherRecoveryItems(fixture, 'all', 'nguyen minh quan')).toEqual([saleInvoice]);
    expect(filterVoucherRecoveryItems(fixture, 'all', 'dieu chinh thue suat')).toEqual([saleInvoice]);
    expect(filterVoucherRecoveryItems(fixture, 'all', 'dao but toan')).toEqual([journalItem]);
    expect(filterVoucherRecoveryItems(fixture, 'all', 'khau hao')).toEqual([journalItem]);
    expect(filterVoucherRecoveryItems(fixture, 'all', '000000000202')).toEqual([saleInvoice]);
    expect(filterVoucherRecoveryItems(fixture, 'all', '000000000301')).toEqual([cashItem]);
    expect(filterVoucherRecoveryItems(fixture, 'all', '000000000103')).toEqual([journalItem]);
    // Multi-token search across counterparty + reason
    expect(filterVoucherRecoveryItems(fixture, 'all', 'da nang sai so tien')).toEqual([cashItem]);
  });

  it('combines kind tab filter cleanly with text search', () => {
    expect(filterVoucherRecoveryItems(fixture, 'document', 'da nang')).toEqual([]);
    expect(filterVoucherRecoveryItems(fixture, 'document', 'thue suat')).toEqual([saleInvoice]);
    expect(filterVoucherRecoveryItems(fixture, 'cash_voucher', '   ')).toEqual([cashItem]);
    expect(filterVoucherRecoveryItems(fixture, 'journal_voucher', 'nvk-2026')).toEqual([journalItem]);
  });
});

describe('voucher recovery formula-safe CSV export (#12207)', () => {
  it('neutralizes spreadsheet formula triggers raw and after leading whitespace or invisible chars', () => {
    const dangerousInputs = [
      '=SUM(A1:A2)',
      '+1+1',
      '-2+3',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '   =CMD|" /C calc"!A0',
      '\n+HYPERLINK("https://evil.example")',
      '\u00A0-1+1',
      '\u200B=SUM(A1)',
      '\uFEFF\u200D+1+1',
      '\u2060@SUM(A1)',
      '\u00AD-1+1',
      '\u0000=1+1',
    ];
    for (const payload of dangerousInputs) {
      const neutralized = neutralizeVoucherRecoveryCsvFormula(payload);
      expect(neutralized).toBe(`'${payload}`);
      const escaped = escapeVoucherRecoveryCsvCell(payload);
      expect(escaped.startsWith(`"'`)).toBe(true);
      expect(escaped.endsWith('"')).toBe(true);
    }

    expect(neutralizeVoucherRecoveryCsvFormula('Công ty TNHH Đà Nẵng')).toBe(
      'Công ty TNHH Đà Nẵng',
    );
  });

  it('formats amounts as canonical decimal.js strings without float drift and neutralizes non-numeric payloads', () => {
    expect(formatVoucherRecoveryDecimalCell('1500000.00')).toBe('1500000');
    expect(formatVoucherRecoveryDecimalCell('12345678901234567890.50')).toBe(
      '12345678901234567890.5',
    );
    expect(formatVoucherRecoveryDecimalCell('-0.00')).toBe('0');
    expect(formatVoucherRecoveryDecimalCell('0.10')).toBe('0.1');
    expect(formatVoucherRecoveryDecimalCell('-250000.2500')).toBe('-250000.25');
    expect(formatVoucherRecoveryDecimalCell('')).toBe('');
    expect(formatVoucherRecoveryDecimalCell(null)).toBe('');
    expect(formatVoucherRecoveryDecimalCell('=1+1')).toBe(`"'=1+1"`);
    expect(formatVoucherRecoveryDecimalCell('+1500000')).toBe(`"'+1500000"`);
    expect(formatVoucherRecoveryDecimalCell('\u200B=SUM(A1)')).toBe(`"'\u200B=SUM(A1)"`);
  });

  it('builds RFC 4180 CRLF UTF-8 BOM CSV with escaped quotes, commas, newlines, and formula neutralization', () => {
    const item = makeItem({
      reference: 'PC-2026-009',
      partyName: '\u200B=CMD|" /C calc"!A0',
      originalMemo: 'Line 1, "quoted"\nLine 2; =1+1',
      reason: '  +HYPERLINK("https://example.com")',
      amount: '15000000.50',
    });

    const csv = buildVoucherRecoveryCsv([item], EN_CSV_LABELS);
    expect(csv.startsWith(VOUCHER_RECOVERY_CSV_UTF8_BOM)).toBe(true);
    expect(csv).toContain('\r\n');
    const withoutBom = csv.slice(1);
    const [headerLine, ...rest] = withoutBom.split('\r\n');
    const body = rest.join('\r\n');

    expect(headerLine).toContain('"Reference"');
    expect(headerLine).toContain('"Reversal journal entry ID"');
    expect(body).toContain('"PC-2026-009"');
    expect(body).toContain(`"'\u200B=CMD|"" /C calc""!A0"`);
    expect(body).toContain('"Line 1, ""quoted""\nLine 2; =1+1"');
    expect(body).toContain(`"'  +HYPERLINK(""https://example.com"")"`);
    expect(body).toContain(',15000000.5,');
    expect(body).toContain(`"${item.reversalEntryId}"`);
  });

  it('sanitizes filenames against diacritics, spaces, and path traversal', () => {
    expect(
      voucherRecoveryCsvFilename({
        orgSlug: '../../Công Ty/Đà Nẵng?!',
        days: 90,
        kind: 'cash_voucher',
        dateStr: '2026-12-23',
      }),
    ).toBe('cong-ty-da-nang-voucher-recovery-cash-voucher-90d-2026-12-23.csv');

    expect(sanitizeVoucherRecoveryCsvFilename('   ///   ')).toBe('voucher-recovery-audit.csv');
  });

  it('defers URL.revokeObjectURL on download success and revokes immediately when click throws', async () => {
    vi.useFakeTimers();
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    try {
      const createUrlSpy = vi
        .spyOn(URL, 'createObjectURL')
        .mockReturnValue('blob:voucher-recovery-1');
      const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
      const clickSpy = vi.fn();
      let createdAnchor: (FakeDomNode & { download?: string; click?: () => void }) | null = null;
      const origCreate = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
        const el = origCreate(tag) as unknown as FakeDomNode & {
          download?: string;
          click?: () => void;
        };
        if (tag.toLowerCase() === 'a') {
          el.click = clickSpy;
          createdAnchor = el;
        }
        return el as unknown as HTMLElement;
      }) as typeof document.createElement);

      downloadVoucherRecoveryCsv('../bad name.csv', `${VOUCHER_RECOVERY_CSV_UTF8_BOM}"a"\r\n"b"`);

      expect(createUrlSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect((createdAnchor as { download?: string } | null)?.download).toBe('bad-name.csv');
      expect(revokeUrlSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(VOUCHER_RECOVERY_CSV_REVOKE_DELAY_MS);
      expect(revokeUrlSpy).toHaveBeenCalledWith('blob:voucher-recovery-1');

      // When click() throws, URL is revoked immediately in finally
      clickSpy.mockImplementationOnce(() => {
        throw new Error('blocked');
      });
      createUrlSpy.mockReturnValueOnce('blob:voucher-recovery-err');
      expect(() => downloadVoucherRecoveryCsv('audit.csv', 'x')).toThrow('blocked');
      expect(revokeUrlSpy).toHaveBeenCalledWith('blob:voucher-recovery-err');
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      await harness.teardownScopedDom();
    }
  });
});

describe('VoucherRecoveryPage SSR, deep-link, interactive search/CSV, and guardrails (#12207)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    testState.qc.clear();
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'demo-org',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
    testState.result = null;
    testState.capturedLinks = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await harness.teardownScopedDom();
  });

  it('renders Journal #entry-<id> deep-link, search bar, polite result count, motion classes, and 44px targets', () => {
    const item = makeItem({});
    const seeded = makeSeedResult([item]);
    testState.qc.setQueryData(
      [
        'financeRecovery',
        'voidedList',
        { days: 90, kind: 'all', limit: 200, legalEntityId: '0190a000-0000-7000-8000-000000000001' },
      ],
      seeded,
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <VoucherRecoveryPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain(`data-hash="entry-${item.reversalEntryId}"`);
    expect(html).toContain(`href="/$slug/journal#entry-${item.reversalEntryId}"`);
    const inspectLink = testState.capturedLinks.find(
      (link) => link.testId === `recovery-inspect-${item.id}`,
    );
    expect(inspectLink?.hash).toBe(`entry-${item.reversalEntryId}`);
    expect(inspectLink?.search).toEqual({ from: item.reversedDate, to: item.reversedDate });
    expect(html).toContain('data-testid="recovery-search-input"');
    expect(html).toContain('data-testid="recovery-export-csv"');
    expect(html).toContain('data-testid="recovery-result-count"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('accounting-table-region');
    expect(html).toContain('accounting-panel-reveal');
    expect(html).toContain('accounting-entry-reveal');
    expect(html).toContain('min-h-11');
    // UI displays DD/MM/YYYY formatted dates, never raw ISO dates
    expect(html).toContain('15/11/2026');
    expect(html).toContain('20/11/2026');
    expect(html).not.toContain('2026-11-15');
    expect(html).not.toContain('2026-11-20');
    expect(html).not.toContain('data-testid="recovery-truncated-notice"');
  });

  it('shows truncation notice and uses counts.total in polite result count when counts.total > items.length', () => {
    const itemA = makeItem({});
    const itemB = makeItem({
      id: '0190a000-0000-7000-8000-000000000102',
      reference: 'PC-2026-002',
      reversalEntryId: '0190a000-0000-7000-8000-000000000202',
    });
    const truncatedSeed: FinanceRecoveryVoidedListResult = {
      legalEntityId: '0190a000-0000-7000-8000-000000000001',
      days: 90,
      kind: 'all',
      counts: { total: 240, document: 100, cashVoucher: 90, journalVoucher: 50 },
      items: [itemA, itemB],
    };
    testState.qc.setQueryData(
      [
        'financeRecovery',
        'voidedList',
        { days: 90, kind: 'all', limit: 200, legalEntityId: '0190a000-0000-7000-8000-000000000001' },
      ],
      truncatedSeed,
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <VoucherRecoveryPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="recovery-truncated-notice"');
    expect(html).toContain('Showing the newest 2 of 240 voided and reversed vouchers');
    expect(html).toContain('Showing 2 of 240 voided and reversed vouchers');
  });

  it('disables CSV export when there are no voided/reversed vouchers', () => {
    const seeded = makeSeedResult([]);
    testState.qc.setQueryData(
      [
        'financeRecovery',
        'voidedList',
        { days: 90, kind: 'all', limit: 200, legalEntityId: '0190a000-0000-7000-8000-000000000001' },
      ],
      seeded,
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <VoucherRecoveryPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="recovery-export-csv"|<button[^>]*data-testid="recovery-export-csv"[^>]*disabled=""/);
  });

  it('filters live via Vietnamese-diacritic-insensitive search, updates polite count, disables export on 0 matches, and exports filtered CSV', async () => {
    vi.useFakeTimers();
    const cashItem = makeItem({});
    const saleItem = makeItem({
      id: '0190a000-0000-7000-8000-000000000102',
      kind: 'document',
      direction: 'sale',
      voucherType: null,
      cashAccount: null,
      reference: 'HD-2026-088',
      reversalEntryId: '0190a000-0000-7000-8000-000000000202',
      originalEntryId: '0190a000-0000-7000-8000-000000000302',
      partyName: 'Nguyễn Minh Quân',
      originalMemo: 'Bán hàng đợt 2',
      reason: 'Điều chỉnh thuế suất',
      amount: '4200000.50',
    });
    const seeded = makeSeedResult([cashItem, saleItem]);
    testState.result = seeded;
    testState.qc.setQueryData(
      [
        'financeRecovery',
        'voidedList',
        { days: 90, kind: 'all', limit: 200, legalEntityId: '0190a000-0000-7000-8000-000000000001' },
      ],
      seeded,
    );

    const capturedBlobs: Blob[] = [];
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      return 'blob:recovery-filtered';
    });
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const clickSpy = vi.fn();
    let lastAnchor: (FakeDomNode & { download?: string; click?: () => void }) | null = null;
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreate(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = clickSpy;
        lastAnchor = node;
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <VoucherRecoveryPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    const searchInput = findByTestId(rootNode, 'recovery-search-input')!;
    const exportBtn = findByTestId(rootNode, 'recovery-export-csv')!;
    const statusCount = findByTestId(rootNode, 'recovery-result-count')!;

    expect(statusCount.textContent).toContain('Showing 2 of 2');
    expect(exportBtn.disabled).toBe(false);

    // Search Vietnamese text without diacritics -> matches saleItem only
    await act(async () => {
      setFakeInputValue(searchInput, 'minh quan thue suat');
    });

    expect(findByTestId(rootNode, 'recovery-result-count')!.textContent).toContain('Showing 1 of 2');
    expect(findByTestId(rootNode, `recovery-item-document-${saleItem.id}`)).not.toBeNull();
    expect(findByTestId(rootNode, `recovery-item-cash_voucher-${cashItem.id}`)).toBeNull();

    // Export CSV exports only the filtered row with UTF-8 BOM and canonical decimal
    await act(async () => {
      exportBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(createUrlSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect((lastAnchor as { download?: string } | null)?.download).toMatch(
      /^demo-org-voucher-recovery-all-90d-\d{4}-\d{2}-\d{2}\.csv$/,
    );
    expect(revokeUrlSpy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(VOUCHER_RECOVERY_CSV_REVOKE_DELAY_MS);
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:recovery-filtered');

    const rawBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
    expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes);
    expect(csvText.startsWith(VOUCHER_RECOVERY_CSV_UTF8_BOM)).toBe(true);
    expect(csvText).toContain('"HD-2026-088"');
    expect(csvText).toContain(',4200000.5,');
    expect(csvText).not.toContain('"PC-2026-001"');

    // Non-matching query disables CSV export and shows clear-filters CTA
    await act(async () => {
      setFakeInputValue(searchInput, 'khong-ton-tai-999');
    });

    expect(findByTestId(rootNode, 'recovery-result-count')!.textContent).toContain('Showing 0 of 2');
    expect(findByTestId(rootNode, 'recovery-export-csv')!.disabled).toBe(true);
    const clearFiltersBtn = findByTestId(rootNode, 'recovery-clear-filters')!;
    expect(clearFiltersBtn).not.toBeNull();

    // Clicking Clear filters restores all 2 items and re-enables CSV export
    await act(async () => {
      clearFiltersBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(findByTestId(rootNode, 'recovery-result-count')!.textContent).toContain('Showing 2 of 2');
    expect(findByTestId(rootNode, 'recovery-export-csv')!.disabled).toBe(false);

    await act(async () => {
      root.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('maintains 100% vi/en i18n parity and complies with Vy-only and AGPL vendor-neutral guardrails', () => {
    const enLeaves = collectLeafEntries(en.voucherRecovery as Record<string, unknown>);
    const viLeaves = collectLeafEntries(viMessages.voucherRecovery as Record<string, unknown>);

    expect(viLeaves.map(([k]) => k)).toEqual(enLeaves.map(([k]) => k));
    for (let i = 0; i < enLeaves.length; i += 1) {
      const [, enVal] = enLeaves[i]!;
      const [, viVal] = viLeaves[i]!;
      expect(placeholdersOf(viVal)).toEqual(placeholdersOf(enVal));
      expect(enVal).not.toMatch(/Hỏi Ly|Ask Ly|An Nhan|An Nhân|An Nhàn|\bDOS\b/i);
      expect(viVal).not.toMatch(/Hỏi Ly|Ask Ly|An Nhan|An Nhân|An Nhàn|\bDOS\b/i);
    }

    const routeSource = readFileSync(
      resolve(import.meta.dirname, '../src/routes/voucher-recovery.tsx'),
      'utf8',
    );
    expect(routeSource).toContain("{ hash: `entry-${item.reversalEntryId}` }");
    expect(routeSource).toContain('accounting-table-region');
    expect(routeSource).toContain('accounting-panel-reveal');
    expect(routeSource).toContain('accounting-entry-reveal');
    expect(routeSource).toContain('role="status"');
    expect(routeSource).toContain('aria-live="polite"');
    expect(routeSource).not.toMatch(/Hỏi Ly|Ask Ly|An Nhan|An Nhân|An Nhàn|\bDOS\b/);
  });
});
