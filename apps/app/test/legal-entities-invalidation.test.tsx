// SPDX-License-Identifier: AGPL-3.0-only
// LegalEntitiesCard updates and AddEntityDialog creates invalidate vouchers.printPayload
// alongside entity and org queries (#14242, #14262).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type FormEvent, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LegalEntity } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  createEntity: vi.fn<(input: unknown) => Promise<unknown>>(),
  updateEntity: vi.fn<(input: unknown) => Promise<unknown>>(),
  invalidateSpy: null as unknown as ReturnType<typeof vi.spyOn>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { mutations: { retry: false } } });
  return {
    orpc: {
      legalEntities: {
        list: {
          key: () => ['legalEntities', 'list'],
          queryOptions: () => ({
            queryKey: ['legalEntities', 'list'],
            queryFn: () => Promise.resolve([DEFAULT_ENTITY]),
            staleTime: Infinity,
          }),
        },
        create: {
          mutationOptions: (opts?: Record<string, unknown>) => ({
            mutationFn: (input: unknown) => state.createEntity(input),
            ...opts,
          }),
        },
        update: {
          mutationOptions: (opts?: Record<string, unknown>) => ({
            mutationFn: (input: unknown) => state.updateEntity(input),
            ...opts,
          }),
        },
      },
      bookEntities: { list: { key: () => ['bookEntities', 'list'] } },
      me: { get: { key: () => ['me', 'get'] } },
      org: { get: { key: () => ['org', 'get'] } },
      vouchers: { printPayload: { key: () => ['vouchers', 'printPayload'] } },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/components/form-dialog.tsx', () => ({
  FormDialog: ({
    title,
    submitLabel,
    onSubmit,
    children,
  }: {
    title: string;
    submitLabel: string;
    onSubmit: (event: FormEvent<HTMLFormElement>) => void;
    children: ReactNode;
  }) => (
    <form aria-label={title} onSubmit={onSubmit}>
      {children}
      <button type="submit">{submitLabel}</button>
    </form>
  ),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  useParams: () => ({ slug: 'acme' }),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AddEntityDialog, LegalEntitiesCard } = await import('../src/routes/legal-entities.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

const AT = '2026-10-24T00:00:00.000Z';
const DEFAULT_ENTITY: LegalEntity = {
  id: '00000000-0000-7000-8000-000000000001',
  name: 'Acme Holdings',
  kind: 'company',
  taxCode: '0101234564',
  parentId: null,
  isDefault: true,
  createdAt: AT,
  updatedAt: AT,
};

const EXPECTED_KEYS = [
  ['legalEntities', 'list'],
  ['bookEntities', 'list'],
  ['me', 'get'],
  ['org', 'get'],
  ['vouchers', 'printPayload'],
];

describe('legal-entities.tsx vouchers.printPayload invalidation (#14262)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.qc.setQueryData(['legalEntities', 'list'], [DEFAULT_ENTITY]);
    state.createEntity.mockReset();
    state.createEntity.mockResolvedValue({});
    state.updateEntity.mockReset();
    state.updateEntity.mockResolvedValue({});
    state.invalidateSpy = vi.spyOn(state.qc, 'invalidateQueries').mockResolvedValue(undefined);
  });

  afterEach(async () => {
    state.invalidateSpy.mockRestore();
    await domHarness.teardownScopedDom();
  });

  async function mount(node: ReactNode): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it('invalidates vouchers.printPayload when updating an existing legal entity', async () => {
    const container = await mount(<LegalEntitiesCard />);
    const editBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.getAttribute('aria-label')?.includes('Acme Holdings'),
    )!;
    expect(editBtn, 'Edit legal entity button should be rendered').toBeDefined();

    await act(async () => {
      clickNode(editBtn);
    });
    const form = container.querySelector('form')!;
    const nameInput = form.querySelector('input')!;
    await act(async () => {
      typeInput(nameInput, 'Acme Vietnam LLC');
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    expect(state.updateEntity).toHaveBeenCalledTimes(1);
    for (const key of EXPECTED_KEYS) {
      expect(state.invalidateSpy).toHaveBeenCalledWith({ queryKey: key });
    }
  });

  it('invalidates vouchers.printPayload when creating a new legal entity', async () => {
    const onClose = vi.fn();
    const container = await mount(<AddEntityDialog entities={[DEFAULT_ENTITY]} onClose={onClose} />);
    const form = container.querySelector('form')!;
    const nameInput = form.querySelector('input')!;

    await act(async () => {
      typeInput(nameInput, 'Hanoi Branch');
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    expect(state.createEntity).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    for (const key of EXPECTED_KEYS) {
      expect(state.invalidateSpy).toHaveBeenCalledWith({ queryKey: key });
    }
  });
});
