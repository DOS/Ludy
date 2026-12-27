// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for MinutesTemplatesCard (#11642):
// - Synchronous double-submit / double-click / double-confirm locks across create, update, duplicate, archive
// - IME composition guard and upper-bound code-point validation + payload normalization
// - Cross-org fencing, workbench state reset, and stale mutation callback isolation (no toast, no invalidation, no focus theft, no stale error)
// - List query failure recovery with accessible role="alert" / aria-live="assertive" wrapper, mobile retry target, synchronous retry lock, and malformed array/section guards
// - useId()-scoped disjoint DOM IDs across two mounted cards and cancelAnimationFrame cleanup on unmount/reset
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { StrictMode, act, cloneElement, type ReactElement, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SECTION_HINT_MAX,
  SECTION_TITLE_MAX,
  TEMPLATE_NAME_MAX,
  zMinutesTemplateCreate,
  zMinutesTemplateUpdate,
  type MinutesTemplateView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const TPL_1 = '00000000-0000-7000-8000-000000011642';
const TPL_2 = '00000000-0000-7000-8000-000000011643';
const TPL_3 = '00000000-0000-7000-8000-000000011644';
const TPL_4 = '00000000-0000-7000-8000-000000011645';
const AT = '2026-12-22T00:00:00.000Z';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTemplate(
  id: string,
  name: string,
  sections: Array<{ key: string; title: string; hint: string }> = [{ key: 's1', title: 'Summary', hint: '' }],
  archived = false,
): MinutesTemplateView {
  return {
    id,
    name,
    sections,
    archived,
    createdAt: AT,
    updatedAt: AT,
  };
}

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  listHandler: null as (() => Promise<unknown>) | null,
  listCalls: 0,
  templates: [] as MinutesTemplateView[],
  createCalls: [] as Array<Record<string, unknown>>,
  createGate: null as Deferred<void> | null,
  createNextError: null as unknown,
  updateCalls: [] as Array<Record<string, unknown>>,
  updateGate: null as Deferred<void> | null,
  updateNextError: null as unknown,
  archiveCalls: [] as Array<Record<string, unknown>>,
  archiveGate: null as Deferred<void> | null,
  archiveNextError: null as unknown,
  toastCalls: [] as Array<{ message: string; variant?: string | undefined }>,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, variant?: string) => {
    state.toastCalls.push({ message, variant });
  },
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: ({
    render,
    disabled,
    onConfirm,
  }: {
    render?: ReactElement<{ disabled?: boolean }>;
    disabled?: boolean;
    onConfirm: () => void;
  }) => (
    <span data-testid="mock-confirm-dialog" data-disabled={disabled ? 'true' : 'false'}>
      {render ? cloneElement(render, { disabled: Boolean(disabled || render.props.disabled) }) : null}
      <button type="button" data-testid="mock-confirm-accept" onClick={onConfirm}>
        confirm
      </button>
    </span>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'meetings.template.list') {
                  state.listCalls += 1;
                  if (state.listHandler) return state.listHandler();
                  return { templates: state.templates };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'meetings.template.create') {
              state.createCalls.push(input);
              if (state.createGate) await state.createGate.promise;
              if (state.createNextError !== null) {
                const err = state.createNextError;
                state.createNextError = null;
                throw err;
              }
              return { templateId: TPL_4, archived: false };
            }
            if (route === 'meetings.template.update') {
              state.updateCalls.push(input);
              if (state.updateGate) await state.updateGate.promise;
              if (state.updateNextError !== null) {
                const err = state.updateNextError;
                state.updateNextError = null;
                throw err;
              }
              return { templateId: String(input.templateId ?? TPL_1), archived: false };
            }
            if (route === 'meetings.template.archive') {
              state.archiveCalls.push(input);
              if (state.archiveGate) await state.archiveGate.promise;
              if (state.archiveNextError !== null) {
                const err = state.archiveNextError;
                state.archiveNextError = null;
                throw err;
              }
              return { templateId: String(input.templateId ?? TPL_1), archived: true };
            }
            return {};
          };
        }
        return makeApi([...path, prop]);
      },
    });

  const apiProxy = makeApi([]);
  return {
    orpc: apiProxy,
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MinutesTemplatesCard } = await import('../src/components/minutes-templates.tsx');
const { setCurrentOrg } = await import('../src/lib/http-fetch.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeControl(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode, extra: Record<string, unknown> = {}): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true, ...extra });
}

