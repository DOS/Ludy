// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for the owner-only PDPL "erase anyway" flow on PersonalDataPage (#4632):
// hidden before search, hidden for non-owners, shown for owners after a non-empty search with hasErasable === false
// (both 0 visible matches and keep-only matches), focus management + Escape cancel + 44 px touch targets,
// and full confirmation + MFA step-up -> kernel.personal_data.erase flow without any existence oracle.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PersonalDataErasure, PersonalDataResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const EMPTY_FIND: PersonalDataResult = {
  kind: 'email',
  matches: [],
  privateItems: [],
  meetingText: [],
  meetingTextSkipped: false,
  pendingNoteAttachments: { shared: 0, private: 0 },
  truncated: false,
};

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  role: 'owner' as 'owner' | 'admin',
  findResult: {
    kind: 'email',
    matches: [],
    privateItems: [],
    meetingText: [],
    meetingTextSkipped: false,
    pendingNoteAttachments: { shared: 0, private: 0 },
    truncated: false,
  } as PersonalDataResult,
  findCalls: [] as string[],
  eraseResult: {
    kind: 'email',
    erased: [{ column: 'ludy_projects.roadmap_signal.quote_excerpt', rows: 1 }],
    kept: [],
    meetingNotes: [],
  } as PersonalDataErasure,
  eraseCalls: [] as Array<{ value: string; idempotencyKey: string }>,
  requireStepUp: true,
  mfaVerified: false,
  totpFactors: [{ id: 'totp-1', factor_type: 'totp', status: 'verified' }],
  verifyCalls: [] as Array<{ factorId: string; code: string }>,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    Link: ({ children, to, params, ...rest }: { children?: unknown; to?: string; params?: { slug: string } }) =>
      h('a', { href: params ? to?.replace('$slug', params.slug) : to, ...rest }, children as never),
  };
});

