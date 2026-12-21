// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for MeetingHookCard (#10851): org-switch secret/draft/error isolation and
// epoch-fenced mutation callbacks, synchronous double-submit and cross-mutation concurrency locks,
// non-pending reset preservation, malformed timestamps and non-finite failure counts, https-only
// hostOf and unsafe URL character rejection, clipboard rejection resilience, and alertdialog/disclosure/checkbox a11y.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MEETING_HOOK_FIELDS, type MeetingHookView, type MeetingHookWithSecret } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  throwOnDateTime: false,
  hookSet: vi.fn<(input: { url: string; fields: string[]; enabled: boolean }) => Promise<MeetingHookWithSecret>>(),
  hookRotate: vi.fn<(input: Record<string, never>) => Promise<MeetingHookWithSecret>>(),
  hookTest: vi.fn<(input: Record<string, never>) => Promise<{ eventId: string; queued: true }>>(),
  hookSwitch: vi.fn<(input: { on: boolean }) => Promise<{ on: boolean }>>(),
  hookClear: vi.fn<(input: Record<string, never>) => Promise<{ cleared: true }>>(),
  copyIntegrationText: vi.fn<(text: string) => Promise<boolean>>(),
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    dateTime: (value: string) => {
      if (state.throwOnDateTime) {
        throw new RangeError('Invalid time value');
      }
      return `dt:${value.slice(0, 16)}`;
    },
  }),
}));

