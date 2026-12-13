// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM keyboard focus tests for the eSign Wave 21 polish bundle (#8552).
// - Item 3: after Replace or Keep in the closed contract recovery composer, focus moves to the row's message box
//   instead of dropping to the page body with the prompt that held the buttons.
// - Item 7: the batch confirmation in the expiring links panel lists the selected titles (first 5 and "+N"), and after
//   confirming, focus stays on a live control (the batch button while it can act, the run summary once it cannot).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { buildClosedRecoveryQueue, type ClosedRecoveryEnvelope } from '../src/lib/sign-closed-recovery.ts';
import {
  buildExpiringLinksQueue,
  type ExpiringLinksExtendDays,
  type ExpiringSignerSource,
} from '../src/lib/sign-expiring-links.ts';
import type { SignClosedRecoveryViewProps } from '../src/components/sign/sign-closed-recovery-panel.tsx';
import type { SignExpiringLinksViewProps } from '../src/components/sign/sign-expiring-links-panel.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => h('a', { href: to }, children),
  };
});

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'demo',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  return {
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    getSignerProgress: vi.fn(() => new Promise(() => undefined)),
    listEnvelopes: vi.fn(() => new Promise(() => undefined)),
    getEnvelope: vi.fn(),
    extendEnvelopeExpiry: vi.fn(),
    remindEnvelope: vi.fn(),
  },
}));

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));

vi.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({ children, 'data-testid': testId }: { children?: ReactNode; 'data-testid'?: string }) =>
      h('button', { type: 'button', 'data-testid': testId }, children),
  };
});

// A plain dialog: its content renders only while open, so the test can confirm through it.
vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', null, children) : null),
    DialogContent: ({ children, closeLabel: _closeLabel, ...rest }: Props) => h('div', { role: 'dialog', ...rest }, children),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
  };
});

// Install a scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 tracks events on it.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SignClosedRecoveryView } = await import('../src/components/sign/sign-closed-recovery-panel.tsx');
const { SignExpiringLinksView } = await import('../src/components/sign/sign-expiring-links-panel.tsx');

const NOW_MS = Date.parse('2026-12-10T05:00:00Z');
const HOUR = 3_600_000;
const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function activeEl(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

function docBody(): unknown {
  return (globalThis.document as unknown as { body: unknown }).body;
}

function describeNode(node: unknown): string {
  if (node instanceof FakeDomNode) {
    const testId = node.getAttribute('data-testid');
    return `<${node.tagName.toLowerCase()}${testId ? `[data-testid="${testId}"]` : ''}>`;
  }
  return String(node);
}

function expectFocused(expected: FakeDomNode | null, context: string): void {
  const actual = activeEl();
  if (expected === null || actual !== expected) {
    throw new Error(`Expected focus on ${describeNode(expected)} (${context}), but got ${describeNode(actual)}`);
  }
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

async function click(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

async function typeInto(node: FakeDomNode | null, value: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    if (!node) return;
    valueSetter.call(node, value);
    node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  });
}

describe('closed contract recovery: focus after Replace or Keep (#8552 item 3)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function declinedEnvelope(n: number): ClosedRecoveryEnvelope {
    return {
      id: uid(n),
      title: `Hợp đồng dịch vụ ${String(n)}`,
      sourceKind: 'upload',
      status: 'declined',
      updatedAt: new Date(NOW_MS - 2 * 86_400_000).toISOString(),
      voidedAt: null,
      expiredAt: null,
      recipients: [{ displayName: 'Chị Lan', status: 'declined', signerRole: 'signer' }],
    };
  }

  async function mountView(initial: SignClosedRecoveryViewProps) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (props: SignClosedRecoveryViewProps) => {
      await act(async () => {
        root.render(
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
            <SignClosedRecoveryView {...props} />
          </IntlProvider>,
        );
      });
    };
    await render(initial);
    return { container, render };
  }

  it.each(['replace', 'keep'] as const)('moves focus to the message box after %s', async (choice) => {
    const id = uid(70);
    const queue = buildClosedRecoveryQueue({ declined: [declinedEnvelope(70)], nowMs: NOW_MS, windowDays: 30 });
    expect(queue.groups.flatMap((group) => group.rows.map((row) => row.envelopeId))).toEqual([id]);
    const vyBase = { aiStatus: 'ready' as const, pendingId: null, onRequest: () => undefined };
    const base: SignClosedRecoveryViewProps = {
      queue,
      onWindowChange: () => undefined,
      vy: { ...vyBase, results: {} },
    };
    const { container, render } = await mountView(base);

    await click(byTestId(container, `sign-closed-recovery-compose-${id}`));
    const text = byTestId(container, `sign-closed-recovery-text-${id}`);
    await typeInto(text, 'Tin nhắn của tôi');

    // Vy answers after the person typed: the base changed under the edits, so the prompt asks first.
    await render({ ...base, vy: { ...vyBase, results: { [id]: { ai: 'used', message: 'Chào chị Lan, bên em gửi lại.' } } } });
    const button = byTestId(container, `sign-closed-recovery-${choice}-${id}`);
    expect(button).not.toBeNull();
    await act(async () => {
      button?.focus();
    });
    expectFocused(button, `the ${choice} button before the click`);

    await click(button);
    // The prompt (and the button that had focus) is gone; focus is on the live message box, not the page body.
    expect(byTestId(container, `sign-closed-recovery-replace-prompt-${id}`)).toBeNull();
    expect(activeEl()).not.toBe(docBody());
    expectFocused(byTestId(container, `sign-closed-recovery-text-${id}`), `the message box after ${choice}`);
    const value = (byTestId(container, `sign-closed-recovery-text-${id}`) as unknown as { value: string }).value;
    if (choice === 'keep') expect(value).toBe('Tin nhắn của tôi');
    else expect(value).not.toBe('Tin nhắn của tôi');
  });
});

