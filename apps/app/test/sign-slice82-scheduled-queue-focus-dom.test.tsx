// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM keyboard focus and end-to-end interaction tests for eSign Slice 82 (#8586):
// - Persistent role="status" aria-live="polite" run summary mounts empty on initial render.
// - Row and batch triggers use aria-disabled while busy (never native disabled), preserving keyboard focus.
// - When a cancelled or sent-now row unmounts (or a completed batch aria-disables its batch trigger), focus moves
//   cleanly to the tabIndex={-1} run summary and never drops to document.body.
// - Batch confirmation dialog lists up to 5 titles + "+N", Vy 1-tap business-hours slot populates reschedule inputs,
//   failed batch items stay selected, and confidential hr_contract rows block Zalo text and Vy drafts.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildScheduledQueue,
  suggestNextBusinessHoursSlot,
  type ScheduledEnvelopeSource,
  type ScheduledQueue,
} from '../src/lib/sign-scheduled-queue.ts';
import type {
  ScheduledConfirmTarget,
  SignScheduledQueuePanelProps,
  SignScheduledQueueViewProps,
} from '../src/components/sign/sign-scheduled-queue-panel.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params: _params,
      ...rest
    }: Record<string, unknown> & { children?: ReactNode; to: string }) => h('a', { href: to, ...rest }, children),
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

const draftInviteFn = vi.fn();

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  return {
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {
      ai: {
        meter: {
          queryOptions: () => ({ queryKey: ['ai', 'meter', 'sign'], queryFn: () => Promise.resolve(undefined) }),
        },
      },
      sign: {
        ai: {
          draft_invite: {
            mutationOptions: () => ({
              mutationFn: (input: unknown) => draftInviteFn(input),
            }),
          },
        },
      },
    },
  };
});

const listEnvelopesFn = vi.fn();
const scheduleEnvelopeSendFn = vi.fn();
const cancelEnvelopeScheduledSendFn = vi.fn();
const sendEnvelopeFn = vi.fn();

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    listEnvelopes: (...args: unknown[]) => listEnvelopesFn(...args),
    scheduleEnvelopeSend: (...args: unknown[]) => scheduleEnvelopeSendFn(...args),
    cancelEnvelopeScheduledSend: (...args: unknown[]) => cancelEnvelopeScheduledSendFn(...args),
    sendEnvelope: (...args: unknown[]) => sendEnvelopeFn(...args),
  },
}));

const toastFn = vi.fn();

vi.mock('../src/lib/toast.ts', () => ({ toast: (...args: unknown[]) => toastFn(...args) }));

vi.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({
      children,
      aiModule: _aiModule,
      blockedReason: _blockedReason,
      blockedReasonId: _blockedReasonId,
      ...rest
    }: Record<string, unknown> & { children?: ReactNode }) => h('button', { type: 'button', ...rest }, children),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & { checked?: boolean; onCheckedChange?: (next: boolean) => void }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        onClick: () => onCheckedChange?.(!checked),
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', null, children) : null),
    DialogContent: ({ children, closeLabel: _closeLabel, ...rest }: Props) =>
      h('div', { role: 'dialog', ...rest }, children),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SignScheduledQueuePanel, SignScheduledQueueView } = await import(
  '../src/components/sign/sign-scheduled-queue-panel.tsx'
);

// Sunday 2026-12-13 21:00 ICT (14:00 UTC)
const NOW_MS = Date.parse('2026-12-13T14:00:00Z');
const HOUR = 3_600_000;

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function makeItem(
  n: number,
  hoursAhead: number,
  overrides: Partial<ScheduledEnvelopeSource> = {},
): ScheduledEnvelopeSource {
  return {
    id: uid(n),
    title: `Hợp đồng ${String(n)}`,
    status: 'draft',
    sourceKind: 'standalone',
    scheduledSendAt: new Date(NOW_MS + hoursAhead * HOUR).toISOString(),
    expiresAt: new Date(NOW_MS + 240 * HOUR).toISOString(),
    version: 3,
    createdBy: uid(500),
    signerSummary: { total: 1, signed: 0, waitingForMe: false },
    recipients: [{ displayName: `Chị Lan ${String(n)}`, signerRole: 'signer' }],
    ...overrides,
  };
}