vi.mock('../src/lib/auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/auth.ts')>();
  return {
    ...actual,
    getConfig: () => ({ modules: [] }),
    auth: () => ({
      mfa: {
        listFactors: async () => ({
          data: { totp: testState.totpFactors, all: testState.totpFactors },
          error: null,
        }),
      },
    }),
    verifySecondFactor: async ({ factorId, code }: { factorId: string; code: string }) => {
      testState.verifyCalls.push({ factorId, code });
      testState.mfaVerified = true;
      return { error: null };
    },
  };
});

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
          return (opts?: { input?: { value?: string } }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'org.get') {
                  return { role: testState.role, slug: 'tiem-banh', members: [] };
                }
                if (route === 'org.personalData') {
                  const val = opts?.input?.value ?? '';
                  testState.findCalls.push(val);
                  return testState.findResult;
                }
                if (route === 'org.apps') {
                  return { apps: [], version: 1, canChange: false };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const route = path.join('.');
            return {
              mutationFn: async (input: { value: string; idempotencyKey: string }) => {
                if (route === 'org.personalDataErase') {
                  testState.eraseCalls.push(input);
                  if (testState.requireStepUp && !testState.mfaVerified) {
                    throw Object.assign(new Error('Step-up required'), { code: 'STEP_UP_REQUIRED', status: 403 });
                  }
                  return testState.eraseResult;
                }
                if (route === 'org.personalDataNotify') {
                  return { told: 0 };
                }
                return {};
              },
              ...opts,
            };
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    client: {},
    queryClient: testState.queryClient,
    isStepUpRequired,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
  };
});

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 enables input/change tracking on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { PersonalDataPage } = await import('../src/routes/personal-data.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function activeElement(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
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

describe('PersonalDataPage owner-only erase-anyway flow (#4632)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.role = 'owner';
    testState.findResult = { ...EMPTY_FIND };
    testState.findCalls = [];
    testState.eraseResult = {
      kind: 'email',
      erased: [{ column: 'ludy_projects.roadmap_signal.quote_excerpt', rows: 1 }],
      kept: [],
      meetingNotes: [],
    };
    testState.eraseCalls = [];
    testState.requireStepUp = true;
    testState.mfaVerified = false;
    testState.totpFactors = [{ id: 'totp-1', factor_type: 'totp', status: 'verified' }];
    testState.verifyCalls = [];
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mountPage(locale: 'vi' | 'en'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={testState.queryClient}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <PersonalDataPage />
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('form') !== null, 'search form mounted');
    return container;
  }

  async function submitSearch(container: FakeDomNode, query: string): Promise<void> {
    const form = container.querySelector('form')!;
    const input = form.querySelector('input')!;
    await act(async () => {
      setInputValue(input, query);
    });
    await act(async () => {
      submitForm(form);
      await flushAsync();
    });
    await waitUntil(() => testState.findCalls.includes(query), `find called for ${query}`);
  }

  it('does not show erase-anyway before searching (empty query)', async () => {
    const container = await mountPage('vi');
    expect(container.querySelector('[data-testid="personal-data-erase-anyway"]')).toBeNull();
    expect(container.querySelector('[data-testid="personal-data-erase-anyway-button"]')).toBeNull();
    expect(container.querySelector('[data-testid="personal-data-erase-section"]')).toBeNull();
    expect(testState.findCalls).toEqual([]);
    expect(testState.eraseCalls).toEqual([]);
  });

  it('never shows erase-anyway to non-owners (admin) after an empty search in vi or en', async () => {
    testState.role = 'admin';
    for (const locale of ['vi', 'en'] as const) {
      const container = await mountPage(locale);
      await submitSearch(container, 'hidden@example.com');
      expect(container.querySelector('[data-testid="personal-data-erase-anyway"]')).toBeNull();
      expect(container.querySelector('[data-testid="personal-data-erase-anyway-button"]')).toBeNull();
      expect(container.querySelector('[data-testid="personal-data-erase-section"]')).toBeNull();
      expect(testState.eraseCalls).toEqual([]);
      await domHarness.teardownScopedDom();
    }
  });

  it('shows owner-only erase-anyway after 0 visible matches, manages focus and Escape, and completes confirmation + MFA step-up', async () => {
    const container = await mountPage('vi');
    await submitSearch(container, 'hidden@example.com');

    // Never auto-erases on search; shows explicit owner-only button + plain explanation + 44 px mobile target.
    expect(testState.eraseCalls).toEqual([]);
    const section = container.querySelector('[data-testid="personal-data-erase-anyway"]');
    expect(section).not.toBeNull();
    const triggerBtn = container.querySelector('[data-testid="personal-data-erase-anyway-button"]')!;
    expect(triggerBtn).not.toBeNull();
    expect(triggerBtn.textContent).toBe(viMessages.personalData.eraseAnyway);
    expect(triggerBtn.className).toContain('min-h-11');
    const hint = container.querySelector('[data-testid="personal-data-erase-anyway-hint"]')!;
    expect(hint).not.toBeNull();
    expect(hint.textContent).toBe(viMessages.personalData.eraseAnywayHint.replace('{value}', 'hidden@example.com'));
    expect(triggerBtn.getAttribute('aria-describedby')).toBe(hint.id);

    // First click opens confirmation and focuses Cancel safely; does not call erase yet.
    await act(async () => {
      clickNode(triggerBtn);
    });
    expect(testState.eraseCalls).toEqual([]);
    const confirmBox = container.querySelector('[data-testid="personal-data-erase-confirm"]')!;
    expect(confirmBox).not.toBeNull();
    expect(confirmBox.textContent).toContain(viMessages.personalData.eraseAnywayConfirm.replace('{value}', 'hidden@example.com'));
    const cancelBtn = container.querySelector('[data-testid="personal-data-erase-cancel-button"]')!;
    expect(cancelBtn.className).toContain('min-h-11');
    expect(activeElement()).toBe(cancelBtn);

    // Pressing Escape cancels confirmation and returns focus to the trigger button.
    await act(async () => {
      confirmBox.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="personal-data-erase-confirm"]')).toBeNull();
    const reopenedTrigger = container.querySelector('[data-testid="personal-data-erase-anyway-button"]')!;
    expect(activeElement()).toBe(reopenedTrigger);

    // Reopen, confirm -> STEP_UP_REQUIRED opens StepUpPrompt; verifying MFA retries with the same idempotencyKey.
    await act(async () => {
      clickNode(reopenedTrigger);
    });
    const confirmBtn = container.querySelector('[data-testid="personal-data-erase-confirm-button"]')!;
    expect(confirmBtn.className).toContain('min-h-11');
    await act(async () => {
      clickNode(confirmBtn);
      await flushAsync();
    });

    await waitUntil(() => container.querySelectorAll('form').length === 2, 'MFA step-up form mounted');
    expect(testState.eraseCalls).toHaveLength(1);
    expect(testState.eraseCalls[0]?.value).toBe('hidden@example.com');

    const mfaForm = container.querySelectorAll('form')[1]!;
    const codeInput = mfaForm.querySelector('input')!;
    await act(async () => {
      setInputValue(codeInput, '123456');
    });
    await act(async () => {
      submitForm(mfaForm);
      await flushAsync();
    });

    await waitUntil(() => container.querySelector('[data-testid="personal-data-erase-result"]') !== null, 'erase result rendered');
    expect(testState.verifyCalls).toEqual([{ factorId: 'totp-1', code: '123456' }]);
    expect(testState.eraseCalls).toHaveLength(2);
    expect(testState.eraseCalls[1]).toEqual(testState.eraseCalls[0]);
    const resultText = container.querySelector('[data-testid="personal-data-erase-result"]')!.textContent;
    expect(resultText).toContain('ludy_projects.roadmap_signal.quote_excerpt: 1 dòng');
    expect(container.querySelector('[data-testid="personal-data-erase-anyway"]')).toBeNull();
  });

  it('renders English erase-anyway copy and empty-erasure notice when 0 hidden records match', async () => {
    testState.requireStepUp = false;
    testState.eraseResult = { kind: 'email', erased: [], kept: [], meetingNotes: [] };
    const container = await mountPage('en');
    await submitSearch(container, 'absent@example.com');

    const triggerBtn = container.querySelector('[data-testid="personal-data-erase-anyway-button"]')!;
    expect(triggerBtn.textContent).toBe(en.personalData.eraseAnyway);
    expect(container.querySelector('[data-testid="personal-data-erase-anyway-hint"]')?.textContent).toBe(
      en.personalData.eraseAnywayHint.replace('{value}', 'absent@example.com'),
    );

    await act(async () => {
      clickNode(triggerBtn);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="personal-data-erase-confirm-button"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="personal-data-erase-result"]') !== null, 'en empty erase result');
    expect(container.querySelector('[data-testid="personal-data-erase-result"]')?.textContent).toContain(en.personalData.erasedNone);
  });

  it('still shows erase-anyway when only keep-only matches exist (hasErasable === false), and hides it when erasable matches exist', async () => {
    testState.findResult = {
      ...EMPTY_FIND,
      matches: [
        {
          column: 'ludy_finance.invoice.buyer_email',
          handling: 'keep_legal',
          reason: 'Accounting retention',
          rowId: 'inv-1',
          row: { buyer_email: 'kept@example.com' },
        },
      ],
    };
    const container = await mountPage('en');
    await submitSearch(container, 'kept@example.com');
    expect(container.querySelector('[data-testid="personal-data-erase-anyway"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="personal-data-erase-section"]')).toBeNull();

    // Now search a value with a visible erasable match -> regular erase section shows instead of erase-anyway.
    testState.findResult = {
      ...EMPTY_FIND,
      matches: [
        {
          column: 'ludy_crm.contact.email',
          handling: 'erase',
          reason: 'Contact email',
          rowId: 'c-1',
          row: { email: 'erasable@example.com' },
        },
      ],
    };
    await submitSearch(container, 'erasable@example.com');
    await waitUntil(() => container.querySelector('[data-testid="personal-data-erase-section"]') !== null, 'regular erase shown');
    expect(container.querySelector('[data-testid="personal-data-erase-anyway"]')).toBeNull();
  });
});
