// SPDX-License-Identifier: AGPL-3.0-only
// Mounted browser-like DOM tests for BooksRegimeCard (#5335): opening the choice form, checkbox confirmation
// gating, StepUpPrompt + MFA verification, invalid MFA refocus, StepUpPrompt cancel focus lifecycle, success
// announcement, taking a waiting choice back, blocked take-back when PENDING_PROPOSALS or BOOKS_PENDING_PROPOSALS
// is returned, and focus moving / returning or falling back cleanly.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BooksRegimeEntity, BooksRegimeResult, BooksRegimeState } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { formatDate } from '../src/lib/format.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  entities: [] as BooksRegimeEntity[],
  mfaVerified: false,
  totpFactors: [{ id: 'totp-1', factor_type: 'totp', status: 'verified' }],
  setCalls: [] as Array<Record<string, unknown>>,
  cancelCalls: [] as Array<Record<string, unknown>>,
  verifyCalls: [] as Array<{ factorId: string; code: string }>,
  verifyError: null as { code?: string; message: string } | null,
  cancelError: null as unknown,
  onCancelRefused: null as (() => void) | null,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to, params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) => {
      const href = to === '/o/$slug/inbox/$id' && params ? `/o/${params.slug}/inbox/${params.id}` : to;
      return h('a', { href, ...rest }, children as never);
    },
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  auth: () => ({
    mfa: {
      listFactors: async () => ({ data: { totp: testState.totpFactors, all: testState.totpFactors }, error: null }),
    },
  }),
  verifySecondFactor: async ({ factorId, code }: { factorId: string; code: string }) => {
    testState.verifyCalls.push({ factorId, code });
    if (testState.verifyError) {
      return { error: testState.verifyError };
    }
    testState.mfaVerified = true;
    return { error: null };
  },
  authFailure: (error: { code?: string; message: string }) => ({ message: error.message }),
  authErrorText: (failure: { code?: string; message?: string }) => failure.message ?? failure.code ?? 'error',
  oauthSignInConfig: () => null,
  redirectOauthMfa: () => Promise.reject(new Error('not called')),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError, isStepUpRequired } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            const route = path.join('.');
            return {
              queryKey: key,
              queryFn: async (): Promise<BooksRegimeState | unknown[]> => {
                if (route === 'booksRegime.state') {
                  return { entities: testState.entities.map((item) => ({ ...item, blockers: [...item.blockers] })) };
                }
                return [];
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const route = path.join('.');
            return {
              mutationFn: async (input: Record<string, unknown>): Promise<BooksRegimeResult | Record<string, unknown>> => {
                if (route === 'booksRegime.set') {
                  testState.setCalls.push(input);
                  if (!testState.mfaVerified) {
                    throw Object.assign(new Error('Step-up required'), { code: 'STEP_UP_REQUIRED', status: 403 });
                  }
                  const entityId = String(input.legalEntityId);
                  const effectiveFrom = String(input.effectiveFrom);
                  const targetRegime = input.regime === 'tt133' ? 'tt133' : 'tt99';
                  testState.entities = testState.entities.map((e) =>
                    e.legalEntityId === entityId
                      ? {
                          ...e,
                          nextSwitchDate: null,
                          nextSwitchRegime: null,
                          scheduled: { regime: targetRegime, effectiveFrom, cancellable: true },
                          blockers: targetRegime === 'tt99' ? [{ code: 'ALREADY_TT99', effectiveFrom }] : [],
                        }
                      : e,
                  );
                  return { legalEntityId: entityId, regime: targetRegime, chartVersion: '2026.1', effectiveFrom };
                }
                if (route === 'booksRegime.cancel') {
                  testState.cancelCalls.push(input);
                  if (!testState.mfaVerified) {
                    throw Object.assign(new Error('Step-up required'), { code: 'STEP_UP_REQUIRED', status: 403 });
                  }
                  if (testState.cancelError) {
                    const err = testState.cancelError;
                    testState.onCancelRefused?.();
                    throw err;
                  }
                  const entityId = String(input.legalEntityId);
                  const effectiveFrom = String(input.effectiveFrom);
                  let cancelledRegime = 'tt99';
                  testState.entities = testState.entities.map((e) => {
                    if (e.legalEntityId !== entityId) return e;
                    cancelledRegime = e.scheduled?.regime ?? 'tt99';
                    return {
                      ...e,
                      nextSwitchDate: effectiveFrom,
                      nextSwitchRegime: cancelledRegime === 'tt133' ? 'tt133' : 'tt99',
                      scheduled: null,
                      blockers: [],
                    };
                  });
                  return { legalEntityId: entityId, regime: cancelledRegime, chartVersion: '2026.1', effectiveFrom };
                }
                return {};
              },
              ...opts,
            };
          };
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => describeError(e, translator(), activeLocale()),
    isStepUpRequired,
    takeOrgLeftNotice: () => null,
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
const { BooksRegimeCard } = await import('../src/routes/books-regime.tsx');

const ENTITY_ID = '00000000-0000-7000-8000-000000000001';
const PROP_A = '00000000-0000-7000-8000-00000000000a';
const PROP_B = '00000000-0000-7000-8000-00000000000b';
const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

const entity = (over: Partial<BooksRegimeEntity> = {}): BooksRegimeEntity => ({
  legalEntityId: ENTITY_ID,
  name: 'Công ty TNHH Mẫu',
  isDefault: true,
  regime: 'tt133',
  chartVersion: '2026.1',
  since: null,
  scheduled: null,
  nextSwitchDate: '2027-01-01',
  nextSwitchRegime: 'tt99',
  blockers: [],
  ...over,
});

function activeElement(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

function expectFocus(expected: FakeDomNode, label: string): void {
  const actual = activeElement() as FakeDomNode | null;
  if (actual !== expected) {
    throw new Error(`${label}: expected ${expected.tagName}(${expected.textContent}), got ${actual ? `${actual.tagName}(${actual.textContent})` : 'null'}`);
  }
}

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setCheckboxChecked(root: FakeDomNode, checked: boolean): void {
  const input = root.querySelectorAll('input').find((el) => el.type === 'checkbox');
  if (!input) throw new Error('Checkbox input not found');
  input.checked = checked;
  input.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function findButton(root: FakeDomNode, label: string): FakeDomNode | null {
  return root.querySelectorAll('button').find((el) => el.textContent === label) ?? null;
}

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

describe('BooksRegimeCard mounted DOM behavior (#5335)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.entities = [entity()];
    testState.mfaVerified = false;
    testState.totpFactors = [{ id: 'totp-1', factor_type: 'totp', status: 'verified' }];
    testState.setCalls = [];
    testState.cancelCalls = [];
    testState.verifyCalls = [];
    testState.verifyError = null;
    testState.cancelError = null;
    testState.onCancelRefused = null;
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mountCard(role: string, locale: 'en' | 'vi' = 'en'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <BooksRegimeCard role={role} />
        </I18nProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
      await flushAsync();
    });
    return container;
  }

  it('opens ChooseForm, focuses the checkbox, gates confirm, returns focus on Close, verifies step-up, and announces success', async () => {
    const container = await mountCard('owner', 'en');
    const dateText = formatDate('2027-01-01', 'en');
    const chooseLabel = en.booksRegime.choose.replace('{date}', dateText);
    const confirmChooseLabel = en.booksRegime.confirmChoose.replace('{date}', dateText);

    await waitUntil(() => findButton(container, chooseLabel) !== null, 'choose button rendered');
    const chooseBtn = findButton(container, chooseLabel)!;
    expect(chooseBtn.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="books-regime-status"]')?.textContent).toBe(en.booksRegime.status133);

    // Open ChooseForm: focus moves onto the checkbox, confirm stays disabled until checked.
    await act(async () => {
      clickNode(chooseBtn);
    });
    expect(chooseBtn.getAttribute('aria-expanded')).toBe('true');
    const checkbox = container.querySelector('[role="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.getAttribute('aria-checked')).toBe('false');
    expect(activeElement()).toBe(checkbox);
    const confirmBtn = findButton(container, confirmChooseLabel)!;
    expect(confirmBtn.disabled).toBe(true);

    // Tick the checkbox: confirm becomes enabled.
    await act(async () => {
      setCheckboxChecked(container, true);
    });
    expect(checkbox.getAttribute('aria-checked')).toBe('true');
    expect(confirmBtn.disabled).toBe(false);

    // Close returns focus to the opener button and resets the checkbox when opened again.
    const closeBtn = findButton(container, en.booksRegime.cancel)!;
    await act(async () => {
      clickNode(closeBtn);
    });
    expect(chooseBtn.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    expect(activeElement()).toBe(chooseBtn);

    // Reopen, check again, confirm -> STEP_UP_REQUIRED renders StepUpPrompt with MfaChallengeForm.
    await act(async () => {
      clickNode(chooseBtn);
    });
    expect(container.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      setCheckboxChecked(container, true);
    });
    await act(async () => {
      clickNode(findButton(container, confirmChooseLabel)!);
      await flushAsync();
    });
    await waitUntil(() => (container.querySelector('form')?.querySelector('input') ?? null) !== null, 'step-up MFA form mounted');
    expect(container.textContent).toContain(en.twoFactor.stepUp.pending.replace('{action}', en.booksRegime.stepUpChoose.replace('{date}', dateText)));
    expect(testState.setCalls).toHaveLength(1);

    // Verify 6-digit MFA code: repeats booksRegime.set with the same idempotencyKey, closes form, announces success, and refreshes state.
    const mfaForm = container.querySelector('form')!;
    const codeInput = mfaForm.querySelector('input')!;
    const takeBackLabel = en.booksRegime.takeBack.replace('{date}', dateText);
    await act(async () => {
      setInputValue(codeInput, '123456');
    });
    await act(async () => {
      submitForm(mfaForm);
      await flushAsync();
    });
    await waitUntil(
      () => findButton(container, takeBackLabel) !== null && (container.querySelector('[data-testid="books-regime-done"]')?.textContent ?? '') !== '',
      'choose success announced and state refreshed',
    );

    expect(testState.verifyCalls).toEqual([{ factorId: 'totp-1', code: '123456' }]);
    expect(testState.setCalls).toHaveLength(2);
    expect(testState.setCalls[1]?.idempotencyKey).toBe(testState.setCalls[0]?.idempotencyKey);
    expect(testState.setCalls[1]).toMatchObject({ legalEntityId: ENTITY_ID, effectiveFrom: '2027-01-01', taxAuthorityNotified: true });
    expect(container.querySelector('[role="checkbox"]')).toBeNull();
    expect(container.querySelector('[data-testid="books-regime-done"]')?.textContent).toBe(en.booksRegime.doneChoose.replace('{date}', dateText));
    expect(container.querySelector('[data-testid="books-regime-status"]')?.textContent).toBe(en.booksRegime.statusScheduled.replace('{date}', dateText));
    expect(findButton(container, chooseLabel)).toBeNull();
    expect(findButton(container, takeBackLabel)).not.toBeNull();
  });

  it('opens take-back panel, focuses Close, returns focus on Close, verifies step-up, and completes take-back', async () => {
    testState.entities = [
      entity({
        nextSwitchDate: null,
        nextSwitchRegime: null,
        scheduled: { regime: 'tt99', effectiveFrom: '2027-01-01', cancellable: true },
        blockers: [{ code: 'ALREADY_TT99', effectiveFrom: '2027-01-01' }],
      }),
    ];

    const container = await mountCard('admin', 'en');
    const dateText = formatDate('2027-01-01', 'en');
    const takeBackLabel = en.booksRegime.takeBack.replace('{date}', dateText);

    await waitUntil(() => findButton(container, takeBackLabel) !== null, 'take-back button rendered');
    const takeBackBtn = findButton(container, takeBackLabel)!;
    expect(takeBackBtn.getAttribute('aria-expanded')).toBe('false');

    // Open take-back: focus goes onto Close (data-initial-focus), never onto the destructive confirm button.
    await act(async () => {
      clickNode(takeBackBtn);
    });
    expect(takeBackBtn.getAttribute('aria-expanded')).toBe('true');
    const closeBtn = findButton(container, en.booksRegime.cancel)!;
    expect(closeBtn.hasAttribute('data-initial-focus')).toBe(true);
    expect(activeElement()).toBe(closeBtn);

    // Close returns focus to the take-back opener button.
    await act(async () => {
      clickNode(closeBtn);
    });
    expect(takeBackBtn.getAttribute('aria-expanded')).toBe('false');
    expect(activeElement()).toBe(takeBackBtn);

    // Reopen, confirm take-back -> STEP_UP_REQUIRED -> enter MFA code -> succeeds and announces doneTakeBack.
    await act(async () => {
      clickNode(takeBackBtn);
    });
    await act(async () => {
      clickNode(findButton(container, en.booksRegime.confirmTakeBack)!);
      await flushAsync();
    });
    await waitUntil(() => (container.querySelector('form')?.querySelector('input') ?? null) !== null, 'take-back step-up mounted');
    expect(container.textContent).toContain(en.twoFactor.stepUp.pending.replace('{action}', en.booksRegime.stepUpTakeBack.replace('{date}', dateText)));

    const mfaForm = container.querySelector('form')!;
    await act(async () => {
      setInputValue(mfaForm.querySelector('input')!, '654321');
    });
    await act(async () => {
      submitForm(mfaForm);
      await flushAsync();
    });
    await waitUntil(
      () => findButton(container, takeBackLabel) === null && (container.querySelector('[data-testid="books-regime-done"]')?.textContent ?? '') !== '',
      'take-back success announced and state refreshed',
    );

    expect(testState.cancelCalls).toHaveLength(2);
    expect(testState.cancelCalls[1]?.idempotencyKey).toBe(testState.cancelCalls[0]?.idempotencyKey);
    expect(container.querySelector('[data-testid="books-regime-done"]')?.textContent).toBe(en.booksRegime.doneTakeBack);
    expect(container.querySelector('[data-testid="books-regime-status"]')?.textContent).toBe(en.booksRegime.status133);
    expect(findButton(container, takeBackLabel)).toBeNull();
    expect(container.textContent).toContain(en.booksRegime.ownerOnly);
  });

  it('hides take-back and lists waiting proposals when state already reports PENDING_PROPOSALS, and handles runtime BOOKS_PENDING_PROPOSALS refusal cleanly', async () => {
    // 1. State reports PENDING_PROPOSALS alongside a scheduled choice: no take-back button, proposals linked upfront in Vietnamese.
    testState.entities = [
      entity({
        nextSwitchDate: null,
        nextSwitchRegime: null,
        scheduled: { regime: 'tt99', effectiveFrom: '2027-01-01', cancellable: true },
        blockers: [
          { code: 'ALREADY_TT99', effectiveFrom: '2027-01-01' },
          { code: 'PENDING_PROPOSALS', proposalIds: [PROP_A, PROP_B], nextSwitchDate: null, effectiveFrom: '2027-01-01' },
        ],
      }),
    ];

    const viContainer = await mountCard('owner', 'vi');
    const viDate = formatDate('2027-01-01', 'vi');
    await waitUntil(() => viContainer.querySelector('[data-testid="books-blocker-PENDING_PROPOSALS"]') !== null, 'vi pending blocker rendered');

    expect(findButton(viContainer, viMessages.booksRegime.takeBack.replace('{date}', viDate))).toBeNull();
    expect(viContainer.textContent).toContain(viMessages.booksRegime.scheduledPending.replace('{date}', viDate));
    expect(viContainer.querySelector('[data-testid="books-blocker-PENDING_PROPOSALS"]')?.textContent).toContain('Còn 2 đề xuất ghi sổ chưa xong');
    const links = viContainer.querySelectorAll('a');
    expect(links.map((a) => a.getAttribute('href'))).toEqual([`/o/acme/inbox/${PROP_A}`, `/o/acme/inbox/${PROP_B}`]);

    // 2. Runtime refusal: proposal arrives after state was loaded, cancel returns BOOKS_PENDING_PROPOSALS, alert shows error and refreshed state removes take-back button.
    await domHarness.teardownScopedDom();
    testState.queryClient.clear();
    testState.mfaVerified = true;
    testState.entities = [
      entity({
        nextSwitchDate: null,
        nextSwitchRegime: null,
        scheduled: { regime: 'tt99', effectiveFrom: '2027-01-01', cancellable: true },
        blockers: [{ code: 'ALREADY_TT99', effectiveFrom: '2027-01-01' }],
      }),
    ];
    testState.cancelError = Object.assign(new Error('Pending proposals'), { code: 'BOOKS_PENDING_PROPOSALS', status: 409 });
    testState.onCancelRefused = () => {
      testState.entities = [
        entity({
          nextSwitchDate: null,
          nextSwitchRegime: null,
          scheduled: { regime: 'tt99', effectiveFrom: '2027-01-01', cancellable: true },
          blockers: [
            { code: 'ALREADY_TT99', effectiveFrom: '2027-01-01' },
            { code: 'PENDING_PROPOSALS', proposalIds: [PROP_A], nextSwitchDate: null, effectiveFrom: '2027-01-01' },
          ],
        }),
      ];
    };

    const enContainer = await mountCard('owner', 'en');
    const enDate = formatDate('2027-01-01', 'en');
    const takeBackLabel = en.booksRegime.takeBack.replace('{date}', enDate);
    await waitUntil(() => findButton(enContainer, takeBackLabel) !== null, 'take-back button ready');
    const takeBackBtn = findButton(enContainer, takeBackLabel)!;

    await act(async () => {
      clickNode(takeBackBtn);
    });
    const closeBtn = findButton(enContainer, en.booksRegime.cancel)!;
    expect(activeElement()).toBe(closeBtn);
    await act(async () => {
      clickNode(findButton(enContainer, en.booksRegime.confirmTakeBack)!);
      await flushAsync();
    });
    await waitUntil(() => enContainer.querySelector('[data-testid="books-blocker-PENDING_PROPOSALS"]') !== null, 'state refreshed after refusal');

    const alert = enContainer.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(en.kernelErrors.codes.BOOKS_PENDING_PROPOSALS);
    expect(findButton(enContainer, takeBackLabel)).toBeNull();
    expect(takeBackBtn.isConnected).toBe(false);
    expect(enContainer.querySelector('a')?.getAttribute('href')).toBe(`/o/acme/inbox/${PROP_A}`);
    expect(activeElement()).toBe(closeBtn);

    // Closing the open take-back panel after the opener button unmounted does not throw and falls back cleanly onto the entity section instead of document.body.
    await act(async () => {
      clickNode(closeBtn);
      await flushAsync();
    });
    const docBody = (globalThis.document as unknown as { body: FakeDomNode }).body;
    const entitySection = enContainer.querySelector('[data-testid="books-regime-entity"]')!;
    expect(entitySection.getAttribute('tabindex')).toBe('-1');
    expect(enContainer.querySelector('[role="alert"]')).toBeNull();
    expect(findButton(enContainer, en.booksRegime.cancel)).toBeNull();
    expect(enContainer.querySelectorAll('[role="group"]')).toHaveLength(1);
    expect(activeElement()).not.toBe(docBody);
    expectFocus(entitySection, 'close after opener unmount falls back to entity section');
    expect((activeElement() as FakeDomNode).isConnected).toBe(true);
    expect(enContainer.querySelector('[data-testid="books-blocker-PENDING_PROPOSALS"]')).not.toBeNull();
    expect(enContainer.querySelector('a')?.getAttribute('href')).toBe(`/o/acme/inbox/${PROP_A}`);
  });

  it('cancels StepUpPrompt inside ChooseForm without losing form state and returns focus to opener on Close', async () => {
    const container = await mountCard('owner', 'en');
    const dateText = formatDate('2027-01-01', 'en');
    const chooseLabel = en.booksRegime.choose.replace('{date}', dateText);
    const confirmChooseLabel = en.booksRegime.confirmChoose.replace('{date}', dateText);

    await waitUntil(() => findButton(container, chooseLabel) !== null, 'choose button rendered');
    const chooseBtn = findButton(container, chooseLabel)!;

    await act(async () => {
      clickNode(chooseBtn);
    });
    await act(async () => {
      setCheckboxChecked(container, true);
    });
    await act(async () => {
      clickNode(findButton(container, confirmChooseLabel)!);
      await flushAsync();
    });
    await waitUntil(() => (container.querySelector('form')?.querySelector('input') ?? null) !== null, 'choose step-up mounted');

    const codeInput = container.querySelector('form')!.querySelector('input')!;
    expectFocus(codeInput, 'choose step-up input auto-focused');
    const stepUpCancelBtn = findButton(container, en.twoFactor.stepUp.cancel)!;
    expect(stepUpCancelBtn !== null).toBe(true);
    stepUpCancelBtn.focus();
    expectFocus(stepUpCancelBtn, 'choose step-up cancel button focused');

    await act(async () => {
      clickNode(stepUpCancelBtn);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('form') === null, 'choose step-up dismissed after cancel');

    const docBody = (globalThis.document as unknown as { body: FakeDomNode }).body;
    expect(testState.setCalls).toHaveLength(1);
    expect(testState.verifyCalls).toHaveLength(0);
    expect(container.textContent).not.toContain(en.twoFactor.stepUp.title);
    expect(codeInput.isConnected).toBe(false);
    expect(chooseBtn.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
    expectFocus(docBody, 'choose step-up cancel falls back focus to body');
    expect((activeElement() as FakeDomNode).isConnected).toBe(true);

    const closeBtn = findButton(container, en.booksRegime.cancel)!;
    await act(async () => {
      clickNode(closeBtn);
      await flushAsync();
    });
    expect(testState.setCalls).toHaveLength(1);
    expect(chooseBtn.getAttribute('aria-expanded')).toBe('false');
    expectFocus(chooseBtn, 'choose Close returns focus to opener');
  });

  it('cancels StepUpPrompt inside take-back and returns focus to opener on Close', async () => {
    testState.entities = [
      entity({
        nextSwitchDate: null,
        nextSwitchRegime: null,
        scheduled: { regime: 'tt99', effectiveFrom: '2027-01-01', cancellable: true },
        blockers: [{ code: 'ALREADY_TT99', effectiveFrom: '2027-01-01' }],
      }),
    ];

    const container = await mountCard('admin', 'en');
    const dateText = formatDate('2027-01-01', 'en');
    const takeBackLabel = en.booksRegime.takeBack.replace('{date}', dateText);

    await waitUntil(() => findButton(container, takeBackLabel) !== null, 'take-back button rendered');
    const takeBackBtn = findButton(container, takeBackLabel)!;

    await act(async () => {
      clickNode(takeBackBtn);
    });
    await act(async () => {
      clickNode(findButton(container, en.booksRegime.confirmTakeBack)!);
      await flushAsync();
    });
    await waitUntil(() => (container.querySelector('form')?.querySelector('input') ?? null) !== null, 'take-back step-up mounted');

    const codeInput = container.querySelector('form')!.querySelector('input')!;
    expectFocus(codeInput, 'take-back step-up input auto-focused');
    const stepUpCancelBtn = findButton(container, en.twoFactor.stepUp.cancel)!;
    expect(stepUpCancelBtn !== null).toBe(true);
    stepUpCancelBtn.focus();
    expectFocus(stepUpCancelBtn, 'take-back step-up cancel button focused');

    await act(async () => {
      clickNode(stepUpCancelBtn);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('form') === null, 'take-back step-up dismissed after cancel');

    const docBody = (globalThis.document as unknown as { body: FakeDomNode }).body;
    expect(testState.cancelCalls).toHaveLength(1);
    expect(testState.verifyCalls).toHaveLength(0);
    expect(container.textContent).not.toContain(en.twoFactor.stepUp.title);
    expect(codeInput.isConnected).toBe(false);
    expect(takeBackBtn.getAttribute('aria-expanded')).toBe('true');
    expectFocus(docBody, 'take-back step-up cancel falls back focus to body');
    expect((activeElement() as FakeDomNode).isConnected).toBe(true);

    const closeBtn = findButton(container, en.booksRegime.cancel)!;
    await act(async () => {
      clickNode(closeBtn);
      await flushAsync();
    });
    expect(testState.cancelCalls).toHaveLength(1);
    expect(takeBackBtn.getAttribute('aria-expanded')).toBe('false');
    expectFocus(takeBackBtn, 'take-back Close returns focus to opener');
  });

  it('refocuses the MFA input, clears its value, and links the field error on invalid MFA before retrying', async () => {
    const container = await mountCard('owner', 'en');
    const dateText = formatDate('2027-01-01', 'en');
    const chooseLabel = en.booksRegime.choose.replace('{date}', dateText);
    const confirmChooseLabel = en.booksRegime.confirmChoose.replace('{date}', dateText);

    await waitUntil(() => findButton(container, chooseLabel) !== null, 'choose button rendered');
    await act(async () => {
      clickNode(findButton(container, chooseLabel)!);
    });
    await act(async () => {
      setCheckboxChecked(container, true);
    });
    await act(async () => {
      clickNode(findButton(container, confirmChooseLabel)!);
      await flushAsync();
    });
    await waitUntil(() => (container.querySelector('form')?.querySelector('input') ?? null) !== null, 'step-up MFA form mounted');

    const mfaForm = container.querySelector('form')!;
    const codeInput = mfaForm.querySelector('input')!;
    const submitBtn = findButton(mfaForm, en.twoFactor.confirm)!;
    testState.verifyError = { code: 'invalid_mfa_code', message: 'Invalid TOTP code' };

    await act(async () => {
      setInputValue(codeInput, '000000');
    });
    submitBtn.focus();
    expectFocus(submitBtn, 'submit button focused before submitting invalid MFA');

    await act(async () => {
      submitForm(mfaForm);
      await flushAsync();
    });
    await waitUntil(() => mfaForm.querySelector('[role="alert"]') !== null, 'invalid MFA alert rendered');

    const mfaAlert = mfaForm.querySelector('[role="alert"]')!;
    expect(testState.verifyCalls).toEqual([{ factorId: 'totp-1', code: '000000' }]);
    expect(testState.mfaVerified).toBe(false);
    expect(testState.setCalls).toHaveLength(1);
    expect(codeInput.isConnected).toBe(true);
    expect(codeInput.value).toBe('');
    expect(codeInput.getAttribute('aria-invalid')).toBe('true');
    expect(codeInput.getAttribute('aria-describedby')).toBe(mfaAlert.getAttribute('id'));
    expect(mfaAlert.textContent).toContain('Invalid TOTP code');
    expect(container.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
    expectFocus(codeInput, 'MFA input refocused after invalid code');

    // Entering a valid code afterward succeeds and retries with the same idempotencyKey.
    testState.verifyError = null;
    await act(async () => {
      setInputValue(codeInput, '123456');
    });
    await act(async () => {
      submitForm(mfaForm);
      await flushAsync();
    });
    await waitUntil(
      () => (container.querySelector('[data-testid="books-regime-done"]')?.textContent ?? '') !== '',
      'choose succeeded after invalid MFA retry',
    );
    expect(testState.setCalls).toHaveLength(2);
    expect(testState.setCalls[1]?.idempotencyKey).toBe(testState.setCalls[0]?.idempotencyKey);
    expect(container.querySelector('[data-testid="books-regime-done"]')?.textContent).toBe(en.booksRegime.doneChoose.replace('{date}', dateText));
  });

  it('submits regime: tt133 with step-up, announces switchback, and allows taking back the scheduled TT133 choice (#5310)', async () => {
    testState.entities = [
      entity({
        regime: 'tt99',
        since: '2026-01-01',
        nextSwitchDate: '2027-01-01',
        nextSwitchRegime: 'tt133',
      }),
    ];
    const container = await mountCard('owner', 'en');
    const dateText = formatDate('2027-01-01', 'en');
    const choose133Label = en.booksRegime.choose133.replace('{date}', dateText);
    const confirm133Label = en.booksRegime.confirmChoose133.replace('{date}', dateText);

    await waitUntil(() => findButton(container, choose133Label) !== null, 'choose133 button rendered');
    await act(async () => {
      clickNode(findButton(container, choose133Label)!);
    });
    expect(container.querySelector('[data-testid="books-regime-conversion-draft-notice"]')?.textContent).toBe(en.booksRegime.chooseConversionDraftNotice);
    expect(container.textContent).toContain(en.booksRegime.ack133);
    await act(async () => {
      setCheckboxChecked(container, true);
    });
    await act(async () => {
      clickNode(findButton(container, confirm133Label)!);
      await flushAsync();
    });
    await waitUntil(() => (container.querySelector('form')?.querySelector('input') ?? null) !== null, 'switchback step-up mounted');
    const mfaForm = container.querySelector('form')!;
    await act(async () => {
      setInputValue(mfaForm.querySelector('input')!, '123456');
    });
    await act(async () => {
      submitForm(mfaForm);
      await flushAsync();
    });
    const takeBackLabel = en.booksRegime.takeBack.replace('{date}', dateText);
    await waitUntil(() => findButton(container, takeBackLabel) !== null, 'switchback scheduled and take-back rendered');
    expect(testState.setCalls[1]).toMatchObject({ legalEntityId: ENTITY_ID, effectiveFrom: '2027-01-01', regime: 'tt133', taxAuthorityNotified: true });
    expect(container.querySelector('[data-testid="books-regime-done"]')?.textContent).toBe(en.booksRegime.doneChoose133.replace('{date}', dateText));
    expect(container.querySelector('[data-testid="books-regime-status"]')?.textContent).toBe(en.booksRegime.statusScheduled133.replace('{date}', dateText));

    // Take back the scheduled TT133 switchback (MFA already verified).
    await act(async () => {
      clickNode(findButton(container, takeBackLabel)!);
    });
    await act(async () => {
      clickNode(findButton(container, en.booksRegime.confirmTakeBack)!);
      await flushAsync();
    });
    await waitUntil(() => findButton(container, choose133Label) !== null, 'switchback taken back');
    expect(container.querySelector('[data-testid="books-regime-done"]')?.textContent).toBe(en.booksRegime.doneTakeBack133);
    expect(container.querySelector('[data-testid="books-regime-status"]')?.textContent).toBe(en.booksRegime.status99.replace('{date}', formatDate('2026-01-01', 'en')));
  });
});