describe('expiring links: batch confirmation lists the titles, focus after confirming (#8552 item 7)', () => {
  const domHarness = createScopedDomHarness();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function makeItem(n: number, hoursLeft: number): ExpiringSignerSource {
    return {
      signerId: uid(100 + n),
      envelopeId: uid(n),
      envelopeTitle: `Hợp đồng ${String(n)}`,
      envelopeStatus: 'sent',
      signerName: `Chị Lan ${String(n)}`,
      signerStatus: 'pending',
      signerRole: 'signer',
      deliveryMode: 'email',
      hasEmail: true,
      expiresAt: new Date(NOW_MS + hoursLeft * HOUR).toISOString(),
      lastRemindedAt: null,
      createdBy: uid(500),
    };
  }

  async function mountView(initial: SignExpiringLinksViewProps) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (props: SignExpiringLinksViewProps) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
              <SignExpiringLinksView {...props} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };
    await render(initial);
    return { container, render };
  }

  it('lists the first 5 selected titles and "+N", then keeps focus on a live control after the run', async () => {
    const numbers = [11, 12, 13, 14, 15, 16, 17];
    const queue = buildExpiringLinksQueue({
      items: numbers.map((n, index) => makeItem(n, 2 + index)),
      nowMs: NOW_MS,
      windowHours: 72,
    });
    const ids = queue.rows.map((row) => row.envelopeId);
    expect(ids).toHaveLength(7);
    const onExtend = vi.fn<(ids: string[], days: ExpiringLinksExtendDays) => void>();
    const base: SignExpiringLinksViewProps = {
      queue,
      onWindowChange: () => undefined,
      canExtendRow: () => true,
      onExtend,
      onToggleSelect: () => undefined,
      onToggleAll: () => undefined,
      selection: new Set(ids),
      shownCount: 7,
      nowMs: NOW_MS,
    };
    const { container, render } = await mountView(base);

    const batch = byTestId(container, 'sign-expiring-batch-extend-3');
    await act(async () => {
      batch?.focus();
    });
    expectFocused(batch, 'the batch extend button before confirming');
    await click(batch);

    const list = byTestId(container, 'sign-expiring-confirm-list');
    expect(list).not.toBeNull();
    for (const id of ids.slice(0, 5)) {
      const row = queue.rows.find((r) => r.envelopeId === id);
      expect(byTestId(container, `sign-expiring-confirm-item-${id}`)?.textContent).toBe(row?.title);
    }
    for (const id of ids.slice(5)) expect(byTestId(container, `sign-expiring-confirm-item-${id}`)).toBeNull();
    expect(byTestId(container, 'sign-expiring-confirm-more')?.textContent).toBe('+2 hợp đồng khác');
    expect(list?.querySelector('ul')?.getAttribute('aria-label')).toBe('Các hợp đồng đã chọn');

    await click(byTestId(container, 'sign-expiring-confirm-ok'));
    expect(onExtend).toHaveBeenCalledWith(ids, 3);
    expect(byTestId(container, 'sign-expiring-confirm')).toBeNull();
    // The real dialog returns focus to the button that opened it.
    await act(async () => {
      batch?.focus();
    });

    // While the run is busy the batch button stays focusable (aria-disabled) and keeps focus.
    await render({ ...base, pendingIds: new Set(ids) });
    expect(batch?.getAttribute('aria-disabled')).toBe('true');
    expectFocused(batch, 'the busy batch button keeps focus');

    // Every contract succeeded: the selection is empty, so the batch button has nothing left to act on and focus
    // moves to the run summary, never to the page body.
    const lastRun = {
      action: 'extend' as const,
      days: 3,
      entries: ids.map((envelopeId) => ({ envelopeId, title: 'Hợp đồng', ok: true, message: 'Đã gia hạn' })),
    };
    await render({ ...base, selection: new Set(), pendingIds: new Set(), lastRun });
    expect(batch?.getAttribute('aria-disabled')).toBe('true');
    expect(activeEl()).not.toBe(docBody());
    expectFocused(byTestId(container, 'sign-expiring-run-summary'), 'the run summary after the batch finished');
  });

  it('shows no title list for a single contract', async () => {
    const queue = buildExpiringLinksQueue({ items: [makeItem(21, 5)], nowMs: NOW_MS, windowHours: 72 });
    const id = uid(21);
    const { container } = await mountView({
      queue,
      onWindowChange: () => undefined,
      canExtendRow: () => true,
      onExtend: () => undefined,
      nowMs: NOW_MS,
    });
    await click(byTestId(container, `sign-expiring-extend-3-${id}`));
    expect(byTestId(container, 'sign-expiring-confirm')).not.toBeNull();
    expect(byTestId(container, 'sign-expiring-confirm-list')).toBeNull();
  });
});