vi.mock('../src/lib/meeting-integrations-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-integrations-workbench.ts')>();
  return {
    ...actual,
    copyIntegrationText: (text: string) => state.copyIntegrationText(text),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });

  const mutationFnFor = (route: string): ((input: unknown) => Promise<unknown>) => {
    if (route === 'meetings.hook.set') {
      return (i) => state.hookSet(i as { url: string; fields: string[]; enabled: boolean });
    }
    if (route === 'meetings.hook.rotateSecret') {
      return (i) => state.hookRotate(i as Record<string, never>);
    }
    if (route === 'meetings.hook.test') {
      return (i) => state.hookTest(i as Record<string, never>);
    }
    if (route === 'meetings.hook.switch') {
      return (i) => state.hookSwitch(i as { on: boolean });
    }
    if (route === 'meetings.hook.clear') {
      return (i) => state.hookClear(i as Record<string, never>);
    }
    return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
  };

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const cached = state.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            ...opts,
            mutationFn: mutationFnFor(path.join('.')),
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingHookCard,
  formatHookTimestamp,
  hostOf,
  resolveOrgIdentityKey,
  safeConsecutiveFailures,
  webhookUrlProblem,
} = await import('../src/components/meeting-hook.tsx');

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 25; i += 1) {
    await Promise.resolve();
  }
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function activeElement(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected input node');
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode | null | undefined): void {
  if (!form) throw new Error('Expected form node to submit');
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function keyDownNode(
  node: FakeDomNode | null | undefined,
  key: string,
  extra: { isComposing?: boolean } = {},
): void {
  if (!node) throw new Error('Expected DOM node for keydown');
  node.dispatchEvent({
    type: 'keydown',
    key,
    isComposing: extra.isComposing ?? false,
    keyCode: key === 'Escape' ? 27 : 0,
    bubbles: true,
    cancelable: true,
  });
}

function buttonByText(rootNode: FakeDomNode, label: string): FakeDomNode | undefined {
  return rootNode.querySelectorAll('button').find((b) => b.textContent === label);
}

function hookView(over: Partial<MeetingHookView> = {}): MeetingHookView {
  return {
    url: 'https://hooks.example.com/minutes',
    fields: ['title', 'summary'],
    enabled: true,
    pausedReason: null,
    secretHint: 'whk_0a1b2c3d',
    previousUntil: null,
    failingSince: null,
    consecutiveFailures: 0,
    lastDeliveryAt: null,
    lastStatus: null,
    createdAt: '2026-12-01T01:00:00.000Z',
    ...over,
  };
}

describe('MeetingHookCard pure hardening helpers (#10851)', () => {
  it('hostOf enforces https: only and strips control, bidi, invisible, and lone-surrogate characters', () => {
    expect(hostOf('https://hooks.example.com/secret-token-path')).toBe('hooks.example.com');
    expect(hostOf('https://hooks.example.com:8443/path')).toBe('hooks.example.com:8443');
    expect(hostOf('https://user:pass@hooks.example.com/secret')).toBe('hooks.example.com');
    expect(hostOf('https://hooks.example.com\u202E/secret')).toBe('hooks.example.com');
    expect(hostOf('https://\u200Bhooks.example.com/secret')).toBe('hooks.example.com');
    expect(hostOf('https://hooks.\uD800example.com/secret')).toBe('hooks.example.com');
    expect(hostOf('https://hooks.\nexample.com/secret')).toBe('hooks.example.com');
    expect(hostOf('https://hooks.\u3164example.com/secret')).toBe('hooks.example.com');

    expect(hostOf('http://hooks.example.com/secret')).toBe('');
    expect(hostOf('javascript:alert(1)')).toBe('');
    expect(hostOf('data:text/html,<h1>x</h1>')).toBe('');
    expect(hostOf('file:///etc/passwd')).toBe('');
    expect(hostOf('not-a-url')).toBe('');
    expect(hostOf('')).toBe('');
  });

  it('webhookUrlProblem rejects invisible, bidi, control, and lone-surrogate characters while allowing clean https URLs', () => {
    expect(webhookUrlProblem('')).toBeNull();
    expect(webhookUrlProblem('   ')).toBeNull();
    expect(webhookUrlProblem('https://hooks.example.com/ludy')).toBeNull();
    expect(webhookUrlProblem('  https://hooks.example.com/ludy  ')).toBeNull();

    const unsafeUrls = [
      'https://hooks.example.com/ludy\u200B',
      'https://hooks.example.com/\u202Eludy',
      'https://hooks.example.com/\u2066ludy\u2069',
      'https://hooks.example.com/ludy\x00',
      'https://hooks.example.com/ludy\r\n',
      'https://hooks.example.com/\tludy',
      'https://hooks.example.com/\uFEFFludy',
      'https://hooks.example.com/\uD800ludy',
      'https://hooks.example.com/\u2800ludy',
      'https://hooks.example.com/\u3164ludy',
      '\u200B',
      '\t',
      'http://hooks.example.com/ludy',
      'https://127.0.0.1/ludy',
    ];
    for (const raw of unsafeUrls) {
      expect(webhookUrlProblem(raw), JSON.stringify(raw)).not.toBeNull();
    }
  });

  it('formatHookTimestamp guards against malformed dates, calendar overflow, and throwing formatters', () => {
    const fmt = (raw: string) => `dt:${raw.slice(0, 10)}`;
    expect(formatHookTimestamp('2026-12-01T02:00:00.000Z', fmt)).toBe('dt:2026-12-01');
    expect(formatHookTimestamp('2024-02-29T10:00:00.000Z', fmt)).toBe('dt:2024-02-29');

    expect(formatHookTimestamp(null, fmt)).toBeNull();
    expect(formatHookTimestamp(undefined, fmt)).toBeNull();
    expect(formatHookTimestamp('', fmt)).toBeNull();
    expect(formatHookTimestamp('   ', fmt)).toBeNull();
    expect(formatHookTimestamp('not-a-timestamp', fmt)).toBeNull();
    expect(formatHookTimestamp('2026-13-01T00:00:00Z', fmt)).toBeNull();
    expect(formatHookTimestamp('2026-02-30T00:00:00Z', fmt)).toBeNull();
    expect(formatHookTimestamp('2026-02-30t00:00:00Z', fmt)).toBeNull();
    expect(formatHookTimestamp('2025-02-29T00:00:00Z', fmt)).toBeNull();
    expect(
      formatHookTimestamp('2026-12-01T02:00:00.000Z', () => {
        throw new RangeError('Invalid time value');
      }),
    ).toBeNull();
    expect(formatHookTimestamp('2026-12-01T02:00:00.000Z', () => 'Invalid Date')).toBeNull();
    expect(formatHookTimestamp('2026-12-01T02:00:00.000Z', () => '   ')).toBeNull();
  });

  it('safeConsecutiveFailures clamps non-finite, negative, float, and oversized values', () => {
    expect(safeConsecutiveFailures(0)).toBe(0);
    expect(safeConsecutiveFailures(3)).toBe(3);
    expect(safeConsecutiveFailures(3.9)).toBe(3);
    expect(safeConsecutiveFailures(0.4)).toBe(0);
    expect(safeConsecutiveFailures(-5)).toBe(0);
    expect(safeConsecutiveFailures(Number.NaN)).toBe(0);
    expect(safeConsecutiveFailures(Number.POSITIVE_INFINITY)).toBe(0);
    expect(safeConsecutiveFailures(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(safeConsecutiveFailures(1e25)).toBe(Number.MAX_SAFE_INTEGER);
    expect(safeConsecutiveFailures(null)).toBe(0);
    expect(safeConsecutiveFailures(undefined)).toBe(0);
    expect(safeConsecutiveFailures('3')).toBe(0);
  });

  it('resolveOrgIdentityKey checks orgId, id, and slug while keeping null stable when absent', () => {
    expect(resolveOrgIdentityKey({ orgId: 'org-uuid-1', slug: 'acme', role: 'owner' })).toBe('org-uuid-1');
    expect(resolveOrgIdentityKey({ id: 'org-id-1', slug: 'acme', role: 'owner' })).toBe('org-id-1');
    expect(resolveOrgIdentityKey({ slug: 'acme', role: 'owner' })).toBe('acme');
    expect(resolveOrgIdentityKey({ role: 'owner' })).toBeNull();
    expect(resolveOrgIdentityKey({ orgId: '   ', slug: '', role: 'owner' })).toBeNull();
    expect(resolveOrgIdentityKey(undefined)).toBeNull();
    expect(resolveOrgIdentityKey(null)).toBeNull();
  });
});

describe('MeetingHookCard mounted StrictMode hardening (#10851)', () => {
  const harness = createScopedDomHarness();
  let container: FakeDomNode;
  let root: Root;

  const renderMounted = async (node: ReactNode, locale: 'en' | 'vi' = 'en') => {
    await act(async () => {
      root.render(
        <StrictMode>
          <QueryClientProvider client={state.client}>
            <IntlProvider locale={locale} messages={catalog(locale)}>
              {node}
            </IntlProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await flushMicrotasks();
    });
  };

  beforeEach(() => {
    state.client.clear();
    state.throwOnDateTime = false;
    vi.clearAllMocks();
    state.copyIntegrationText.mockResolvedValue(true);

    const body = harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
    harness.setMountedRoot(root);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await harness.teardownScopedDom();
  });

  it('clears plaintext secret, drafts, copy timers, confirmClear, and idle errors on org switch, and fences stale in-flight rotations across A->B and A->B->A', async () => {
    const savedA = hookView({ url: 'https://org-a.example.com/hook', fields: ['title'] });
    const savedB = hookView({ url: 'https://org-b.example.com/hook', fields: ['summary'] });
    state.client.setQueryData(['meetings', 'hook', 'get', {}], { switchOn: true, sealing: true, hook: savedA });
    state.client.setQueryData(['org', 'get'], { id: 'org-a', slug: 'org-a', role: 'owner' });

    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');

    await renderMounted(<MeetingHookCard />);

    // Open form, edit URL draft, show a plaintext secret via rotate, copy it (leaving a timer active), and open confirmClear.
    await act(async () => {
      clickNode(container.querySelector('button[aria-expanded]'));
      await flushMicrotasks();
    });
    await act(async () => {
      setInputValue(container.querySelector('input[type="url"]'), 'https://org-a-draft.example.com/new');
      await flushMicrotasks();
    });

    state.hookRotate.mockResolvedValueOnce({ ...savedA, secret: 'whsec_org_a_visible_secret' });
    await act(async () => {
      clickNode(buttonByText(container, en.meetings.hook.rotate));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-hook-secret"]')?.textContent).toContain(
      'whsec_org_a_visible_secret',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-hook-copy-secret"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-hook-copy-secret-status"]')?.textContent).toContain(
      en.meetings.hook.workbench.secretCopied,
    );

    await act(async () => {
      clickNode(buttonByText(container, en.meetings.hook.clear));
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeTruthy();

    // Trigger an idle error in Org A before switching.
    state.hookTest.mockRejectedValueOnce(new Error('org-a-test-failure'));
    await act(async () => {
      clickNode(buttonByText(container, en.meetings.hook.test));
      await flushMicrotasks();
    });
    expect(container.textContent).toContain('org-a-test-failure');

    // Switch to Org B -> secret, drafts, form open state, confirmClear, copy status, and idle error all vanish immediately.
    await act(async () => {
      state.client.setQueryData(['meetings', 'hook', 'get', {}], { switchOn: true, sealing: true, hook: savedB });
      state.client.setQueryData(['org', 'get'], { id: 'org-b', slug: 'org-b', role: 'owner' });
      await flushMicrotasks();
    });
    await renderMounted(<MeetingHookCard />);

    expect(container.querySelector('[data-testid="meeting-hook-secret"]')).toBeNull();
    expect(container.textContent).not.toContain('whsec_org_a_visible_secret');
    expect(container.textContent).not.toContain('org-a-test-failure');
    expect(container.querySelector('form')).toBeNull();
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();

    // Re-open in Org B: draft from Org A is gone and Org B's saved URL is displayed.
    await act(async () => {
      clickNode(container.querySelector('button[aria-expanded]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('input[type="url"]')?.value).toBe('https://org-b.example.com/hook');

    // Start an in-flight rotate in Org B, then switch to Org C before it resolves -> secret must NEVER appear in Org C.
    const inflightRotateB = createDeferred<MeetingHookWithSecret>();
    state.hookRotate.mockReturnValueOnce(inflightRotateB.promise);
    invalidateSpy.mockClear();

    await act(async () => {
      clickNode(buttonByText(container, en.meetings.hook.rotate));
      await flushMicrotasks();
    });
    expect(state.hookRotate).toHaveBeenCalledTimes(2);

    await act(async () => {
      state.client.setQueryData(['meetings', 'hook', 'get', {}], { switchOn: true, sealing: true, hook: savedA });
      state.client.setQueryData(['org', 'get'], { id: 'org-c', slug: 'org-c', role: 'owner' });
      await flushMicrotasks();
    });
    await renderMounted(<MeetingHookCard />);

    // Also switch back to Org B (B -> C -> B) before the original Org B rotation settles: epoch changed so it is still fenced!
    await act(async () => {
      state.client.setQueryData(['meetings', 'hook', 'get', {}], { switchOn: true, sealing: true, hook: savedB });
      state.client.setQueryData(['org', 'get'], { id: 'org-b', slug: 'org-b', role: 'owner' });
      await flushMicrotasks();
    });
    await renderMounted(<MeetingHookCard />);

    invalidateSpy.mockClear();
    await act(async () => {
      inflightRotateB.resolve({ ...savedB, secret: 'whsec_stale_epoch_secret' });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-hook-secret"]')).toBeNull();
    expect(container.textContent).not.toContain('whsec_stale_epoch_secret');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Start an in-flight save in Org B that rejects after switching to Org C -> Org C must not show Org B's error.
    await act(async () => {
      clickNode(container.querySelector('button[aria-expanded]'));
      await flushMicrotasks();
    });
    const inflightSaveB = createDeferred<MeetingHookWithSecret>();
    state.hookSet.mockReturnValueOnce(inflightSaveB.promise);
    await act(async () => {
      submitForm(container.querySelector('form'));
      await flushMicrotasks();
    });

    await act(async () => {
      state.client.setQueryData(['org', 'get'], { id: 'org-c', slug: 'org-c', role: 'owner' });
      await flushMicrotasks();
    });
    await renderMounted(<MeetingHookCard />);

    invalidateSpy.mockClear();
    await act(async () => {
      inflightSaveB.reject(new Error('org-b-stale-save-error'));
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('org-b-stale-save-error');
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('keeps state intact when orgQuery has a stable null identity key ({ role: owner }) and fences unmount callbacks', async () => {
    const saved = hookView({ url: 'https://stable-null.example.com/hook', fields: ['title'] });
    state.client.setQueryData(['meetings', 'hook', 'get', {}], { switchOn: true, sealing: true, hook: saved });
    state.client.setQueryData(['org', 'get'], { role: 'owner' });

    await renderMounted(<MeetingHookCard />);
    await act(async () => {
      clickNode(container.querySelector('button[aria-expanded]'));
      await flushMicrotasks();
    });
    await act(async () => {
      setInputValue(container.querySelector('input[type="url"]'), 'https://edited.example.com/hook');
      await flushMicrotasks();
    });

    // Re-rendering with another { role: 'owner' } object (stable null key) must NOT wipe the draft or close the form.
    await act(async () => {
      state.client.setQueryData(['org', 'get'], { role: 'owner' });
      await flushMicrotasks();
    });
    await renderMounted(<MeetingHookCard />);
    expect(container.querySelector('input[type="url"]')?.value).toBe('https://edited.example.com/hook');

    // Unmount while rotate is in flight -> resolving does not throw or invalidate queries.
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    const unmountRotate = createDeferred<MeetingHookWithSecret>();
    state.hookRotate.mockReturnValueOnce(unmountRotate.promise);
    await act(async () => {
      clickNode(buttonByText(container, en.meetings.hook.rotate));
      await flushMicrotasks();
    });
    invalidateSpy.mockClear();
    await act(async () => {
      root.unmount();
      harness.setMountedRoot(null);
      unmountRotate.resolve({ ...saved, secret: 'whsec_after_unmount' });
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('blocks synchronous double-submits and overlapping mutations while preserving live pending state', async () => {
    const saved = hookView({ url: 'https://hooks.example.com/live', fields: ['title'] });
    state.client.setQueryData(['meetings', 'hook', 'get', {}], { switchOn: true, sealing: true, hook: saved });
    state.client.setQueryData(['org', 'get'], { orgId: 'org-1', slug: 'org-1', role: 'owner' });

    await renderMounted(<MeetingHookCard />);
    await act(async () => {
      clickNode(container.querySelector('button[aria-expanded]'));
      await flushMicrotasks();
    });

    const saveGate = createDeferred<MeetingHookWithSecret>();
    state.hookSet.mockReturnValue(saveGate.promise);

    // Fire two submits plus rotate, test, and switch in the same synchronous tick before React re-renders.
    const form = container.querySelector('form');
    const rotateBtn = buttonByText(container, en.meetings.hook.rotate);
    const testBtn = buttonByText(container, en.meetings.hook.test);
    const flipBtn = buttonByText(container, en.meetings.hook.switchTurnOff);
    await act(async () => {
      submitForm(form);
      submitForm(form);
      clickNode(rotateBtn);
      clickNode(testBtn);
      clickNode(flipBtn);
      await flushMicrotasks();
    });
    expect(state.hookSet).toHaveBeenCalledTimes(1);
    expect(state.hookRotate).not.toHaveBeenCalled();
    expect(state.hookTest).not.toHaveBeenCalled();
    expect(state.hookSwitch).not.toHaveBeenCalled();

    // Every mutation control is disabled while save is pending, and Save keeps its loading indicator.
    const saveBtn = buttonByText(container, en.meetings.hook.save);
    expect(saveBtn?.getAttribute('aria-busy')).toBe('true');
    expect(saveBtn?.disabled).toBe(true);
    expect(buttonByText(container, en.meetings.hook.pause)?.disabled).toBe(true);
    expect(buttonByText(container, en.meetings.hook.rotate)?.disabled).toBe(true);
    expect(buttonByText(container, en.meetings.hook.test)?.disabled).toBe(true);
    expect(buttonByText(container, en.meetings.hook.clear)?.disabled).toBe(true);
    expect(buttonByText(container, en.meetings.hook.switchTurnOff)?.disabled).toBe(true);

    // Editing the URL while save is pending must NOT reset the pending save state.
    await act(async () => {
      setInputValue(container.querySelector('input[type="url"]'), 'https://hooks.example.com/other');
      await flushMicrotasks();
    });
    expect(buttonByText(container, en.meetings.hook.save)?.getAttribute('aria-busy')).toBe('true');

    // Settle save -> lock releases and subsequent rotate works.
    await act(async () => {
      saveGate.resolve({ ...saved, secret: null });
      await flushMicrotasks();
    });
    expect(buttonByText(container, en.meetings.hook.rotate)?.disabled).toBe(false);

    const rotateGate = createDeferred<MeetingHookWithSecret>();
    state.hookRotate.mockReturnValueOnce(rotateGate.promise);
    await act(async () => {
      clickNode(buttonByText(container, en.meetings.hook.rotate));
      clickNode(buttonByText(container, en.meetings.hook.rotate));
      await flushMicrotasks();
    });
    expect(state.hookRotate).toHaveBeenCalledTimes(1);
    expect(buttonByText(container, en.meetings.hook.rotate)?.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      rotateGate.resolve({ ...saved, secret: 'whsec_after_lock_release' });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-hook-secret"]')?.textContent).toContain(
      'whsec_after_lock_release',
    );
  });

  it('handles malformed timestamps, non-finite failure counts, unsafe pasted URLs, and clipboard rejections safely', async () => {
    state.throwOnDateTime = true;
    const badView = hookView({
      url: 'https://hooks.example.com/good',
      lastDeliveryAt: 'not-a-real-timestamp',
      previousUntil: '2026-02-30T00:00:00Z',
      consecutiveFailures: Number.NaN,
    });
    state.client.setQueryData(['meetings', 'hook', 'get', {}], { switchOn: true, sealing: true, hook: badView });
    state.client.setQueryData(['org', 'get'], { orgId: 'org-1', role: 'member' });

    await renderMounted(<MeetingHookCard />);
    expect(container.querySelector('[data-testid="meeting-hook"]')).toBeTruthy();
    expect(container.textContent).not.toContain('NaN');
    expect(container.textContent).not.toContain('Invalid Date');

    // Also test non-https / bidi URL in savedWhileOff view (switchOn: false).
    await act(async () => {
      state.client.setQueryData(['meetings', 'hook', 'get', {}], {
        switchOn: false,
        sealing: true,
        hook: hookView({ url: 'http://insecure.example.com/secret-token' }),
      });
      await flushMicrotasks();
    });
    await renderMounted(<MeetingHookCard />);
    const savedWhileOff = container.querySelector('[data-testid="meeting-hook-saved"]');
    expect(savedWhileOff?.textContent).not.toContain('insecure.example.com');
    expect(savedWhileOff?.textContent).not.toContain('secret-token');

    // Switch back on, open form, and paste a URL with invisible zero-width and bidi chars.
    state.throwOnDateTime = false;
    await act(async () => {
      state.client.setQueryData(['meetings', 'hook', 'get', {}], { switchOn: true, sealing: true, hook: badView });
      await flushMicrotasks();
    });
    await renderMounted(<MeetingHookCard />);
    await act(async () => {
      clickNode(container.querySelector('button[aria-expanded]'));
      await flushMicrotasks();
    });

    const urlInput = container.querySelector('input[type="url"]');
    await act(async () => {
      setInputValue(urlInput, 'https://hooks.example.com/\u200B\u202Ebad');
      await flushMicrotasks();
    });
    expect(urlInput?.getAttribute('aria-invalid')).toBe('true');
    expect(container.textContent).toContain(en.meetings.hook.urlRule);
    expect(buttonByText(container, en.meetings.hook.save)?.disabled).toBe(true);
    await act(async () => {
      submitForm(container.querySelector('form'));
      await flushMicrotasks();
    });
    expect(state.hookSet).not.toHaveBeenCalled();

    // Clipboard rejection on both secret copy and sample JSON copy sets status to failed without unhandled rejections.
    state.hookRotate.mockResolvedValueOnce({ ...badView, secret: 'whsec_copy_reject_test' });
    await act(async () => {
      clickNode(buttonByText(container, en.meetings.hook.rotate));
      await flushMicrotasks();
    });

    state.copyIntegrationText.mockRejectedValueOnce(new Error('clipboard permission denied'));
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-hook-copy-secret"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-hook-copy-secret-status"]')?.textContent).toContain(
      en.meetings.hook.workbench.copyFailed,
    );

    state.copyIntegrationText.mockRejectedValueOnce(new Error('clipboard unavailable'));
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-hook-copy-sample"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-hook-copy-sample-status"]')?.textContent).toContain(
      en.meetings.hook.workbench.copyFailed,
    );

    // Org switch while copyIntegrationText is pending suppresses stale copy status updates.
    const deferredCopy = createDeferred<boolean>();
    state.copyIntegrationText.mockReturnValueOnce(deferredCopy.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-hook-copy-sample"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      state.client.setQueryData(['org', 'get'], { orgId: 'org-2', role: 'member' });
      await flushMicrotasks();
    });
    await renderMounted(<MeetingHookCard />);
    await act(async () => {
      deferredCopy.resolve(true);
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain(en.meetings.hook.workbench.sampleCopied);
  });

  it('enforces alertdialog focus management, disclosure aria-controls, semantic div wrappers, checkbox htmlFor association, and 44px phone targets', async () => {
    const saved = hookView({ url: 'https://hooks.example.com/a11y', fields: ['title'] });
    state.client.setQueryData(['meetings', 'hook', 'get', {}], { switchOn: true, sealing: true, hook: saved });
    state.client.setQueryData(['org', 'get'], { orgId: 'org-1', role: 'owner' });

    await renderMounted(<MeetingHookCard />);

    // Disclosure button sets aria-expanded + aria-controls pointing to an existing container ID.
    const toggleBtn = container.querySelector('button[aria-expanded]');
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('false');
    const controlsId = toggleBtn?.getAttribute('aria-controls');
    expect(controlsId).toBeTruthy();
    const formContainerCollapsed = container.querySelector(`[id="${controlsId}"]`);
    expect(formContainerCollapsed).toBeTruthy();
    expect(formContainerCollapsed?.querySelector('form')).toBeNull();

    // No <p> wraps a <button> or [role="alertdialog"].
    for (const p of container.querySelectorAll('p')) {
      expect(p.querySelector('button')).toBeNull();
      expect(p.querySelector('[role="alertdialog"]')).toBeNull();
    }

    // Expand disclosure -> aria-expanded="true" and container holds the <form>.
    await act(async () => {
      clickNode(toggleBtn);
      await flushMicrotasks();
    });
    expect(toggleBtn?.getAttribute('aria-expanded')).toBe('true');
    const formContainerExpanded = container.querySelector(`[id="${controlsId}"]`);
    expect(formContainerExpanded?.querySelector('form')).toBeTruthy();

    // Checkboxes use htmlFor + useId without redundant aria-label on role="checkbox", and keep >= 44px phone targets.
    const fieldset = container.querySelector('fieldset');
    const fieldLabels = fieldset?.querySelectorAll('label') ?? [];
    const roleCheckboxes = fieldset?.querySelectorAll('[role="checkbox"]') ?? [];
    expect(fieldLabels.length).toBe(MEETING_HOOK_FIELDS.length);
    expect(roleCheckboxes.length).toBe(MEETING_HOOK_FIELDS.length);
    for (const cb of roleCheckboxes) {
      expect(cb.getAttribute('aria-label')).toBeNull();
    }
    for (const label of fieldLabels) {
      const targetId = label.getAttribute('for');
      expect(targetId).toBeTruthy();
      expect(fieldset?.querySelector(`[id="${targetId}"]`)).toBeTruthy();
      expect(label.className).toContain('max-md:min-h-11');
    }

    // Every button carries the >= 44px mobile touch target class.
    for (const btn of container.querySelectorAll('button')) {
      expect(btn.className).toContain('max-md:min-h-11');
    }

    // Open confirmClear inside form -> focus moves into alertdialog (Cancel button).
    const clearTrigger = buttonByText(container, en.meetings.hook.clear);
    await act(async () => {
      clickNode(clearTrigger);
      await flushMicrotasks();
    });
    const dialog = container.querySelector('[role="alertdialog"]');
    expect(dialog?.tagName).toBe('DIV');
    const cancelBtn = dialog ? buttonByText(dialog, en.meetings.hook.cancel) : undefined;
    expect(cancelBtn).toBeTruthy();
    expect(activeElement()).toBe(cancelBtn);

    // Clicking Cancel closes alertdialog and restores focus to the Clear trigger button.
    await act(async () => {
      clickNode(cancelBtn);
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(activeElement()).toBe(buttonByText(container, en.meetings.hook.clear));

    // Re-open confirmClear -> IME Escape does NOT close, plain Escape closes and restores focus to Clear trigger.
    await act(async () => {
      clickNode(buttonByText(container, en.meetings.hook.clear));
      await flushMicrotasks();
    });
    const dialogAgain = container.querySelector('[role="alertdialog"]');
    expect(dialogAgain).toBeTruthy();
    await act(async () => {
      keyDownNode(dialogAgain, 'Escape', { isComposing: true });
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeTruthy();

    await act(async () => {
      keyDownNode(dialogAgain, 'Escape');
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(activeElement()).toBe(buttonByText(container, en.meetings.hook.clear));

    // Escape while clear mutation is pending must NOT close the dialog.
    await act(async () => {
      clickNode(buttonByText(container, en.meetings.hook.clear));
      await flushMicrotasks();
    });
    const clearGate = createDeferred<{ cleared: true }>();
    state.hookClear.mockReturnValueOnce(clearGate.promise);
    const activeDialog = container.querySelector('[role="alertdialog"]');
    await act(async () => {
      clickNode(activeDialog ? buttonByText(activeDialog, en.meetings.hook.clear) : undefined);
      await flushMicrotasks();
    });
    await act(async () => {
      keyDownNode(container.querySelector('[role="alertdialog"]'), 'Escape');
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeTruthy();
    await act(async () => {
      clearGate.resolve({ cleared: true });
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();

    // Also verify meeting-hook-saved (switchOn: false) uses semantic <div> wrapper and manages alertdialog focus.
    await act(async () => {
      state.client.setQueryData(['meetings', 'hook', 'get', {}], { switchOn: false, sealing: true, hook: saved });
      await flushMicrotasks();
    });
    await renderMounted(<MeetingHookCard />);
    const savedBanner = container.querySelector('[data-testid="meeting-hook-saved"]');
    expect(savedBanner?.tagName).toBe('DIV');
    await act(async () => {
      clickNode(savedBanner ? buttonByText(savedBanner, en.meetings.hook.clear) : undefined);
      await flushMicrotasks();
    });
    const offDialog = savedBanner?.querySelector('[role="alertdialog"]');
    expect(offDialog?.tagName).toBe('DIV');
    const offCancel = offDialog ? buttonByText(offDialog, en.meetings.hook.cancel) : undefined;
    expect(activeElement()).toBe(offCancel);
    await act(async () => {
      keyDownNode(offDialog, 'Escape');
      await flushMicrotasks();
    });
    expect(savedBanner?.querySelector('[role="alertdialog"]')).toBeNull();
    expect(activeElement()).toBe(savedBanner ? buttonByText(savedBanner, en.meetings.hook.clear) : undefined);
  });
});
