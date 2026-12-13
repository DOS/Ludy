// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM keyboard focus tests for eSign Slice 79 (#8501): signing links about to expire.
// - While a run is busy the row buttons stay focusable (aria-disabled, never the native disabled attribute), so the
//   focus the closing confirmation returns to them is kept, and a click on them does nothing.
// - When an extended contract leaves the list after the run, focus moves to the run summary, never to the page body.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildExpiringLinksQueue,
  type ExpiringLinksExtendDays,
  type ExpiringLinksQueue,
  type ExpiringSignerSource,
} from '../src/lib/sign-expiring-links.ts';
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

const { SignExpiringLinksView } = await import('../src/components/sign/sign-expiring-links-panel.tsx');

const NOW_MS = Date.parse('2026-12-10T05:00:00Z');
const HOUR = 3_600_000;

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function makeItem(signerN: number, envelopeN: number, hoursLeft: number): ExpiringSignerSource {
  return {
    signerId: uid(signerN),
    envelopeId: uid(envelopeN),
    envelopeTitle: `Hợp đồng ${String(envelopeN)}`,
    envelopeStatus: 'sent',
    signerName: `Chị Lan ${String(signerN)}`,
    signerStatus: 'pending',
    signerRole: 'signer',
    deliveryMode: 'email',
    hasEmail: true,
    expiresAt: new Date(NOW_MS + hoursLeft * HOUR).toISOString(),
    lastRemindedAt: null,
    createdBy: uid(500),
  };
}

function queueOf(items: ExpiringSignerSource[]): ExpiringLinksQueue {
  return buildExpiringLinksQueue({ items, nowMs: NOW_MS, windowHours: 72 });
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

describe('SignExpiringLinksView keyboard focus after a run (#8501)', () => {
  const domHarness = createScopedDomHarness();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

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

  it('keeps focus on a busy row button and moves it to the run summary when the extended row leaves', async () => {
    const first = uid(40);
    const second = uid(41);
    const fullQueue = queueOf([makeItem(1, 40, 5), makeItem(2, 41, 30)]);
    const onExtend = vi.fn<(ids: string[], days: ExpiringLinksExtendDays) => void>();
    const base: SignExpiringLinksViewProps = {
      queue: fullQueue,
      onWindowChange: () => undefined,
      canExtendRow: () => true,
      onExtend,
      nowMs: NOW_MS,
    };
    const { container, render } = await mountView(base);

    const extendButton = byTestId(container, `sign-expiring-extend-3-${first}`);
    expect(extendButton).not.toBeNull();
    await act(async () => {
      extendButton?.focus();
    });
    expectFocused(extendButton, 'the row extend button before the run');

    // The person confirms; the panel starts the run and every row button is busy.
    await act(async () => {
      extendButton?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const confirmOk = byTestId(container, 'sign-expiring-confirm-ok');
    expect(confirmOk).not.toBeNull();
    await act(async () => {
      confirmOk?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(onExtend).toHaveBeenCalledWith([first], 3);
    await act(async () => {
      extendButton?.focus();
    });

    await render({ ...base, pendingIds: new Set([first]) });
    expect(extendButton?.getAttribute('aria-disabled')).toBe('true');
    expect(extendButton?.hasAttribute('disabled')).toBe(false);
    expectFocused(extendButton, 'the busy row button keeps focus');
    const otherExtend = byTestId(container, `sign-expiring-extend-7-${second}`);
    expect(otherExtend?.getAttribute('aria-disabled')).toBe('true');

    // A click while busy does nothing: no second confirmation opens.
    await act(async () => {
      otherExtend?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(byTestId(container, 'sign-expiring-confirm')).toBeNull();

    const lastRun = {
      action: 'extend' as const,
      days: 3,
      entries: [{ envelopeId: first, title: 'Hợp đồng 40', ok: true, message: 'Đã gia hạn' }],
    };
    // The run ends; the list has not been read again yet, so the row is still there and keeps focus.
    await render({ ...base, pendingIds: new Set(), lastRun });
    expect(extendButton?.getAttribute('aria-disabled')).toBeNull();
    expectFocused(extendButton, 'the row button while its row is still listed');

    // The fresh list read drops the extended contract: focus moves to the run summary, not the page body.
    await render({ ...base, queue: queueOf([makeItem(2, 41, 30)]), pendingIds: new Set(), lastRun });
    expect(byTestId(container, `sign-expiring-row-${first}`)).toBeNull();
    const summary = byTestId(container, 'sign-expiring-run-summary');
    expect(summary?.getAttribute('tabindex')).toBe('-1');
    expect(activeEl()).not.toBe(docBody());
    expectFocused(summary, 'the run summary after the extended row left');
  });
});
