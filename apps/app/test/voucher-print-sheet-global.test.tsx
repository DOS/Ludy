// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM and guardrail tests for #12382: VoucherPrintSheet Global pack parity,
// fail-closed orgMatchesSlug guard, Vietnam TT133/TT99 zero-regression, 44px touch targets,
// WCAG 2.5.3 Label in Name, and 1:1 en.ts / vi.ts key parity.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinanceVoucherPrintPayloadResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'global-co' as string | undefined,
  org: { slug: 'global-co', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' } as Record<string, unknown> | null,
  orgPending: false,
  printPayload: vi.fn<(input: { id: string }) => Promise<FinanceVoucherPrintPayloadResult>>(),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: testState.slug }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: async () => {
                if (joined === 'org.get') {
                  return testState.orgPending ? new Promise(() => undefined) : testState.org;
                }
                if (joined === 'vouchers.printPayload') {
                  return testState.printPayload(opts?.input as { id: string });
                }
                return null;
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      vouchers: {
        printPayload: (input: { id: string }) => testState.printPayload(input),
      },
    },
    queryClient: testState.qc,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VOUCHER_TEMPLATE_TITLE_KEYS, VoucherPrintSheet } = await import('../src/components/voucher-print-sheet.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

async function flushDom(delayMs = 10): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, delayMs));
}

function makeGlobalPayload(
  template: FinanceVoucherPrintPayloadResult['template'],
  overrides: Partial<FinanceVoucherPrintPayloadResult> = {},
): FinanceVoucherPrintPayloadResult {
  return {
    template,
    companyName: 'Global Operations LLC',
    companyTaxCode: 'US-99-1234567',
    companyAddress: '500 Market St, San Francisco, CA',
    voucherCode: 'CR-00012',
    voucherDate: '2026-12-15',
    partyName: 'Northwind Traders (Attn: Jane Doe)',
    partyAddress: '100 Main St, Austin, TX',
    reason: 'Customer invoice settlement',
    totalAmount: '1234.56',
    currency: 'USD',
    amountInWords: 'One thousand two hundred thirty-four US dollars and fifty-six cents',
    lines: [
      {
        debitAccount: '1010',
        creditAccount: '1100',
        amount: '1134.56',
        currency: 'USD',
        memo: 'Collect INV-42',
      },
      {
        debitAccount: '1100',
        creditAccount: '2200',
        amount: '100.00',
        currency: 'USD',
        memo: 'Sales Tax / VAT',
      },
    ],
    signatures: ['Payer', 'Prepared By', 'Cashier', 'Chief Accountant', 'Director'],
    draftWatermark: false,
    ...overrides,
  };
}

function makeVnPayload(
  template: FinanceVoucherPrintPayloadResult['template'],
  overrides: Partial<FinanceVoucherPrintPayloadResult> = {},
): FinanceVoucherPrintPayloadResult {
  return {
    template,
    companyName: 'Cửa hàng Hoa Mai',
    companyTaxCode: '0109999999',
    companyAddress: 'Hà Nội',
    voucherCode: 'PT00001',
    voucherDate: '2026-12-15',
    partyName: 'Công ty TNHH Minh Ánh (Ng: Nguyễn Văn An)',
    partyAddress: 'TP.HCM',
    reason: 'Thu tiền bán hàng',
    totalAmount: '1500000',
    currency: 'VND',
    amountInWords: 'Một triệu năm trăm nghìn đồng chẵn',
    lines: [
      {
        debitAccount: '1111',
        creditAccount: '131',
        amount: '1500000',
        currency: 'VND',
        memo: 'Thu nợ khách hàng',
      },
    ],
    signatures: ['Người nộp tiền', 'Người lập phiếu', 'Thủ quỹ', 'Kế toán trưởng', 'Giám đốc'],
    draftWatermark: false,
    ...overrides,
  };
}