function queueOf(items: ScheduledEnvelopeSource[]): ScheduledQueue {
  return buildScheduledQueue({ items, nowMs: NOW_MS });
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

function click(node: FakeDomNode | null): void {
  node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

// In FakeDomNode, React 19 initTextarea writes initial controlled <textarea> text to defaultValue
// and writes subsequent updates to both value and defaultValue.
function readTextareaValue(node: FakeDomNode | null): string {
  if (!node) return '';
  return node.value || ((node as unknown as { defaultValue?: string }).defaultValue ?? '');
}

// TanStack Query notifyManager batches observer notifications via setTimeout(..., 0).
async function flushQueryEffects(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

describe('SignScheduledQueueView & Panel mounted DOM focus and batch actions (#8586)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW_MS);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  async function mountView(initial: SignScheduledQueueViewProps) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (props: SignScheduledQueueViewProps) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
              <SignScheduledQueueView {...props} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };
    await render(initial);
    return { container, render };
  }

  async function mountPanel(initial: SignScheduledQueuePanelProps) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const renderPanel = async (props: SignScheduledQueuePanelProps) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
              <SignScheduledQueuePanel {...props} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushQueryEffects();
    };
    await renderPanel(initial);
    return { container, renderPanel, queryClient };
  }

  it('mounts live region empty, keeps focus on busy row buttons, and moves focus to run summary when row unmounts', async () => {
    const first = uid(40);
    const second = uid(41);
    const fullQueue = queueOf([makeItem(40, 5), makeItem(41, 18)]);
    const onSendNow = vi.fn<(targets: readonly ScheduledConfirmTarget[]) => void>();
    const base: SignScheduledQueueViewProps = {
      queue: fullQueue,
      canManageRow: () => true,
      onReschedule: () => undefined,
      onCancelSchedule: () => undefined,
      onSendNow,
      nowMs: NOW_MS,
    };
    const { container, render } = await mountView(base);

    const summary = byTestId(container, 'sign-scheduled-run-summary');
    expect(summary).not.toBeNull();
    expect(summary?.getAttribute('role')).toBe('status');
    expect(summary?.getAttribute('aria-live')).toBe('polite');
    expect(summary?.getAttribute('tabindex')).toBe('-1');
    expect(summary?.textContent).toBe('');

    const sendBtn = byTestId(container, `sign-scheduled-send-now-${first}`);
    expect(sendBtn).not.toBeNull();
    await act(async () => {
      sendBtn?.focus();
    });
    expectFocused(sendBtn, 'row Send now button before confirmation');

    await act(async () => {
      click(sendBtn);
    });
    const confirmOk = byTestId(container, 'sign-scheduled-confirm-ok');
    expect(confirmOk).not.toBeNull();
    await act(async () => {
      click(confirmOk);
    });
    expect(onSendNow).toHaveBeenCalledWith([
      expect.objectContaining({
        envelopeId: first,
        expectedVersion: 3,
        expectedScheduledSendAt: fullQueue.rows[0]?.scheduledSendAt,
      }),
    ]);
    await act(async () => {
      sendBtn?.focus();
    });

    // Busy run: aria-disabled=true, no native disabled, focus preserved, clicks ignored.
    await render({ ...base, pendingIds: new Set([first]) });
    expect(sendBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(sendBtn?.hasAttribute('disabled')).toBe(false);
    expectFocused(sendBtn, 'busy row button preserves focus');

    const otherCancel = byTestId(container, `sign-scheduled-cancel-${second}`);
    expect(otherCancel?.getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      click(otherCancel);
    });
    expect(byTestId(container, 'sign-scheduled-confirm')).toBeNull();

    const lastRun = {
      action: 'sendNow' as const,
      entries: [{ envelopeId: first, title: 'Hợp đồng 40', ok: true, message: 'Đã gửi ngay tới người ký.' }],
    };
    await render({ ...base, pendingIds: new Set(), lastRun });
    expect(sendBtn?.getAttribute('aria-disabled')).toBeNull();
    expectFocused(sendBtn, 'row button while row is still present');

    // Fresh draft read removes the sent contract: focus shifts to run summary, never document.body.
    await render({ ...base, queue: queueOf([makeItem(41, 18)]), pendingIds: new Set(), lastRun });
    expect(byTestId(container, `sign-scheduled-row-${first}`)).toBeNull();
    expect(activeEl()).not.toBe(docBody());
    expectFocused(summary, 'run summary after sent row unmounted');
    expect(summary?.textContent).toContain('Gửi ngay: 1/1 hợp đồng thành công.');
  });

  it('lists 5 batch titles + overflow, applies Vy 1-tap reschedule slot, and keeps failed batch rows selected', async () => {
    const items = Array.from({ length: 7 }, (_, i) => makeItem(50 + i, i + 4));
    listEnvelopesFn.mockResolvedValue({ items, totalCount: 7, hasMore: false });
    scheduleEnvelopeSendFn.mockImplementation(async ({ envelopeId, sendAt }: { envelopeId: string; sendAt: string }) => ({
      envelopeId,
      scheduledSendAt: sendAt,
      rescheduled: true,
      version: 4,
    }));
    cancelEnvelopeScheduledSendFn.mockImplementation(async ({ envelopeId }: { envelopeId: string }) => {
      if (envelopeId === uid(51)) {
        throw { code: 'SIGN_VERSION_CONFLICT' };
      }
      return { envelopeId, cancelled: true, version: 5 };
    });

    const { container } = await mountPanel({
      slug: 'demo',
      canWriteSign: true,
      canAskVy: true,
      canManageEnvelope: () => true,
      defaultExpanded: true,
    });

    // Show all 7 rows so Select all picks 7 contracts for the 5 + 2 confirmation test
    await act(async () => {
      click(byTestId(container, 'sign-scheduled-more'));
    });
    await act(async () => {
      click(byTestId(container, 'sign-scheduled-select-all'));
    });

    const batchReschedule = byTestId(container, 'sign-scheduled-batch-reschedule');
    expect(batchReschedule).not.toBeNull();
    await act(async () => {
      batchReschedule?.focus();
      click(batchReschedule);
    });

    // Confirm dialog lists 5 titles and "+2" overflow
    const confirmList = byTestId(container, 'sign-scheduled-confirm-list');
    expect(confirmList).not.toBeNull();
    expect(confirmList?.querySelectorAll('li')).toHaveLength(5);
    expect(byTestId(container, 'sign-scheduled-confirm-more')?.textContent).toBe('+2 hợp đồng khác');

    // Tap Vy's suggested next business-hours slot chip and submit
    const vySlotBtn = byTestId(container, 'sign-scheduled-vy-slot');
    expect(vySlotBtn).not.toBeNull();
    await act(async () => {
      click(vySlotBtn);
    });
    await act(async () => {
      batchReschedule?.focus();
      click(byTestId(container, 'sign-scheduled-confirm-ok'));
    });
    await flushQueryEffects();

    expect(scheduleEnvelopeSendFn).toHaveBeenCalledTimes(7);
    const firstCallArg = scheduleEnvelopeSendFn.mock.calls[0]?.[0] as {
      envelopeId: string;
      sendAt: string;
      expectedVersion?: number;
    };
    const expectedPreset = suggestNextBusinessHoursSlot(NOW_MS);
    expect(firstCallArg.envelopeId).toBe(uid(50));
    expect(firstCallArg.expectedVersion).toBe(3);
    expect(firstCallArg.sendAt).toBe(`${expectedPreset?.ictDateInput}T${expectedPreset?.ictTimeInput}:00+07:00`);
    // All 7 succeeded, so selection cleared and batch button became aria-disabled -> focus moved to summary
    expect(activeEl()).not.toBe(docBody());
    expectFocused(byTestId(container, 'sign-scheduled-run-summary'), 'summary after batch reschedule cleared selection');

    // Select 2 rows and run Batch Cancel where uid(51) fails -> uid(51) stays selected, uid(50) unselects
    await act(async () => {
      click(byTestId(container, `sign-scheduled-select-${uid(50)}`));
      click(byTestId(container, `sign-scheduled-select-${uid(51)}`));
    });
    await act(async () => {
      click(byTestId(container, 'sign-scheduled-batch-cancel'));
    });
    await act(async () => {
      click(byTestId(container, 'sign-scheduled-confirm-ok'));
    });
    await flushQueryEffects();

    expect(cancelEnvelopeScheduledSendFn).toHaveBeenCalledTimes(2);
    expect(cancelEnvelopeScheduledSendFn).toHaveBeenNthCalledWith(1, {
      envelopeId: uid(50),
      expectedVersion: 4,
    });
    expect(cancelEnvelopeScheduledSendFn).toHaveBeenNthCalledWith(2, {
      envelopeId: uid(51),
      expectedVersion: 4,
    });
    expect(byTestId(container, `sign-scheduled-select-${uid(50)}`)?.getAttribute('aria-checked')).toBe('false');
    expect(byTestId(container, `sign-scheduled-select-${uid(51)}`)?.getAttribute('aria-checked')).toBe('true');
    expect(byTestId(container, 'sign-scheduled-run-summary')?.textContent).toContain('1/2');
  });

  it('drafts copy-only Zalo heads-up with Vy (stripping links) and blocks confidential hr_contract rows', async () => {
    listEnvelopesFn.mockResolvedValue({
      items: [
        makeItem(60, 6),
        makeItem(61, 8, { sourceKind: 'hr_contract', title: 'Hợp đồng lao động 61' }),
      ],
      totalCount: 2,
      hasMore: false,
    });
    draftInviteFn.mockResolvedValue({
      ai: 'used',
      tainted: true,
      subject: 'Mời ký hợp đồng',
      message: 'Chào Chị Lan 60, bên em sắp gửi hợp đồng. Chị bấm đường link https://example.test/s/1 để ký nhé.',
      tone: 'friendly',
      language: 'vi',
    });

    const { container } = await mountPanel({
      slug: 'demo',
      canWriteSign: true,
      canAskVy: true,
      canManageEnvelope: () => true,
      defaultExpanded: true,
    });

    // Confidential hr_contract row shows confidential note, no textarea, and no Vy trigger
    await act(async () => {
      click(byTestId(container, `sign-scheduled-compose-${uid(61)}`));
    });
    expect(byTestId(container, `sign-scheduled-confidential-${uid(61)}`)).not.toBeNull();
    expect(byTestId(container, `sign-scheduled-text-${uid(61)}`)).toBeNull();
    expect(byTestId(container, `sign-scheduled-vy-${uid(61)}`)).toBeNull();

    // Standard row mounts composer with empty-on-mount Vy live region and deterministic fallback text
    await act(async () => {
      click(byTestId(container, `sign-scheduled-compose-${uid(60)}`));
    });
    const vyLive = byTestId(container, `sign-scheduled-vy-live-${uid(60)}`);
    expect(vyLive?.textContent).toBe('');
    const textarea = byTestId(container, `sign-scheduled-text-${uid(60)}`);
    expect(readTextareaValue(textarea)).toContain('Hợp đồng 60');

    // Request Vy draft -> link sentence stripped, deterministic arrival schedule appended, live note updated
    await act(async () => {
      click(byTestId(container, `sign-scheduled-vy-${uid(60)}`));
    });
    await flushQueryEffects();
    expect(draftInviteFn).toHaveBeenCalledTimes(1);
    expect(readTextareaValue(textarea)).toContain('Chào Chị Lan 60, bên em sắp gửi hợp đồng.');
    expect(readTextareaValue(textarea)).not.toContain('https://example.test');
    expect(readTextareaValue(textarea)).toContain('Lịch gửi hợp đồng "Hợp đồng 60":');
    expect(vyLive?.textContent).not.toBe('');
  });

  it('isolates run summaries, selection, and in-flight batches when switching org slug', async () => {
    listEnvelopesFn.mockImplementation(async () => ({
      items: [
        makeItem(70, 5, { title: 'Hợp đồng Org A 70' }),
        makeItem(71, 6, { title: 'Hợp đồng Org A 71' }),
      ],
      totalCount: 2,
      hasMore: false,
    }));

    const pendingSend: { resolve: (() => void) | null } = { resolve: null };
    const pendingVy: { reject: ((err: Error) => void) | null } = { reject: null };
    sendEnvelopeFn.mockImplementation(
      (envelopeId: string) =>
        new Promise<{ envelopeId: string; status: 'sent'; version: number; links: never[] }>((resolve) => {
          pendingSend.resolve = () => resolve({ envelopeId, status: 'sent', version: 4, links: [] });
        }),
    );
    draftInviteFn.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          pendingVy.reject = (err: Error) => reject(err);
        }),
    );

    const { container, renderPanel } = await mountPanel({
      slug: 'org-a',
      canWriteSign: true,
      canAskVy: true,
      canManageEnvelope: () => true,
      defaultExpanded: true,
    });

    await act(async () => {
      click(byTestId(container, `sign-scheduled-compose-${uid(70)}`));
    });
    await act(async () => {
      click(byTestId(container, `sign-scheduled-vy-${uid(70)}`));
    });
    expect(draftInviteFn).toHaveBeenCalledTimes(1);

    await act(async () => {
      click(byTestId(container, 'sign-scheduled-select-all'));
    });
    await act(async () => {
      click(byTestId(container, 'sign-scheduled-batch-send-now'));
    });
    await act(async () => {
      click(byTestId(container, 'sign-scheduled-confirm-ok'));
    });
    expect(sendEnvelopeFn).toHaveBeenCalledTimes(1);
    expect(sendEnvelopeFn).toHaveBeenCalledWith(uid(70), {
      expectedVersion: 3,
      expectedScheduledSendAt: new Date(NOW_MS + 5 * HOUR).toISOString(),
      requireScheduledSend: true,
    });

    // Switch workspace slug to org-b while uid(70) is in flight
    listEnvelopesFn.mockImplementation(async () => ({
      items: [makeItem(80, 9, { title: 'Hợp đồng Org B 80' })],
      totalCount: 1,
      hasMore: false,
    }));
    await renderPanel({
      slug: 'org-b',
      canWriteSign: true,
      canAskVy: true,
      canManageEnvelope: () => true,
      defaultExpanded: true,
    });

    // Resolve Org A's in-flight request and reject Org A's Vy draft: neither leaks into Org B
    await act(async () => {
      pendingSend.resolve?.();
      pendingVy.reject?.(new Error('Org A Vy failure'));
    });
    await flushQueryEffects();

    expect(sendEnvelopeFn).toHaveBeenCalledTimes(1);
    expect(toastFn).not.toHaveBeenCalled();
    expect(byTestId(container, 'sign-scheduled-run-summary')?.textContent).toBe('');
    expect(byTestId(container, `sign-scheduled-row-${uid(80)}`)).not.toBeNull();
    expect(container.textContent).not.toContain('Hợp đồng Org A');
  });

  it('invalidates detail, org-scoped peek, events, and pulse query caches on reschedule, cancel, and sendNow', async () => {
    const a = uid(91);
    const b = uid(92);
    const c = uid(93);
    listEnvelopesFn.mockResolvedValue({
      items: [makeItem(91, 4), makeItem(92, 6), makeItem(93, 8)],
      totalCount: 3,
      hasMore: false,
    });
    scheduleEnvelopeSendFn.mockResolvedValue({
      envelopeId: a,
      scheduledSendAt: '2026-12-14T08:30:00+07:00',
      rescheduled: true,
      version: 4,
    });
    cancelEnvelopeScheduledSendFn.mockResolvedValue({
      envelopeId: b,
      cancelled: true,
      version: 4,
    });
    sendEnvelopeFn.mockResolvedValue({
      envelopeId: c,
      status: 'sent',
      version: 4,
      links: [],
    });

    const { container, queryClient } = await mountPanel({
      slug: 'demo',
      canWriteSign: true,
      canAskVy: true,
      canManageEnvelope: () => true,
      defaultExpanded: true,
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    // 1. Reschedule uid(91)
    await act(async () => {
      click(byTestId(container, `sign-scheduled-reschedule-${a}`));
    });
    await act(async () => {
      click(byTestId(container, 'sign-scheduled-vy-slot'));
      click(byTestId(container, 'sign-scheduled-confirm-ok'));
    });
    await flushQueryEffects();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'envelopes'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'envelope', a] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'envelope', 'demo', a] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'events', a] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['sign', 'pulse'] });

    // 2. Cancel schedule on uid(92)
    invalidateSpy.mockClear();
    await act(async () => {
      click(byTestId(container, `sign-scheduled-cancel-${b}`));
    });
    await act(async () => {
      click(byTestId(container, 'sign-scheduled-confirm-ok'));
    });
    await flushQueryEffects();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'envelopes'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'envelope', b] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'envelope', 'demo', b] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'events', b] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ['sign', 'pulse'] });

    // 3. Send now on uid(93) also invalidates ['sign', 'pulse']
    invalidateSpy.mockClear();
    await act(async () => {
      click(byTestId(container, `sign-scheduled-send-now-${c}`));
    });
    await act(async () => {
      click(byTestId(container, 'sign-scheduled-confirm-ok'));
    });
    await flushQueryEffects();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'envelopes'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'envelope', c] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'envelope', 'demo', c] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'events', c] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'pulse'] });
  });

  it('pins expectedVersion at dialog open across background refreshes and refreshes cleanly on Send now schedule conflict (#8638)', async () => {
    const a = uid(101);
    const b = uid(102);
    const itemA = makeItem(101, 4, { version: 2, title: 'Hợp đồng A 101' });
    const itemB = makeItem(102, 7, { version: 5, title: 'Hợp đồng B 102' });
    listEnvelopesFn.mockResolvedValue({
      items: [itemA, itemB],
      totalCount: 2,
      hasMore: false,
    });
    scheduleEnvelopeSendFn.mockResolvedValue({
      envelopeId: a,
      scheduledSendAt: '2026-12-14T08:30:00+07:00',
      rescheduled: true,
      version: 3,
    });
    cancelEnvelopeScheduledSendFn.mockResolvedValue({
      envelopeId: b,
      cancelled: true,
      version: 6,
    });

    const { container, queryClient } = await mountPanel({
      slug: 'demo',
      canWriteSign: true,
      canAskVy: true,
      canManageEnvelope: () => true,
      defaultExpanded: true,
    });

    // 1. Open Reschedule dialog for itemA (captures expectedVersion: 2 at dialog open time).
    await act(async () => {
      click(byTestId(container, `sign-scheduled-reschedule-${a}`));
    });
    expect(byTestId(container, 'sign-scheduled-confirm')).not.toBeNull();

    // Simulate a background list refresh bumping itemA to version 9 while the confirmation dialog is open.
    await act(async () => {
      queryClient.setQueryData(['sign', 'envelopes', 'scheduled-queue', 'demo'], {
        items: [{ ...itemA, version: 9 }, itemB],
        totalCount: 2,
        hasMore: false,
      });
    });
    await flushQueryEffects();

    await act(async () => {
      click(byTestId(container, 'sign-scheduled-vy-slot'));
      click(byTestId(container, 'sign-scheduled-confirm-ok'));
    });
    await flushQueryEffects();

    expect(scheduleEnvelopeSendFn).toHaveBeenCalledTimes(1);
    expect(scheduleEnvelopeSendFn.mock.calls[0]?.[0]).toMatchObject({
      envelopeId: a,
      expectedVersion: 2,
    });

    // 2. Open Cancel dialog for itemB (captures expectedVersion: 5 at dialog open time).
    await act(async () => {
      click(byTestId(container, `sign-scheduled-cancel-${b}`));
    });
    await act(async () => {
      queryClient.setQueryData(['sign', 'envelopes', 'scheduled-queue', 'demo'], {
        items: [itemA, { ...itemB, version: 11 }],
        totalCount: 2,
        hasMore: false,
      });
    });
    await flushQueryEffects();

    await act(async () => {
      click(byTestId(container, 'sign-scheduled-confirm-ok'));
    });
    await flushQueryEffects();

    expect(cancelEnvelopeScheduledSendFn).toHaveBeenCalledTimes(1);
    expect(cancelEnvelopeScheduledSendFn).toHaveBeenCalledWith({
      envelopeId: b,
      expectedVersion: 5,
    });

    // 2b. Before the list refetch drops b, clicking Send now on the post-cancel overlay omits stale schedule guards.
    sendEnvelopeFn.mockResolvedValueOnce({ envelopeId: b, status: 'sent', version: 7, links: [] });
    await act(async () => {
      click(byTestId(container, `sign-scheduled-send-now-${b}`));
    });
    await act(async () => {
      click(byTestId(container, 'sign-scheduled-confirm-ok'));
    });
    await flushQueryEffects();
    expect(sendEnvelopeFn).toHaveBeenCalledTimes(1);
    expect(sendEnvelopeFn).toHaveBeenCalledWith(b, { expectedVersion: 6 });
    sendEnvelopeFn.mockClear();

    // 3. Batch Send now: itemA conflicts because its schedule was cleared/altered concurrently, itemB sends cleanly.
    const refreshedA = makeItem(101, 4, { version: 8, title: 'Hợp đồng A 101' });
    const refreshedB = makeItem(102, 7, { version: 9, title: 'Hợp đồng B 102' });
    listEnvelopesFn.mockResolvedValue({
      items: [refreshedA, refreshedB],
      totalCount: 2,
      hasMore: false,
    });
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
    });
    await flushQueryEffects();

    sendEnvelopeFn.mockImplementation(async (envelopeId: string) => {
      if (envelopeId === a) {
        throw { code: 'SIGN_VERSION_CONFLICT' };
      }
      return { envelopeId, status: 'sent', version: 10, links: [] };
    });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      click(byTestId(container, 'sign-scheduled-select-all'));
    });
    await act(async () => {
      click(byTestId(container, 'sign-scheduled-batch-send-now'));
    });
    // Background cache mutation while Send now dialog is open must not overwrite the pinned version/schedule!
    await act(async () => {
      queryClient.setQueryData(['sign', 'envelopes', 'scheduled-queue', 'demo'], {
        items: [
          { ...refreshedA, version: 99, scheduledSendAt: new Date(NOW_MS + 48 * HOUR).toISOString() },
          refreshedB,
        ],
        totalCount: 2,
        hasMore: false,
      });
    });
    await flushQueryEffects();

    await act(async () => {
      click(byTestId(container, 'sign-scheduled-confirm-ok'));
    });
    await flushQueryEffects();

    expect(sendEnvelopeFn).toHaveBeenCalledTimes(2);
    expect(sendEnvelopeFn).toHaveBeenNthCalledWith(1, a, {
      expectedVersion: 8,
      expectedScheduledSendAt: refreshedA.scheduledSendAt,
      requireScheduledSend: true,
    });
    expect(sendEnvelopeFn).toHaveBeenNthCalledWith(2, b, {
      expectedVersion: 9,
      expectedScheduledSendAt: refreshedB.scheduledSendAt,
      requireScheduledSend: true,
    });
    // Conflicted row stays selected for inspection/retry, shows conflict message, and queue invalidates to refresh.
    expect(byTestId(container, `sign-scheduled-select-${a}`)?.getAttribute('aria-checked')).toBe('true');
    expect(byTestId(container, `sign-scheduled-select-${b}`)?.getAttribute('aria-checked')).toBe('false');
    expect(byTestId(container, 'sign-scheduled-run-summary')?.textContent).toContain('1/2');
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'envelopes'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'envelope', a] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'events', a] });
  });
});
