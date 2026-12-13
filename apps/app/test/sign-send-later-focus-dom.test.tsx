// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM keyboard focus tests for eSign Slice 81 (#8503): the "Send later" dialog.
// - Continue unmounts the pick step's buttons, so focus moves to the confirm summary (tabindex -1), never the body.
// - Back unmounts the confirm step's buttons, so focus returns to the date field.
// - The dialog's live region starts empty and speaks only once the confirm step is shown.
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SendLaterDialogProps } from '../src/components/sign/send-later-dialog.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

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
    scheduleEnvelopeSend: vi.fn(() => new Promise(() => undefined)),
  },
}));

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));

// A plain dialog: its content renders only while open.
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

const { SendLaterDialog } = await import('../src/components/sign/send-later-dialog.tsx');

// Thursday 2026-12-10, 09:00 in Vietnam: a workday morning, so Vy's next business-hours slot (13:30) is in the future.
const NOW_MS = Date.parse('2026-12-10T02:00:00Z');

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

describe('SendLaterDialog keyboard focus between steps (#8503)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountDialog(props: SendLaterDialogProps) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
          <SendLaterDialog {...props} />
        </IntlProvider>,
      );
    });
    return { container };
  }

  it('moves focus to the confirm summary on Continue and back to the date field on Back', async () => {
    const { container } = await mountDialog({
      open: true,
      onOpenChange: () => undefined,
      envelopeId: '01950000-0000-7000-8000-000000000081',
      envelopeTitle: 'Hợp đồng dịch vụ',
      expiresAt: null,
      currentScheduledAt: null,
      recipientCount: 1,
      hasLinkSigners: false,
      nowMs: NOW_MS,
    });

    // The live region is mounted empty: nothing is announced when the dialog opens.
    const live = byTestId(container, 'sign-send-later-live');
    expect(live).not.toBeNull();
    expect(live?.textContent).toBe('');

    const continueButton = byTestId(container, 'sign-send-later-continue');
    expect(continueButton).not.toBeNull();
    await act(async () => {
      continueButton?.focus();
    });
    expectFocused(continueButton, 'the Continue button before submitting');

    const form = continueButton?.closest('form') ?? null;
    expect(form).not.toBeNull();
    await act(async () => {
      form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    // The pick step (and its Continue button) is gone; focus is on the confirm summary, not the page body.
    expect(byTestId(container, 'sign-send-later-continue')).toBeNull();
    const summary = byTestId(container, 'sign-send-later-confirm-summary');
    expect(summary).not.toBeNull();
    expect(summary?.getAttribute('tabindex')).toBe('-1');
    expect(activeEl()).not.toBe(docBody());
    expectFocused(summary, 'the confirm summary after Continue');
    expect(byTestId(container, 'sign-send-later-live')?.textContent).not.toBe('');

    const back = byTestId(container, 'sign-send-later-back');
    expect(back).not.toBeNull();
    await act(async () => {
      back?.focus();
    });
    await act(async () => {
      back?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    // The confirm step is gone; focus returns to the date field.
    expect(byTestId(container, 'sign-send-later-confirm-summary')).toBeNull();
    const dateInput = byTestId(container, 'sign-send-later-date');
    expect(dateInput).not.toBeNull();
    expect(activeEl()).not.toBe(docBody());
    expectFocused(dateInput, 'the date field after Back');
    expect(byTestId(container, 'sign-send-later-live')?.textContent).toBe('');
  });
});