function findButtonByText(root: FakeDomNode, text: string): FakeDomNode {
  const match = root.querySelectorAll('button').find((btn) => btn.textContent.trim() === text);
  if (!match) throw new Error(`Button "${text}" not found`);
  return match;
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 80): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('MinutesTemplatesCard interactive hardening (#11642)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.listHandler = null;
    state.listCalls = 0;
    state.templates = [
      makeTemplate(TPL_1, 'Weekly Sync', [{ key: 's1', title: 'Outcomes', hint: 'Key updates' }]),
      makeTemplate(TPL_2, 'Client Call', [{ key: 's1', title: 'Needs', hint: '' }]),
      makeTemplate(TPL_3, 'Old Layout', [{ key: 's1', title: 'Notes', hint: '' }], true),
    ];
    state.createCalls = [];
    state.createGate = null;
    state.createNextError = null;
    state.updateCalls = [];
    state.updateGate = null;
    state.updateNextError = null;
    state.archiveCalls = [];
    state.archiveGate = null;
    state.archiveNextError = null;
    state.toastCalls = [];
    setCurrentOrg('org-alpha');
    state.queryClient.setQueryData(['org', 'get'], { orgId: 'org-alpha-id', slug: 'org-alpha', role: 'owner' });
    setActiveLocale('en');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    state.createGate?.resolve();
    state.updateGate?.resolve();
    state.archiveGate?.resolve();
    await domHarness.teardownScopedDom();
    setCurrentOrg(null);
    setActiveLocale('vi');
  });

  async function mountNode(initial: ReactNode): Promise<{
    container: FakeDomNode;
    rerender: (next: ReactNode) => Promise<void>;
    unmount: () => Promise<void>;
  }> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root: Root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const wrap = (node: ReactNode) => (
      <StrictMode>
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="en" messages={catalog('en')}>
            {node}
          </IntlProvider>
        </QueryClientProvider>
      </StrictMode>
    );

    await act(async () => {
      root.render(wrap(initial));
    });

    return {
      container,
      rerender: async (next: ReactNode) => {
        await act(async () => {
          root.render(wrap(next));
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
        domHarness.setMountedRoot(null);
      },
    };
  }

  it('guards rapid double-submit on create and update, releases lock on error, and normalizes submitted payloads', async () => {
    const { container } = await mountNode(<MinutesTemplatesCard />);
    await waitUntil(() => container.querySelectorAll('[data-testid="minutes-template"]').length === 3, 'templates rendered');

    // 1. Open NewTemplate form and test synchronous double-submit lock + payload normalization.
    await act(async () => {
      clickNode(findButtonByText(container, en.minutesTemplates.create));
    });
    const form = container.querySelector('form')!;
    const inputs = form.querySelectorAll('input');
    const textarea = form.querySelector('textarea')!;
    await act(async () => {
      typeControl(inputs[0]!, '  Sprint   Review\u200B  ');
      typeControl(inputs[1]!, '  Key\u0007  Wins  ');
      typeControl(textarea, '  Keep   concise\nplease  ');
    });

    state.createGate = deferred<void>();
    state.createNextError = new Error('temporary create failure');
    await act(async () => {
      submitForm(form);
      submitForm(form);
    });
    expect(state.createCalls).toHaveLength(1);
    expect(state.createCalls[0]).toEqual({
      name: 'Sprint Review',
      sections: [{ title: 'Key Wins', hint: 'Keep concise please' }],
    });

    // Release failed create -> error renders and lock releases so retry succeeds.
    await act(async () => {
      state.createGate!.resolve();
      state.createGate = null;
    });
    await waitUntil(() => container.textContent.includes('temporary create failure'), 'create error rendered');

    state.createGate = deferred<void>();
    await act(async () => {
      submitForm(form);
      submitForm(form);
    });
    expect(state.createCalls).toHaveLength(2);
    await act(async () => {
      state.createGate!.resolve();
      state.createGate = null;
    });
    await waitUntil(() => state.toastCalls.some((item) => item.message === en.minutesTemplates.created), 'created toast fired');

    // 2. Open Edit form on row 1 and verify synchronous double-submit lock + payload normalization.
    const firstRow = container.querySelectorAll('[data-testid="minutes-template"]')[0]!;
    await act(async () => {
      clickNode(findButtonByText(firstRow, en.minutesTemplates.edit));
    });
    const editForm = firstRow.querySelector('form')!;
    const editInputs = editForm.querySelectorAll('input');
    await act(async () => {
      typeControl(editInputs[0]!, '  Weekly   Sync v2  ');
      typeControl(editInputs[1]!, '  Updated   Outcomes  ');
    });

    state.updateGate = deferred<void>();
    await act(async () => {
      submitForm(editForm);
      submitForm(editForm);
    });
    expect(state.updateCalls).toHaveLength(1);
    expect(state.updateCalls[0]).toEqual({
      templateId: TPL_1,
      name: 'Weekly Sync v2',
      sections: [{ key: 's1', title: 'Updated Outcomes', hint: 'Key updates' }],
    });
    await act(async () => {
      state.updateGate!.resolve();
      state.updateGate = null;
    });
    await waitUntil(() => state.toastCalls.some((item) => item.message === en.minutesTemplates.saved), 'saved toast fired');
  });

  it('guards rapid double-click on Duplicate and Archive, and disables the ConfirmDialog archive trigger while in flight', async () => {
    const { container } = await mountNode(<MinutesTemplatesCard />);
    await waitUntil(() => container.querySelectorAll('[data-testid="minutes-template"]').length === 3, 'templates rendered');

    const firstRow = container.querySelectorAll('[data-testid="minutes-template"]')[0]!;
    const dupBtn = firstRow.querySelector('[data-testid="minutes-templates-duplicate"]')!;

    state.createGate = deferred<void>();
    await act(async () => {
      clickNode(dupBtn);
      clickNode(dupBtn);
    });
    expect(state.createCalls).toHaveLength(1);
    await act(async () => {
      state.createGate!.resolve();
      state.createGate = null;
    });
    await waitUntil(() => state.toastCalls.some((item) => item.message === en.minutesTemplates.duplicated), 'duplicated toast fired');

    // Archive double-confirm lock + ConfirmDialog trigger disabled while archive mutation is in flight.
    const confirmWrap = firstRow.querySelector('[data-testid="mock-confirm-dialog"]')!;
    const confirmAccept = firstRow.querySelector('[data-testid="mock-confirm-accept"]')!;
    const archiveTrigger = findButtonByText(confirmWrap, en.minutesTemplates.archive);
    // The row's actions exclude each other, so the trigger waits for the duplicate to settle.
    await waitUntil(() => !archiveTrigger.disabled, 'duplicate settled');

    state.archiveGate = deferred<void>();
    state.archiveNextError = new Error('archive network error');
    await act(async () => {
      clickNode(confirmAccept);
      clickNode(confirmAccept);
    });
    expect(state.archiveCalls).toHaveLength(1);
    expect(confirmWrap.getAttribute('data-disabled')).toBe('true');
    expect(archiveTrigger.disabled).toBe(true);

    // After failure settles, trigger re-enables and lock releases for retry.
    await act(async () => {
      state.archiveGate!.resolve();
      state.archiveGate = null;
    });
    await waitUntil(() => firstRow.textContent.includes('archive network error'), 'archive error rendered');
    expect(confirmWrap.getAttribute('data-disabled')).toBe('false');
    expect(archiveTrigger.disabled).toBe(false);

    await act(async () => {
      clickNode(confirmAccept);
    });
    expect(state.archiveCalls).toHaveLength(2);
    await waitUntil(() => state.toastCalls.some((item) => item.message === en.minutesTemplates.archivedDone), 'archived toast fired');
  });

  it('excludes the other actions of a row while one is in flight, and keeps the preview when the template is archived under an open editor (#11007)', async () => {
    const { container } = await mountNode(<MinutesTemplatesCard />);
    await waitUntil(() => container.querySelectorAll('[data-testid="minutes-template"]').length === 3, 'templates rendered');

    const firstRow = container.querySelectorAll('[data-testid="minutes-template"]')[0]!;
    const dupBtn = firstRow.querySelector('[data-testid="minutes-templates-duplicate"]')!;
    const editBtn = findButtonByText(firstRow, en.minutesTemplates.edit);
    const confirmAccept = firstRow.querySelector('[data-testid="mock-confirm-accept"]')!;

    state.createGate = deferred<void>();
    await act(async () => {
      clickNode(dupBtn);
      clickNode(confirmAccept);
    });
    expect(state.createCalls).toHaveLength(1);
    expect(state.archiveCalls).toHaveLength(0);
    await waitUntil(() => editBtn.disabled, 'edit disabled while duplicating');
    await act(async () => {
      state.createGate!.resolve();
      state.createGate = null;
    });
    await waitUntil(() => !editBtn.disabled, 'edit enabled again');

    await act(async () => {
      clickNode(editBtn);
    });
    expect(firstRow.querySelector('form')).not.toBeNull();

    state.templates = [makeTemplate(TPL_1, 'Weekly Sync', [{ key: 's1', title: 'Outcomes', hint: 'Key updates' }], true)];
    await act(async () => {
      await state.queryClient.invalidateQueries({ queryKey: ['meetings', 'template'] });
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="minutes-template"]').length === 1, 'archived list rendered');
    const archivedRow = container.querySelector('[data-testid="minutes-template"]')!;
    expect(archivedRow.querySelector('form')).toBeNull();
    expect(archivedRow.textContent).toContain('Outcomes');
  });

  it('blocks form submission during IME composition and enforces code-point max lengths in ready', async () => {
    const { container } = await mountNode(<MinutesTemplatesCard />);
    await waitUntil(() => container.querySelectorAll('[data-testid="minutes-template"]').length === 3, 'templates rendered');

    await act(async () => {
      clickNode(findButtonByText(container, en.minutesTemplates.create));
    });
    const form = container.querySelector('form')!;
    const inputs = form.querySelectorAll('input');
    const textarea = form.querySelector('textarea')!;
    const submitBtn = findButtonByText(form, en.minutesTemplates.createSubmit);

    // Fill valid values first.
    await act(async () => {
      typeControl(inputs[0]!, 'Valid Template');
      typeControl(inputs[1]!, 'Valid Section');
    });
    expect(submitBtn.disabled).toBe(false);

    // IME compositionStart blocks submit until compositionEnd.
    await act(async () => {
      form.dispatchEvent({ type: 'compositionstart', bubbles: true, cancelable: true });
      submitForm(form);
    });
    expect(state.createCalls).toHaveLength(0);

    await act(async () => {
      form.dispatchEvent({ type: 'compositionend', bubbles: true, cancelable: true });
    });

    // Direct isComposing on submit event is also blocked.
    await act(async () => {
      submitForm(form, { isComposing: true });
    });
    expect(state.createCalls).toHaveLength(0);

    // Over TEMPLATE_NAME_MAX disables submit and blocks submitForm.
    await act(async () => {
      typeControl(inputs[0]!, 'a'.repeat(TEMPLATE_NAME_MAX + 1));
    });
    expect(submitBtn.disabled).toBe(true);
    await act(async () => {
      submitForm(form);
    });
    expect(state.createCalls).toHaveLength(0);

    // Over SECTION_TITLE_MAX disables submit.
    await act(async () => {
      typeControl(inputs[0]!, 'Valid Template');
      typeControl(inputs[1]!, 't'.repeat(SECTION_TITLE_MAX + 1));
    });
    expect(submitBtn.disabled).toBe(true);
    await act(async () => {
      submitForm(form);
    });
    expect(state.createCalls).toHaveLength(0);

    // Over SECTION_HINT_MAX disables submit.
    await act(async () => {
      typeControl(inputs[1]!, 'Valid Section');
      typeControl(textarea, 'h'.repeat(SECTION_HINT_MAX + 1));
    });
    expect(submitBtn.disabled).toBe(true);
    await act(async () => {
      submitForm(form);
    });
    expect(state.createCalls).toHaveLength(0);

    // Exact boundary lengths pass and submit cleanly.
    await act(async () => {
      typeControl(inputs[0]!, 'n'.repeat(TEMPLATE_NAME_MAX));
      typeControl(inputs[1]!, 't'.repeat(SECTION_TITLE_MAX));
      typeControl(textarea, 'h'.repeat(SECTION_HINT_MAX));
    });
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitForm(form);
    });
    expect(state.createCalls).toHaveLength(1);
  });

  it('resets workbench state on org switch and ignores stale in-flight onSuccess/onError callbacks', async () => {
    state.templates = [
      makeTemplate(TPL_1, 'Alpha One'),
      makeTemplate(TPL_2, 'Alpha Two'),
      makeTemplate(TPL_3, 'Alpha Archived', [{ key: 's1', title: 'Old', hint: '' }], true),
      makeTemplate(TPL_4, 'Alpha Four'),
    ];
    const invalidateSpy = vi.spyOn(state.queryClient, 'invalidateQueries');
    const { container, rerender } = await mountNode(<MinutesTemplatesCard />);
    await waitUntil(() => container.querySelectorAll('[data-testid="minutes-template"]').length === 4, '4 templates rendered');

    // Set filter, search query, open edit form on row 1, and start an in-flight create in NewTemplate.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-templates-filter-active"]')!);
      typeControl(container.querySelector('[data-testid="minutes-templates-search"]')!, 'Alpha');
      clickNode(findButtonByText(container, en.minutesTemplates.create));
    });
    const newForm = container.querySelector('form')!;
    const newInputs = newForm.querySelectorAll('input');
    await act(async () => {
      typeControl(newInputs[0]!, 'Org Alpha Draft');
      typeControl(newInputs[1]!, 'Org Alpha Section');
    });

    // Also open Edit on first row and start a failing update that will reject after org switch.
    const firstRow = container.querySelectorAll('[data-testid="minutes-template"]')[0]!;
    await act(async () => {
      clickNode(findButtonByText(firstRow, en.minutesTemplates.edit));
    });
    const editForm = firstRow.querySelector('form')!;

    state.createGate = deferred<void>();
    state.updateGate = deferred<void>();
    state.updateNextError = new Error('stale org alpha error');
    await act(async () => {
      submitForm(newForm);
      submitForm(editForm);
    });
    expect(state.createCalls).toHaveLength(1);
    expect(state.updateCalls).toHaveLength(1);

    // Switch to Org Beta while both Org Alpha mutations are still in flight.
    invalidateSpy.mockClear();
    state.toastCalls = [];
    const orgBetaTemplates = [makeTemplate('00000000-0000-7000-8000-000000022222', 'Beta Standing')];
    state.templates = orgBetaTemplates;
    await act(async () => {
      setCurrentOrg('org-beta');
      state.queryClient.clear();
      state.queryClient.setQueryData(['org', 'get'], { orgId: 'org-beta-id', slug: 'org-beta', role: 'owner' });
      state.queryClient.setQueryData(['meetings', 'template', 'list', {}], { templates: orgBetaTemplates });
    });
    await rerender(<MinutesTemplatesCard />);

    await waitUntil(() => container.textContent.includes('Beta Standing'), 'org beta template rendered');
    // Filter, search, create form, and edit form all reset on org change.
    expect(container.querySelector('form')).toBeNull();
    expect(container.querySelector('[data-testid="minutes-templates-search"]')).toBeNull();

    // Place focus on an unrelated control to verify late callbacks do not steal focus.
    const sentinel = new FakeDomNode(1, 'button');
    document.body.appendChild(sentinel as unknown as Node);
    sentinel.focus();

    // Now settle both stale Org Alpha mutations (one resolves, one rejects).
    await act(async () => {
      state.createGate!.resolve();
      state.createGate = null;
      state.updateGate!.resolve();
      state.updateGate = null;
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });

    expect(state.toastCalls).toEqual([]);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('stale org alpha error');
    expect(document.activeElement).toBe(sentinel);
  });

  it('recovers from list query error via locked mobile-sized Retry button inside role="alert" aria-live="assertive" and guards malformed payloads', async () => {
    let attempt = 0;
    const retryGate = deferred<void>();
    state.listHandler = async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('templates list unavailable');
      await retryGate.promise;
      return {
        templates: [
          null,
          { id: '', name: 'Ignored' },
          {
            id: TPL_1,
            name: 'Recovered Layout',
            sections: null,
            archived: false,
            createdAt: AT,
            updatedAt: AT,
          },
        ],
      };
    };

    const { container } = await mountNode(<MinutesTemplatesCard />);
    await waitUntil(() => container.querySelector('[data-testid="minutes-templates-error"]') !== null, 'error container rendered');

    const errorBox = container.querySelector('[data-testid="minutes-templates-error"]')!;
    const alertWrapper = errorBox.querySelector('[role="alert"][aria-live="assertive"]');
    expect(alertWrapper).not.toBeNull();
    expect(errorBox.textContent).toContain('templates list unavailable');

    const retryBtn = container.querySelector('[data-testid="minutes-templates-retry"]')!;
    expect(retryBtn.className).toContain('max-md:min-h-11');

    // Rapid double-click on Retry fires only one refetch while staying locked and mounted.
    const callsBeforeRetry = state.listCalls;
    await act(async () => {
      clickNode(retryBtn);
      clickNode(retryBtn);
    });
    expect(state.listCalls).toBe(callsBeforeRetry + 1);
    expect(container.querySelector('[data-testid="minutes-templates-retry"]')?.disabled).toBe(true);

    // Resolve retry with malformed entries + null sections -> recovers safely without crashing.
    await act(async () => {
      retryGate.resolve();
    });
    await waitUntil(() => container.textContent.includes('Recovered Layout'), 'recovered template rendered');
    expect(container.querySelector('[data-testid="minutes-templates-error"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="minutes-template"]')).toHaveLength(1);
    expect(container.textContent).toContain('0 sections');
  });

  it('produces disjoint useId()-scoped DOM IDs across two mounted cards and cancels pending focus rAF on unmount', async () => {
    state.templates = [
      makeTemplate(TPL_1, 'One'),
      makeTemplate(TPL_2, 'Two'),
      makeTemplate(TPL_3, 'Three'),
      makeTemplate(TPL_4, 'Four'),
    ];

    const { container, unmount } = await mountNode(
      <div>
        <MinutesTemplatesCard />
        <MinutesTemplatesCard />
      </div>,
    );
    await waitUntil(() => container.querySelectorAll('[data-testid="minutes-templates-card"]').length === 2, 'two cards mounted');
    await waitUntil(() => container.querySelectorAll('[data-testid="minutes-template"]').length === 8, 'both cards loaded');

    const cards = container.querySelectorAll('[data-testid="minutes-templates-card"]');
    // Open NewTemplate form in both cards so form IDs are checked too.
    await act(async () => {
      clickNode(findButtonByText(cards[0]!, en.minutesTemplates.create));
      clickNode(findButtonByText(cards[1]!, en.minutesTemplates.create));
    });

    const idsOf = (card: FakeDomNode): Set<string> => {
      const ids = new Set<string>();
      for (const node of card.querySelectorAll('[id]')) {
        const id = node.getAttribute('id');
        if (id) ids.add(id);
      }
      return ids;
    };

    const idsA = idsOf(cards[0]!);
    const idsB = idsOf(cards[1]!);
    expect(idsA.size).toBeGreaterThan(5);
    expect(idsB.size).toBeGreaterThan(5);
    for (const id of idsA) {
      expect(idsB.has(id)).toBe(false);
    }
    // Every region aria-labelledby and label htmlFor resolves inside its own card.
    for (const card of cards) {
      const localIds = idsOf(card);
      const labelledBy = card.getAttribute('aria-labelledby');
      expect(labelledBy).toBeTruthy();
      expect(localIds.has(labelledBy!)).toBe(true);
      for (const label of card.querySelectorAll('label[for]')) {
        const target = label.getAttribute('for');
        expect(target).toBeTruthy();
        expect(localIds.has(target!)).toBe(true);
      }
    }

    // Intercept rAF/cAF to prove unmount cancels pending focusLater without calling focus().
    const pendingRafs = new Map<number, (t: number) => void>();
    let nextRafId = 1;
    const cancelled: number[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: (t: number) => void) => {
      const id = nextRafId++;
      pendingRafs.set(id, cb);
      return id;
    }) as typeof globalThis.requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      cancelled.push(id);
      pendingRafs.delete(id);
    }) as typeof globalThis.cancelAnimationFrame;

    try {
      // Trigger focusLater via Cancel on card 0's open form.
      await act(async () => {
        clickNode(findButtonByText(cards[0]!, en.minutesTemplates.cancel));
      });
      expect(pendingRafs.size).toBeGreaterThan(0);
      const scheduledIds = [...pendingRafs.keys()];

      await unmount();
      for (const id of scheduledIds) {
        expect(cancelled).toContain(id);
      }
      expect(pendingRafs.size).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
    }
  });

  it('disables all form inputs, section controls, and Cancel while pending, keeps Edit focusable yet guarded, and sends strict-schema payloads (#10070)', async () => {
    const { container } = await mountNode(<MinutesTemplatesCard />);
    await waitUntil(() => container.querySelectorAll('[data-testid="minutes-template"]').length === 3, 'templates rendered');

    // 1. Create form: add a second section so move/remove/add/cancel controls are all active before pending.
    await act(async () => {
      clickNode(findButtonByText(container, en.minutesTemplates.create));
    });
    const createForm = container.querySelector('form')!;
    await act(async () => {
      clickNode(findButtonByText(createForm, en.minutesTemplates.addSection));
    });
    const createNameInput = createForm.querySelector('input')!;
    const createSections = createForm.querySelectorAll('[data-testid="minutes-template-section"]');
    expect(createSections).toHaveLength(2);
    await act(async () => {
      typeControl(createNameInput, 'Weekly Standup');
      typeControl(createSections[0]!.querySelector('input')!, 'Wins');
      typeControl(createSections[0]!.querySelector('textarea')!, 'Highlight outcomes');
      typeControl(createSections[1]!.querySelector('input')!, 'Blockers');
      typeControl(createSections[1]!.querySelector('textarea')!, 'Flag risks');
    });

    state.createGate = deferred<void>();
    state.createNextError = new Error('create failed mid-flight');
    await act(async () => {
      submitForm(createForm);
    });
    expect(state.createCalls).toHaveLength(1);
    expect(zMinutesTemplateCreate.safeParse(state.createCalls[0]).success).toBe(true);

    // Every input, textarea, section move/remove button, add section, submit, and cancel must be disabled while pending.
    await waitUntil(() => createNameInput.disabled, 'create form inputs disabled while pending');
    expect(findButtonByText(createForm, en.minutesTemplates.addSection).disabled).toBe(true);
    expect(findButtonByText(createForm, en.minutesTemplates.createSubmit).disabled).toBe(true);
    const createCancelBtn = findButtonByText(createForm, en.minutesTemplates.cancel);
    expect(createCancelBtn.disabled).toBe(true);
    for (const sec of createForm.querySelectorAll('[data-testid="minutes-template-section"]')) {
      expect(sec.querySelector('input')!.disabled).toBe(true);
      expect(sec.querySelector('textarea')!.disabled).toBe(true);
      for (const btn of sec.querySelectorAll('button')) {
        expect(btn.disabled).toBe(true);
      }
    }

    // Attempting to cancel mid-save cannot unmount the form.
    await act(async () => {
      clickNode(createCancelBtn);
    });
    expect(container.querySelector('form')).toBe(createForm);

    // Settle failure -> controls re-enable cleanly, and Cancel + reopen clears the stale error.
    await act(async () => {
      state.createGate!.resolve();
      state.createGate = null;
    });
    await waitUntil(
      () => container.textContent.includes('create failed mid-flight') && !createNameInput.disabled,
      'create error shown and controls re-enabled',
    );
    expect(createCancelBtn.disabled).toBe(false);
    expect(findButtonByText(createForm, en.minutesTemplates.addSection).disabled).toBe(false);
    await act(async () => {
      clickNode(createCancelBtn);
    });
    await act(async () => {
      clickNode(findButtonByText(container, en.minutesTemplates.create));
    });
    expect(container.textContent).not.toContain('create failed mid-flight');
    await act(async () => {
      clickNode(findButtonByText(container.querySelector('form')!, en.minutesTemplates.cancel));
    });

    // 2. Edit form: disabled while update is pending, Edit toggle stays focusable yet cannot unmount mid-save, payload strips uid.
    const firstRow = container.querySelectorAll('[data-testid="minutes-template"]')[0]!;
    const editBtn = findButtonByText(firstRow, en.minutesTemplates.edit);
    await act(async () => {
      clickNode(editBtn);
    });
    const editForm = firstRow.querySelector('form')!;
    await act(async () => {
      clickNode(findButtonByText(editForm, en.minutesTemplates.addSection));
    });
    const editSections = editForm.querySelectorAll('[data-testid="minutes-template-section"]');
    await act(async () => {
      typeControl(editSections[1]!.querySelector('input')!, 'Next Steps');
    });

    state.updateGate = deferred<void>();
    await act(async () => {
      submitForm(editForm);
    });
    expect(state.updateCalls).toHaveLength(1);
    const parsedUpdate = zMinutesTemplateUpdate.safeParse(state.updateCalls[0]);
    expect(parsedUpdate.success).toBe(true);

    const editNameInput = editForm.querySelector('input')!;
    await waitUntil(() => editNameInput.disabled, 'edit form inputs disabled while pending');
    expect(findButtonByText(editForm, en.minutesTemplates.cancel).disabled).toBe(true);
    expect(findButtonByText(editForm, en.minutesTemplates.addSection).disabled).toBe(true);
    for (const sec of editForm.querySelectorAll('[data-testid="minutes-template-section"]')) {
      expect(sec.querySelector('input')!.disabled).toBe(true);
      expect(sec.querySelector('textarea')!.disabled).toBe(true);
      for (const btn of sec.querySelectorAll('button')) {
        expect(btn.disabled).toBe(true);
      }
    }
    // Edit toggle stays focusable during its own save (#12092) while ignoring clicks mid-save (#10070).
    expect(editBtn.disabled).toBe(false);
    await act(async () => {
      clickNode(editBtn);
    });
    expect(firstRow.querySelector('form')).toBe(editForm);

    await act(async () => {
      state.updateGate!.resolve();
      state.updateGate = null;
    });
    await waitUntil(() => firstRow.querySelector('form') === null, 'edit form closed after save');
  });

  it('prevents Vietnamese IME Enter keydown (isComposing and keyCode 229) and counts astral code points accurately (#10070)', async () => {
    const { container } = await mountNode(<MinutesTemplatesCard />);
    await waitUntil(() => container.querySelectorAll('[data-testid="minutes-template"]').length === 3, 'templates rendered');

    await act(async () => {
      clickNode(findButtonByText(container, en.minutesTemplates.create));
    });
    const form = container.querySelector('form')!;
    const inputs = form.querySelectorAll('input');
    const submitBtn = findButtonByText(form, en.minutesTemplates.createSubmit);

    // Keydown Enter during IME composition calls preventDefault (dispatchEvent returns false).
    let composingAllowed = true;
    let keyCode229Allowed = true;
    let normalEnterAllowed = false;
    await act(async () => {
      composingAllowed = inputs[0]!.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      keyCode229Allowed = inputs[0]!.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      });
      normalEnterAllowed = inputs[0]!.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
    });
    expect(composingAllowed).toBe(false);
    expect(keyCode229Allowed).toBe(false);
    expect(normalEnterAllowed).toBe(true);

    // Astral Unicode characters count as 1 code point each (TEMPLATE_NAME_MAX passes, +1 disables Save).
    await act(async () => {
      typeControl(inputs[0]!, '😀'.repeat(TEMPLATE_NAME_MAX));
      typeControl(inputs[1]!, 'Kết quả');
    });
    expect(submitBtn.disabled).toBe(false);

    await act(async () => {
      typeControl(inputs[0]!, '😀'.repeat(TEMPLATE_NAME_MAX + 1));
    });
    expect(submitBtn.disabled).toBe(true);
    await act(async () => {
      submitForm(form);
    });
    expect(state.createCalls).toHaveLength(0);
  });

  it('clears stale row errors on cancel/reopen and new actions, closes edit mode on archive success, and preserves unsaved section DOM identity on move/remove (#10070)', async () => {
    const { container, unmount } = await mountNode(<MinutesTemplatesCard />);
    await waitUntil(() => container.querySelectorAll('[data-testid="minutes-template"]').length === 3, 'templates rendered');

    // 1. Reordering and removing unsaved sections preserves exact DOM node identity (no array-index bleed).
    await act(async () => {
      clickNode(findButtonByText(container, en.minutesTemplates.create));
    });
    const createForm = container.querySelector('form')!;
    const addSectionBtn = findButtonByText(createForm, en.minutesTemplates.addSection);
    await act(async () => {
      clickNode(addSectionBtn);
      clickNode(addSectionBtn);
    });
    const sectionsBefore = createForm.querySelectorAll('[data-testid="minutes-template-section"]');
    expect(sectionsBefore).toHaveLength(3);
    const titleNodeA = sectionsBefore[0]!.querySelector('input')!;
    const hintNodeA = sectionsBefore[0]!.querySelector('textarea')!;
    const titleNodeB = sectionsBefore[1]!.querySelector('input')!;
    const hintNodeB = sectionsBefore[1]!.querySelector('textarea')!;
    const titleNodeC = sectionsBefore[2]!.querySelector('input')!;
    const hintNodeC = sectionsBefore[2]!.querySelector('textarea')!;
    await act(async () => {
      typeControl(createForm.querySelector('input')!, 'Keyed Draft');
      typeControl(titleNodeA, 'Alpha');
      typeControl(hintNodeA, 'Hint A');
      typeControl(titleNodeB, 'Beta');
      typeControl(hintNodeB, 'Hint B');
      typeControl(titleNodeC, 'Gamma');
      typeControl(hintNodeC, 'Hint C');
    });

    // Move section 2 ('Beta') up to index 0 -> DOM nodes swap with their values intact.
    await act(async () => {
      clickNode(sectionsBefore[1]!.querySelectorAll('button')[0]!);
    });
    const sectionsAfterMove = createForm.querySelectorAll('[data-testid="minutes-template-section"]');
    expect(sectionsAfterMove[0]!.querySelector('input')).toBe(titleNodeB);
    expect(sectionsAfterMove[0]!.querySelector('textarea')).toBe(hintNodeB);
    expect(sectionsAfterMove[1]!.querySelector('input')).toBe(titleNodeA);
    expect(sectionsAfterMove[1]!.querySelector('textarea')).toBe(hintNodeA);
    expect(sectionsAfterMove[2]!.querySelector('input')).toBe(titleNodeC);
    expect(titleNodeB.value).toBe('Beta');
    expect(titleNodeA.value).toBe('Alpha');

    // Remove index 0 ('Beta') -> remaining nodes are strictly [titleNodeA, titleNodeC].
    await act(async () => {
      clickNode(sectionsAfterMove[0]!.querySelectorAll('button')[2]!);
    });
    const sectionsAfterRemove = createForm.querySelectorAll('[data-testid="minutes-template-section"]');
    expect(sectionsAfterRemove).toHaveLength(2);
    expect(sectionsAfterRemove[0]!.querySelector('input')).toBe(titleNodeA);
    expect(sectionsAfterRemove[1]!.querySelector('input')).toBe(titleNodeC);
    expect(sectionsAfterRemove[0]!.querySelector('textarea')).toBe(hintNodeA);
    expect(sectionsAfterRemove[1]!.querySelector('textarea')).toBe(hintNodeC);
    await act(async () => {
      clickNode(findButtonByText(createForm, en.minutesTemplates.cancel));
    });

    // 2. Stale update error clears on cancel/reopen, stale archive error clears on new row action, and archive success closes open edit form.
    const firstRow = container.querySelectorAll('[data-testid="minutes-template"]')[0]!;
    const editBtn = findButtonByText(firstRow, en.minutesTemplates.edit);
    const confirmAccept = firstRow.querySelector('[data-testid="mock-confirm-accept"]')!;
    const dupBtn = firstRow.querySelector('[data-testid="minutes-templates-duplicate"]')!;

    await act(async () => {
      clickNode(editBtn);
    });
    state.updateNextError = new Error('stale update boom');
    await act(async () => {
      submitForm(firstRow.querySelector('form')!);
    });
    await waitUntil(
      () => firstRow.textContent.includes('stale update boom') && !findButtonByText(firstRow.querySelector('form')!, en.minutesTemplates.cancel).disabled,
      'update error rendered and form unlocked',
    );

    await act(async () => {
      clickNode(findButtonByText(firstRow.querySelector('form')!, en.minutesTemplates.cancel));
    });
    await act(async () => {
      clickNode(editBtn);
    });
    expect(firstRow.textContent).not.toContain('stale update boom');

    // Fail archive -> error renders -> starting Duplicate clears the stale archive error.
    state.archiveNextError = new Error('stale archive boom');
    await act(async () => {
      clickNode(confirmAccept);
    });
    await waitUntil(() => firstRow.textContent.includes('stale archive boom') && !dupBtn.disabled, 'archive error rendered and settled');

    await act(async () => {
      clickNode(dupBtn);
    });
    await waitUntil(() => state.toastCalls.some((item) => item.message === en.minutesTemplates.duplicated) && !dupBtn.disabled, 'duplicate succeeded and settled');
    expect(firstRow.textContent).not.toContain('stale archive boom');

    // Archive success while Edit form is open closes edit mode.
    expect(firstRow.querySelector('form')).not.toBeNull();
    await act(async () => {
      clickNode(confirmAccept);
    });
    await waitUntil(() => firstRow.querySelector('form') === null, 'archive closed open edit form');
    expect(state.toastCalls.some((item) => item.message === en.minutesTemplates.archivedDone)).toBe(true);

    // 3. Unmounting mid-mutation does not fire toasts or throw.
    const secondRow = container.querySelectorAll('[data-testid="minutes-template"]')[1]!;
    state.toastCalls = [];
    state.createGate = deferred<void>();
    await act(async () => {
      clickNode(secondRow.querySelector('[data-testid="minutes-templates-duplicate"]')!);
    });
    expect(state.createCalls).toHaveLength(2);
    await unmount();
    await act(async () => {
      state.createGate!.resolve();
      state.createGate = null;
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });
    expect(state.toastCalls).toEqual([]);
  });
});
