// SPDX-License-Identifier: AGPL-3.0-only
// Recording a receiving bank account number needs a fresh second factor (#6816): the kernel answers STEP_UP_REQUIRED, the screen keeps the refused request, asks for a code in a dialog and, once verified, sends the very same
// request again (the same idempotency key, so it can never record twice). A cancel drops it; any other refusal is shown as text and opens no dialog. The hook is mounted in a fake DOM with a stand-in for the step-up dialog (the
// real one portals to the body, which the fake DOM does not draw), as the other mounted tests do.
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  fresh: false,
  refusal: null as null | { code: string },
  calls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError, isStepUpRequired } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async (input: Record<string, unknown>) => {
              testState.calls.push(input);
              if (testState.refusal) throw Object.assign(new Error(`refused: ${testState.refusal.code}`), { code: testState.refusal.code, status: 409 });
              if (!testState.fresh) throw Object.assign(new Error('Step-up required'), { code: 'STEP_UP_REQUIRED', status: 403 });
              return { id: 'n1' };
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: testState.queryClient, errorMessage: (e: unknown) => describeError(e, translator(), activeLocale()), isStepUpRequired };
});

// A stand-in for the step-up dialog: open or not, the action it names, and the two ways out.
vi.mock('../src/components/two-factor.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    StepUpDialog: (p: { open: boolean; action: string; onVerified: () => unknown; onCancel: () => void }) =>
      p.open
        ? h(
            'div',
            { 'data-testid': 'step-up' },
            h('p', { 'data-testid': 'step-up-action' }, p.action),
            h('button', { type: 'button', onClick: () => void p.onVerified() }, 'verify'),
            h('button', { type: 'button', onClick: () => p.onCancel() }, 'cancel'),
          )
        : null,
  };
});

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 enables event tracking on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { useRecordNumber } = await import('../src/routes/bank-account-numbers.tsx');

const INPUT = { bankAccount: '1121', accountNumber: '0123456789' };

function Probe({ done }: { done: () => void }) {
  const { record, error, stepUpDialog } = useRecordNumber(done);
  return (
    <div>
      <button type="button" onClick={() => record(INPUT)}>
        record
      </button>
      {error && <p data-testid="error">{String(error)}</p>}
      {stepUpDialog}
    </div>
  );
}

const clickNode = (node: FakeDomNode) => node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
const findButton = (root: FakeDomNode, label: string): FakeDomNode | null => root.querySelectorAll('button').find((el) => el.textContent === label) ?? null;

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

describe('recording a receiving bank account number asks for a fresh second factor (#6816)', () => {
  const domHarness = createScopedDomHarness();
  const done = vi.fn();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.fresh = false;
    testState.refusal = null;
    testState.calls = [];
    done.mockClear();
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mount(): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale('en');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <Probe done={done} />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
    return container;
  }

  it('asks for a code when the kernel refuses for a stale second factor, hides that refusal as text, and repeats the same request once verified', async () => {
    const container = await mount();
    expect(container.querySelector('[data-testid="step-up"]')).toBeNull();
    await act(async () => {
      clickNode(findButton(container, 'record')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="step-up"]') !== null, 'the step-up dialog opens');
    // The dialog names the action, and the refusal is not shown as an error under the form.
    expect(container.querySelector('[data-testid="step-up-action"]')?.textContent).toBe('record a receiving account number');
    expect(container.querySelector('[data-testid="error"]')).toBeNull();
    expect(testState.calls).toHaveLength(1);
    expect(done).not.toHaveBeenCalled();
    // The code is verified: the same request goes again, the same idempotency key included, and the screen is done.
    testState.fresh = true;
    await act(async () => {
      clickNode(findButton(container, 'verify')!);
      await flushAsync();
    });
    await waitUntil(() => done.mock.calls.length === 1, 'the record is done');
    expect(testState.calls).toHaveLength(2);
    expect(testState.calls[1]).toEqual(testState.calls[0]);
    expect(String(testState.calls[0]?.idempotencyKey)).toMatch(/^[0-9a-f-]{36}$/);
    expect(container.querySelector('[data-testid="step-up"]')).toBeNull();
  });

  it('drops the request on cancel: nothing is sent again, and a later try is a new request', async () => {
    const container = await mount();
    await act(async () => {
      clickNode(findButton(container, 'record')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="step-up"]') !== null, 'the step-up dialog opens');
    await act(async () => {
      clickNode(findButton(container, 'cancel')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="step-up"]') === null, 'the dialog closes');
    expect(testState.calls).toHaveLength(1);
    expect(done).not.toHaveBeenCalled();
    await act(async () => {
      clickNode(findButton(container, 'record')!);
      await flushAsync();
    });
    await waitUntil(() => testState.calls.length === 2, 'a second request is sent');
    expect(testState.calls[1]?.idempotencyKey).not.toBe(testState.calls[0]?.idempotencyKey);
  });

  it('shows any other refusal as text and opens no dialog', async () => {
    testState.refusal = { code: 'BANK_ACCOUNT_NUMBER_TAKEN' };
    const container = await mount();
    await act(async () => {
      clickNode(findButton(container, 'record')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="error"]') !== null, 'the refusal is shown');
    expect(container.querySelector('[data-testid="step-up"]')).toBeNull();
    expect(testState.calls).toHaveLength(1);
  });
});
