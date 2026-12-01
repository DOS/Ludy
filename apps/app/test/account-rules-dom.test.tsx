// SPDX-License-Identifier: AGPL-3.0-only
// Mounted React DOM tests for AccountRulesCard direction and empty-state filtering (#1452):
// switching to 'sale' or 'purchase' with no matching rules and no party selected shows the
// direction-specific empty message (not a party-specific message), and clearFilter resets cleanly.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CategorizationRule } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  entityId: '00000000-0000-4000-8000-0000000000e1',
  rules: [] as CategorizationRule[],
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: state.entityId, ready: true }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts: { input?: unknown } = {}) => ({
            queryKey: [...path, opts.input ?? null],
            queryFn: async () => [...state.rules],
          });
        }
        if (prop === 'mutationOptions') return (opts: object = {}) => ({ mutationFn: async () => ({}), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.qc, errorMessage: (e: unknown) => String(e) };
});

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 tracks input/change events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AccountRulesCard } = await import('../src/routes/account-rules.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  // Update option.selected (keeping FakeDomNode._value empty) so React's updateOptions resets select.value cleanly.
  for (const opt of node.options) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function ruleItems(container: FakeDomNode): FakeDomNode[] {
  return container.querySelector('ul')?.querySelectorAll('li') ?? [];
}

const PURCHASE_RULES: CategorizationRule[] = [
  {
    id: 'p1',
    direction: 'purchase',
    vendor: null,
    matchKind: 'keyword',
    matchText: 'chiet khau',
    label: 'Chiết khấu',
    accountCode: '6422',
    confirmedBy: 'an@example.test',
    confirmedAt: '2026-11-20T00:00:00.000Z',
    sourceDocument: null,
    corrections: 0,
  },
  {
    id: 'p2',
    direction: 'purchase',
    vendor: { partyId: 'p-vnpt', name: 'VNPT Hà Nội' },
    matchKind: 'description',
    matchText: 'cuoc internet thang',
    label: 'Cước internet tháng 10/2026',
    accountCode: '6427',
    confirmedBy: 'an@example.test',
    confirmedAt: '2026-11-21T00:00:00.000Z',
    sourceDocument: null,
    corrections: 0,
  },
];

const SALE_RULES: CategorizationRule[] = [
  {
    id: 's1',
    direction: 'sale',
    vendor: { partyId: 'p-fpt', name: 'FPT Telecom' },
    matchKind: 'keyword',
    matchText: 'tu van',
    label: 'Tư vấn',
    accountCode: '5113',
    confirmedBy: 'an@example.test',
    confirmedAt: '2026-11-22T00:00:00.000Z',
    sourceDocument: null,
    corrections: 0,
  },
];

describe('AccountRulesCard direction filter empty state (#1452)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.rules = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mountCard(locale: 'vi' | 'en'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    state.qc.setQueryData(['accountRules', 'list', { legalEntityId: state.entityId }], [...state.rules]);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <AccountRulesCard canManage />
        </I18nProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
      await Promise.resolve();
    });
    return container;
  }

  it.each([
    ['en', en],
    ['vi', viMessages],
  ] as const)('shows filteredEmptySale instead of customer empty text when filtering purchase-only rules to sale (%s)', async (locale, msgs) => {
    state.rules = PURCHASE_RULES;
    const container = await mountCard(locale);
    const directionSelect = container.querySelector('select[data-testid="account-rules-direction-filter"]')!;
    const vendorSelect = container.querySelector('select[data-testid="account-rules-vendor-filter"]')!;

    expect(ruleItems(container)).toHaveLength(2);
    expect(container.querySelector('[data-testid="account-rules-filtered-empty"]')).toBeNull();
    expect(container.querySelector('[data-testid="account-rules-vendor-filter-clear"]')).toBeNull();

    // Even if a vendor filter was active first, switching to 'sale' resets validFilter to '' and shows the sales empty state.
    await act(async () => {
      setSelectValue(vendorSelect, 'p-vnpt');
    });
    expect(ruleItems(container)).toHaveLength(1);

    await act(async () => {
      setSelectValue(directionSelect, 'sale');
    });

    expect(ruleItems(container)).toHaveLength(0);
    expect(vendorSelect.value).toBe('');
    const emptyEl = container.querySelector('[data-testid="account-rules-filtered-empty"]');
    expect(emptyEl).not.toBeNull();
    expect(emptyEl!.textContent).toBe(msgs.accountRules.filteredEmptySale);
    expect(emptyEl!.textContent).not.toBe(msgs.accountRules.filteredEmptyCustomer);

    const clearBtn = container.querySelector('button[data-testid="account-rules-vendor-filter-clear"]');
    expect(clearBtn).not.toBeNull();
    await act(async () => {
      clickNode(clearBtn!);
    });

    expect(directionSelect.value).toBe('');
    expect(vendorSelect.value).toBe('');
    expect(ruleItems(container)).toHaveLength(2);
    expect(container.querySelector('[data-testid="account-rules-filtered-empty"]')).toBeNull();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(vendorSelect);
  });

  it.each([
    ['en', en],
    ['vi', viMessages],
  ] as const)('shows filteredEmptyPurchase instead of vendor empty text when filtering sales-only rules to purchase (%s)', async (locale, msgs) => {
    state.rules = SALE_RULES;
    const container = await mountCard(locale);
    const directionSelect = container.querySelector('select[data-testid="account-rules-direction-filter"]')!;

    expect(ruleItems(container)).toHaveLength(1);

    await act(async () => {
      setSelectValue(directionSelect, 'purchase');
    });

    expect(ruleItems(container)).toHaveLength(0);
    const emptyEl = container.querySelector('[data-testid="account-rules-filtered-empty"]');
    expect(emptyEl).not.toBeNull();
    expect(emptyEl!.textContent).toBe(msgs.accountRules.filteredEmptyPurchase);
    expect(emptyEl!.textContent).not.toBe(msgs.accountRules.filteredEmpty);

    const clearBtn = container.querySelector('button[data-testid="account-rules-vendor-filter-clear"]')!;
    await act(async () => {
      clickNode(clearBtn);
    });
    expect(directionSelect.value).toBe('');
    expect(ruleItems(container)).toHaveLength(1);
  });

  it('filters mixed rules cleanly by direction and party without showing an empty state when matches exist', async () => {
    state.rules = [...PURCHASE_RULES, ...SALE_RULES];
    const container = await mountCard('en');
    const directionSelect = container.querySelector('select[data-testid="account-rules-direction-filter"]')!;
    const vendorSelect = container.querySelector('select[data-testid="account-rules-vendor-filter"]')!;

    expect(ruleItems(container)).toHaveLength(3);

    await act(async () => {
      setSelectValue(directionSelect, 'sale');
    });
    expect(ruleItems(container)).toHaveLength(1);
    expect(container.textContent).toContain('FPT Telecom');
    expect(container.querySelector('[data-testid="account-rules-filtered-empty"]')).toBeNull();

    await act(async () => {
      setSelectValue(vendorSelect, 'p-fpt');
    });
    expect(ruleItems(container)).toHaveLength(1);

    // Switching to purchase drops the customer filter and shows purchase rules.
    await act(async () => {
      setSelectValue(directionSelect, 'purchase');
    });
    expect(vendorSelect.value).toBe('');
    expect(ruleItems(container)).toHaveLength(2);
    expect(container.textContent).toContain('VNPT Hà Nội');
    expect(container.querySelector('[data-testid="account-rules-filtered-empty"]')).toBeNull();
  });
});
