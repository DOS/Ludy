// SPDX-License-Identifier: AGPL-3.0-only
// Settings org-identity mutations invalidate cached vouchers.printPayload (#14262):
// AddressField (org.setAddress), TaxCodeField (org.setTaxCode and registry onFillAddress),
// and OrgLocaleField (org.setLocale).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  setAddress: vi.fn<(input: { address: string | null }) => Promise<unknown>>(),
  setTaxCode: vi.fn<(input: { taxCode: string | null }) => Promise<unknown>>(),
  setLocale: vi.fn<(input: { localizationPack: string; countryCode: string }) => Promise<unknown>>(),
  invalidateQueries: vi.fn<(opts?: { queryKey?: unknown }) => Promise<void>>(),
}));

vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    org: {
      setAddress: {
        mutationOptions: (opts?: Record<string, unknown>) => ({
          mutationFn: (input: { address: string | null }) => state.setAddress(input),
          ...opts,
        }),
      },
      setTaxCode: {
        mutationOptions: (opts?: Record<string, unknown>) => ({
          mutationFn: (input: { taxCode: string | null }) => state.setTaxCode(input),
          ...opts,
        }),
      },
      setLocale: {
        mutationOptions: (opts?: Record<string, unknown>) => ({
          mutationFn: (input: { localizationPack: string; countryCode: string }) => state.setLocale(input),
          ...opts,
        }),
      },
      get: { key: () => ['org', 'get'] },
    },
    me: {
      get: { key: () => ['me', 'get'] },
    },
    legalEntities: {
      list: { key: () => ['legalEntities', 'list'] },
    },
    vouchers: {
      printPayload: { key: () => ['vouchers', 'printPayload'] },
    },
  },
  queryClient: {
    invalidateQueries: (opts?: { queryKey?: unknown }) => state.invalidateQueries(opts),
  },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  isStepUpRequired: () => false,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: () => undefined,
}));

vi.mock('../src/components/two-factor.tsx', () => ({
  StepUpPrompt: () => null,
}));

vi.mock('../src/components/tax-lookup-card.tsx', () => ({
  TaxCodeFieldRow: ({ children }: { children: (inputClassName?: string) => ReactNode }) => children(undefined),
  TaxLookupButton: () => null,
  TaxLookupCard: ({ onFillAddress }: { onFillAddress: (next: string) => void }) => (
    <button type="button" data-testid="mock-fill-address" onClick={() => onFillAddress('123 Nguyen Hue, District 1')}>
      Fill address
    </button>
  ),
  usePartyTaxLookup: () => ({ canLookup: false, isPending: false, lookUpNow: () => undefined }),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AddressField, OrgLocaleField, TaxCodeField } = await import('../src/routes/settings/fields.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function changeSelect(el: FakeDomNode, nextValue: string): void {
  for (const opt of el.options) {
    opt.selected = opt.value === nextValue;
  }
  el.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

describe('settings/fields.tsx vouchers.printPayload invalidations (#14262)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.setAddress.mockReset();
    state.setAddress.mockResolvedValue({});
    state.setTaxCode.mockReset();
    state.setTaxCode.mockResolvedValue({});
    state.setLocale.mockReset();
    state.setLocale.mockResolvedValue({});
    state.invalidateQueries.mockReset();
    state.invalidateQueries.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mount(node: ReactNode): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
            <dl>{node}</dl>
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it('AddressField invalidates org.get and vouchers.printPayload after org.setAddress', async () => {
    const container = await mount(<AddressField address="1 Old Street" canManage />);

    await act(async () => {
      clickNode(container.querySelector('button')!);
    });
    await act(async () => {
      typeInput(container.querySelector('input')!, '2 New Street');
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    expect(state.setAddress).toHaveBeenCalledWith({ address: '2 New Street' });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['org', 'get'] });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['vouchers', 'printPayload'] });
  });

  it('TaxCodeField invalidates org.get, legalEntities.list, and vouchers.printPayload after org.setTaxCode', async () => {
    const container = await mount(<TaxCodeField taxCode={null} canManage name="Acme Co" address="1 Old Street" />);

    const editBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Set',
    )!;
    expect(editBtn, 'Set tax code button should be rendered').toBeDefined();
    await act(async () => {
      clickNode(editBtn);
    });
    await act(async () => {
      typeInput(container.querySelector('input')!, '0101234564');
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    expect(state.setTaxCode).toHaveBeenCalledWith({ taxCode: '0101234564' });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['org', 'get'] });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['legalEntities', 'list'] });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['vouchers', 'printPayload'] });
  });

  it('TaxCodeField registry fillAddress invalidates org.get and vouchers.printPayload after org.setAddress', async () => {
    const container = await mount(<TaxCodeField taxCode="0101234564" canManage name="Acme Co" address={null} />);

    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-fill-address"]')!);
    });
    await flush();

    expect(state.setAddress).toHaveBeenCalledWith({ address: '123 Nguyen Hue, District 1' });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['org', 'get'] });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['vouchers', 'printPayload'] });
  });

  it('OrgLocaleField invalidates org.get, me.get, and vouchers.printPayload after org.setLocale', async () => {
    const container = await mount(
      <OrgLocaleField countryCode="VN" localizationPack="vn" baseCurrency="VND" canManage />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="org-locale-edit"]')!);
    });
    await act(async () => {
      changeSelect(container.querySelector('[data-testid="org-locale-pack-select"]')!, 'global');
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    expect(state.setLocale).toHaveBeenCalledWith({ localizationPack: 'global', countryCode: 'VN' });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['org', 'get'] });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['me', 'get'] });
    expect(state.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['vouchers', 'printPayload'] });
  });
});