describe('VoucherPrintSheet Global & VN parity (#12382)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.qc.clear();
    testState.slug = 'global-co';
    testState.orgPending = false;
    testState.org = { slug: 'global-co', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    testState.printPayload.mockReset();
  });

  afterEach(async () => {
    setActiveLocale('vi');
    delete (globalThis as Record<string, unknown>).print;
    vi.useRealTimers();
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  function renderTree(id: string, label: string, locale: 'en' | 'vi', currency: string) {
    setActiveLocale(locale);
    return (
      <QueryClientProvider client={testState.qc}>
        <OrgCurrencyProvider currency={currency}>
          <I18nProvider>
            <VoucherPrintSheet id={id} label={label} />
          </I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>
    );
  }

  it('renders localized human-readable headings (never raw 01-TT/02-TT/UNC/01-VT/02-VT) and English blocks for Global orgs', async () => {
    const body = domHarness.installScopedDom();
    const afterPrintListeners: Array<() => void> = [];
    const origAddEventListener = window.addEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation(((type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      if (type === 'afterprint' && typeof fn === 'function') {
        afterPrintListeners.push(fn as () => void);
      }
      return origAddEventListener(type, fn, opts);
    }) as typeof window.addEventListener);
    const printSpy = vi.fn();
    (globalThis as Record<string, unknown>).print = printSpy;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const cases: ReadonlyArray<{
      template: FinanceVoucherPrintPayloadResult['template'];
      enTitle: string;
      viTitle: string;
    }> = [
      { template: '01-TT', enTitle: 'Cash Receipt Voucher', viTitle: 'Phiếu thu' },
      { template: '02-TT', enTitle: 'Cash Payment Voucher', viTitle: 'Phiếu chi' },
      { template: 'UNC', enTitle: 'Bank Transfer Order', viTitle: 'Ủy nhiệm chi' },
      { template: '01-VT', enTitle: 'Goods Receipt Note', viTitle: 'Phiếu nhập kho' },
      { template: '02-VT', enTitle: 'Goods Issue Note', viTitle: 'Phiếu xuất kho' },
    ];

    for (const c of cases) {
      testState.qc.setQueryData(['org', 'get'], testState.org);
      testState.printPayload.mockResolvedValueOnce(makeGlobalPayload(c.template));
      await act(async () => {
        root.render(renderTree(`doc-${c.template}`, 'Print voucher', 'en', 'USD'));
        await flushDom();
      });

      const trigger = (container as unknown as FakeDomNode).querySelector('[data-testid="voucher-print-trigger"]');
      expect(trigger).not.toBeNull();
      expect(trigger!.disabled).toBe(false);
      expect(trigger!.className).toContain('min-h-11');
      // WCAG 2.5.3 Label in Name: no conflicting aria-label; visible text equals accessible name.
      expect(trigger!.getAttribute('aria-label')).toBeNull();
      expect(trigger!.textContent.trim()).toBe('Print voucher');

      await act(async () => {
        clickNode(trigger!);
        await flushDom(70);
      });

      const sheet = body.querySelector('[data-testid="voucher-print-sheet"]');
      expect(sheet, c.template).not.toBeNull();
      const h1 = sheet!.querySelector('[data-testid="voucher-print-heading"]');
      expect(h1?.textContent).toBe(c.enTitle);
      expect(h1?.textContent).not.toBe(c.template);

      const sheetText = sheet!.textContent;
      expect(sheetText).toContain(formatMoney('1234.56', 'en', 'USD'));
      expect(sheetText).toContain('One thousand two hundred thirty-four US dollars and fifty-six cents');
      expect(sheetText).toContain('Chief Accountant');
      expect(sheetText).toContain('Director');
      expect(sheetText).toContain('1010');
      expect(sheetText).toContain('2200');
      expect(sheetText).not.toMatch(/\b(01-TT|02-TT|UNC|01-VT|02-VT)\b/);
      expect(sheetText).not.toMatch(/Người nộp tiền|Kế toán trưởng|Thuế GTGT|đồng/i);

      // Re-render in VI locale for the same Global org: still renders human-readable localized title, never raw circular code.
      await act(async () => {
        root.render(renderTree(`doc-${c.template}`, 'In chứng từ', 'vi', 'USD'));
        await flushDom();
      });
      expect(body.querySelector('[data-testid="voucher-print-heading"]')?.textContent).toBe(c.viTitle);
      expect(body.querySelector('[data-testid="voucher-print-heading"]')?.textContent).not.toBe(c.template);

      // Verify afterprint cleans up the portal cleanly.
      expect(printSpy).toHaveBeenCalled();
      expect(afterPrintListeners.length).toBeGreaterThan(0);
      const cleanup = afterPrintListeners.at(-1)!;
      await act(async () => {
        cleanup();
        await flushDom();
      });
      expect(body.querySelector('[data-testid="voucher-print-sheet"]')).toBeNull();
    }

    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);
  });

  it('preserves 100% Vietnam TT133/TT99 circular template heading and Vietnamese labels for VN orgs', async () => {
    const body = domHarness.installScopedDom();
    const printSpy = vi.fn();
    (globalThis as Record<string, unknown>).print = printSpy;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    testState.slug = 'hoa-mai';
    testState.org = { slug: 'hoa-mai', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.printPayload.mockResolvedValueOnce(makeVnPayload('01-TT'));

    await act(async () => {
      root.render(renderTree('vn-1', 'In phiếu', 'vi', 'VND'));
      await flushDom();
    });

    const trigger = (container as unknown as FakeDomNode).querySelector('[data-testid="voucher-print-trigger"]');
    expect(trigger!.disabled).toBe(false);

    await act(async () => {
      clickNode(trigger!);
      await flushDom(70);
    });

    const sheet = body.querySelector('[data-testid="voucher-print-sheet"]');
    expect(sheet).not.toBeNull();
    expect(sheet!.querySelector('[data-testid="voucher-print-heading"]')?.textContent).toBe('01-TT');
    expect(sheet!.textContent).toContain('Một triệu năm trăm nghìn đồng chẵn');
    expect(sheet!.textContent).toContain('Người nộp tiền');
    expect(sheet!.textContent).toContain('Kế toán trưởng');
    expect(sheet!.textContent).toContain('Giám đốc');
    expect(sheet!.textContent).toContain(formatMoney('1500000', 'vi', 'VND'));
    expect(printSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);
  });

  it('guards fail-closed with orgMatchesSlug on slug mismatch, pending org, and tenant switch', async () => {
    const body = domHarness.installScopedDom();
    const printSpy = vi.fn();
    (globalThis as Record<string, unknown>).print = printSpy;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    // 1. Mismatched cached org (cached global-co while route slug is other-org) -> button disabled, no fetch.
    testState.slug = 'other-org';
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'global-co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });

    await act(async () => {
      root.render(renderTree('v-1', 'Print voucher', 'en', 'USD'));
      await flushDom();
    });

    const mismatchedTrigger = (container as unknown as FakeDomNode).querySelector('[data-testid="voucher-print-trigger"]');
    expect(mismatchedTrigger!.disabled).toBe(true);
    await act(async () => {
      clickNode(mismatchedTrigger!);
      await flushDom(70);
    });
    expect(testState.printPayload).not.toHaveBeenCalled();
    expect(body.querySelector('[data-testid="voucher-print-sheet"]')).toBeNull();

    // 2. Pending org query -> button disabled.
    testState.qc.clear();
    testState.slug = 'pending-org';
    testState.orgPending = true;
    await act(async () => {
      root.render(renderTree('v-1', 'Print voucher', 'en', 'USD'));
      await flushDom();
    });
    expect((container as unknown as FakeDomNode).querySelector('[data-testid="voucher-print-trigger"]')?.disabled).toBe(true);

    // 3. Switch org mid-print (both while fetch is in flight and during the 50ms print timer) -> cancels window.print() and clears portal.
    testState.orgPending = false;
    testState.slug = 'global-co';
    testState.org = { slug: 'global-co', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    testState.qc.setQueryData(['org', 'get'], testState.org);
    let resolveInFlight!: (payload: FinanceVoucherPrintPayloadResult) => void;
    testState.printPayload.mockImplementationOnce(
      () => new Promise<FinanceVoucherPrintPayloadResult>((res) => {
        resolveInFlight = res;
      }),
    );

    await act(async () => {
      root.render(renderTree('v-2', 'Print voucher', 'en', 'USD'));
      await flushDom();
    });
    vi.useFakeTimers();
    await act(async () => {
      clickNode((container as unknown as FakeDomNode).querySelector('[data-testid="voucher-print-trigger"]')!);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    // Resolve payload so the 50ms print timer is armed under fake timers (deterministic, never races CI clock).
    await act(async () => {
      resolveInFlight(makeGlobalPayload('02-TT'));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(body.querySelector('[data-testid="voucher-print-sheet"]')).not.toBeNull();
    // Switch slug before the 50ms print timer fires -> commit re-render + effect cleanup, then advance clock.
    testState.slug = 'another-org';
    await act(async () => {
      root.render(renderTree('v-2', 'Print voucher', 'en', 'USD'));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(100);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    vi.useRealTimers();
    expect(printSpy).not.toHaveBeenCalled();
    expect(body.querySelector('[data-testid="voucher-print-sheet"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);
  });

  it('shows accessible error alert with 44px Retry button and recovers on retry', async () => {
    const body = domHarness.installScopedDom();
    const printSpy = vi.fn();
    (globalThis as Record<string, unknown>).print = printSpy;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.printPayload
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce(makeGlobalPayload('UNC'));

    await act(async () => {
      root.render(renderTree('v-err', 'Print voucher', 'en', 'USD'));
      await flushDom();
    });

    await act(async () => {
      clickNode((container as unknown as FakeDomNode).querySelector('[data-testid="voucher-print-trigger"]')!);
      await flushDom();
    });

    const alert = (container as unknown as FakeDomNode).querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Network timeout');
    const retryBtn = (container as unknown as FakeDomNode).querySelector('[data-testid="voucher-print-retry"]');
    expect(retryBtn).not.toBeNull();
    expect(retryBtn!.className).toContain('min-h-11');
    expect(retryBtn!.textContent.trim()).toBe(en.voucherPrint.retry);
    expect(retryBtn!.getAttribute('aria-label')).toBeNull();

    await act(async () => {
      clickNode(retryBtn!);
      await flushDom(70);
    });

    expect((container as unknown as FakeDomNode).querySelector('[role="alert"]')).toBeNull();
    expect(body.querySelector('[data-testid="voucher-print-heading"]')?.textContent).toBe('Bank Transfer Order');
    expect(printSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);
  });
});

describe('Bilingual i18n parity and guardrails (#12382)', () => {
  function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
    const out: string[] = [];
    for (const [k, v] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        out.push(...leafKeys(v as Record<string, unknown>, next));
      } else {
        out.push(next);
      }
    }
    return out.sort();
  }

  it('maintains 100% 1:1 en.ts / vi.ts parity for voucherPrint and maps all 5 template codes', () => {
    expect(leafKeys(en.voucherPrint as unknown as Record<string, unknown>)).toEqual(
      leafKeys(viMessages.voucherPrint as unknown as Record<string, unknown>),
    );
    expect(Object.keys(VOUCHER_TEMPLATE_TITLE_KEYS).sort()).toEqual(['01-TT', '01-VT', '02-TT', '02-VT', 'UNC']);
    for (const titleKey of Object.values(VOUCHER_TEMPLATE_TITLE_KEYS)) {
      expect(en.voucherPrint.titles[titleKey], titleKey).toBeTruthy();
      expect(viMessages.voucherPrint.titles[titleKey], titleKey).toBeTruthy();
    }
    const copy = JSON.stringify([en.voucherPrint, viMessages.voucherPrint]);
    expect(copy).not.toMatch(/[\u2013\u2014]/);
    expect(copy).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)|Ask\s+(Ly|Uy|Dy|My|Ty)/i);
  });

  it('enforces SPDX line 1, 44px print targets, scope="col", zero em dashes, and zero coworker chat UI', () => {
    const files = [
      resolve(import.meta.dirname, '../src/components/voucher-print-sheet.tsx'),
      resolve(import.meta.dirname, './voucher-print-sheet-global.test.tsx'),
    ];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), file).toBe(true);
      expect(src, file).not.toMatch(/\u2014|Hỏi\s+(Ly|Uy|Dy|My|Ty)|Ask\s+(Ly|Uy|Dy|My|Ty)/i);
    }

    const sheetSrc = readFileSync(resolve(import.meta.dirname, '../src/components/voucher-print-sheet.tsx'), 'utf8');
    expect(sheetSrc).toContain('orgMatchesSlug');
    expect(sheetSrc).toContain('min-h-11');
    expect(sheetSrc).toContain('scope="col"');
    expect(sheetSrc).not.toContain('dongInWords');
  });
});
