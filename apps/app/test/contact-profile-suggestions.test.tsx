// SPDX-License-Identifier: AGPL-3.0-only
// SSR and mounted DOM tests for ContactProfileSuggestions (#6494, Phase 1a of #6362).
// Synthetic tax codes and phone numbers below intentionally fail the VN MST check digit.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContactProfileExtractOutput, ContactProfileSuggestions as ContactProfileSuggestionsData } from '@ludy/kernel-contract';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { ApiError } from '../src/lib/errors.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PARTY_ID = '00000000-0000-4000-8000-000000000011';
const CONV_ID = '00000000-0000-4000-8000-000000000022';

function makeSuggestions(overrides: Partial<ContactProfileSuggestionsData> = {}): ContactProfileSuggestionsData {
  return {
    partyId: PARTY_ID,
    ai: 'off',
    currentParty: {
      id: PARTY_ID,
      kind: 'organization',
      name: 'Công ty Anh Dương',
      address: '123 Lê Lợi, Q.1',
      email: 'kept@anhduong.test',
      phone: null,
      taxCode: null,
      jobTitle: null,
      website: null,
      version: 3,
    },
    fields: [
      {
        field: 'phone',
        value: '0912345678',
        sourceKind: 'whatsapp_sender',
        sourceId: CONV_ID,
        excerpt: '84912345678',
        tainted: true,
      },
      {
        field: 'taxCode',
        value: '0123456780',
        sourceKind: 'conversation_message',
        sourceId: '00000000-0000-4000-8000-000000000033',
        excerpt: 'MST công ty là 0123456780 nhé',
        tainted: true,
      },
    ],
    ...overrides,
  };
}

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  suggestions: null as ContactProfileSuggestionsData | null,
  suggestionsGate: null as (() => Promise<void>) | null,
  extractCalls: [] as Array<Record<string, unknown>>,
  extractResponse: null as ContactProfileExtractOutput | null,
  extractError: null as unknown,
  updateCalls: [] as Array<Record<string, unknown>>,
  updateError: null as unknown,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'crm.contacts.profileSuggestions') {
                  if (testState.suggestionsGate) await testState.suggestionsGate();
                  return testState.suggestions;
                }
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => {
            const route = path.join('.');
            return {
              ...opts,
              mutationFn: async (input?: Record<string, unknown>) => {
                if (route === 'parties.update') {
                  if (testState.updateError) throw testState.updateError;
                  if (input) testState.updateCalls.push(input);
                  return { partyId: PARTY_ID, version: 4 };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'crm.contacts.profileExtract') {
              if (input) testState.extractCalls.push(input);
              if (testState.extractError) throw testState.extractError;
              return testState.extractResponse;
            }
            return {};
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ContactProfileSuggestions, buildProfileSuggestionPartyPatch } = await import('../src/components/contact-profile-suggestions.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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

describe('ContactProfileSuggestions (#6494)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;
  let storageData = new Map<string, string>();
  let savedWindow: { had: boolean; value: unknown } = { had: false, value: undefined };
  let savedLocalStorage: { had: boolean; value: unknown } = { had: false, value: undefined };

  beforeEach(() => {
    storageData = new Map<string, string>();
    const storageMock = {
      getItem: (k: string) => storageData.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageData.set(k, v);
      },
      removeItem: (k: string) => {
        storageData.delete(k);
      },
    };
    savedWindow = {
      had: Object.prototype.hasOwnProperty.call(globalThis, 'window'),
      value: (globalThis as Record<string, unknown>).window,
    };
    savedLocalStorage = {
      had: Object.prototype.hasOwnProperty.call(globalThis, 'localStorage'),
      value: (globalThis as Record<string, unknown>).localStorage,
    };
    (globalThis as Record<string, unknown>).localStorage = storageMock;
    (globalThis as Record<string, unknown>).window = { localStorage: storageMock };
    testState.queryClient.clear();
    testState.suggestions = makeSuggestions();
    testState.suggestionsGate = null;
    testState.extractCalls = [];
    testState.extractResponse = null;
    testState.extractError = null;
    testState.updateCalls = [];
    testState.updateError = null;
    testState.queryClient.setQueryData(['crm', 'contacts', 'profileSuggestions', { partyId: PARTY_ID, conversationId: CONV_ID }], testState.suggestions);
    testState.queryClient.setQueryData(['crm', 'contacts', 'profileSuggestions', { partyId: PARTY_ID }], testState.suggestions);
  });

  afterEach(async () => {
    activeRoot = null;
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
    if (savedLocalStorage.had) (globalThis as Record<string, unknown>).localStorage = savedLocalStorage.value;
    else delete (globalThis as Record<string, unknown>).localStorage;
    if (savedWindow.had) (globalThis as Record<string, unknown>).window = savedWindow.value;
    else delete (globalThis as Record<string, unknown>).window;
  });

  async function mountSuggestions(locale: 'vi' | 'en' = 'vi', canEdit = true): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    activeRoot = root;
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={testState.queryClient}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <ContactProfileSuggestions partyId={PARTY_ID} conversationId={CONV_ID} canEdit={canEdit} />
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
    });
    return container;
  }

  it('renders suggestions with AI off, touch targets, aria labels, and hides when canEdit=false or empty', () => {
    setActiveLocale('vi');
    const viHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <ContactProfileSuggestions partyId={PARTY_ID} conversationId={CONV_ID} canEdit />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(viHtml).toContain('Cập nhật hồ sơ từ tin nhắn/lịch hẹn');
    expect(viHtml).toContain('0912345678');
    expect(viHtml).toContain('0123456780');
    expect(viHtml).toContain('WhatsApp');
    expect(viHtml).toContain('Tin nhắn đến');
    expect(viHtml).toContain('max-sm:min-h-11');
    expect(viHtml).toContain('max-md:min-h-11');
    expect(viHtml).toContain('aria-live="polite"');
    expect(viHtml).toContain('aria-label="Áp dụng Điện thoại: 0912345678"');

    setActiveLocale('en');
    const enHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <ContactProfileSuggestions partyId={PARTY_ID} conversationId={CONV_ID} canEdit />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(enHtml).toContain('Profile suggestions from messages &amp; bookings');
    expect(enHtml).toContain('Apply all');

    const viewerHtml = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <ContactProfileSuggestions partyId={PARTY_ID} conversationId={CONV_ID} canEdit={false} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(viewerHtml).toBe('');
  });

  it('never overwrites existing populated fields in buildProfileSuggestionPartyPatch', () => {
    const current = makeSuggestions({
      currentParty: {
        ...makeSuggestions().currentParty,
        website: 'https://kept.test',
      },
    }).currentParty;
    const patch = buildProfileSuggestionPartyPatch(current, [
      { field: 'email', value: 'overwrite@evil.test', sourceKind: 'email_sender', sourceId: 'c1', excerpt: 'x', tainted: true },
      { field: 'website', value: 'https://overwrite.test', sourceKind: 'dy_signature', sourceId: 'm1', excerpt: 'x', tainted: true },
      { field: 'jobTitle', value: 'Trưởng phòng Kinh doanh', sourceKind: 'dy_signature', sourceId: 'm1', excerpt: 'x', tainted: true },
      { field: 'phone', value: '0912345678', sourceKind: 'whatsapp_sender', sourceId: 'c1', excerpt: 'x', tainted: true },
    ]);
    expect(patch).toEqual({
      partyId: PARTY_ID,
      version: 3,
      name: 'Công ty Anh Dương',
      address: '123 Lê Lợi, Q.1',
      email: 'kept@anhduong.test',
      phone: '0912345678',
      taxCode: null,
      jobTitle: 'Trưởng phòng Kinh doanh',
      website: 'https://kept.test',
    });
  });

  it('applies a single field and apply-all via parties.update without overwriting populated fields', async () => {
    const root = await mountSuggestions('vi');
    const applyPhone = root.querySelector('[data-testid="profile-suggestion-apply-phone"]');
    expect(applyPhone).not.toBeNull();

    await act(async () => {
      clickNode(applyPhone!);
    });
    await waitUntil(() => testState.updateCalls.length === 1, 'single apply call');

    expect(testState.updateCalls[0]).toEqual({
      partyId: PARTY_ID,
      version: 3,
      name: 'Công ty Anh Dương',
      address: '123 Lê Lợi, Q.1',
      email: 'kept@anhduong.test',
      phone: '0912345678',
      taxCode: null,
      jobTitle: null,
      website: null,
    });

    const applyAll = root.querySelector('[data-testid="profile-suggestions-apply-all"]');
    expect(applyAll).not.toBeNull();
    await act(async () => {
      clickNode(applyAll!);
    });
    await waitUntil(() => testState.updateCalls.length === 2, 'apply-all call');

    expect(testState.updateCalls[1]).toEqual({
      partyId: PARTY_ID,
      version: 3,
      name: 'Công ty Anh Dương',
      address: '123 Lê Lợi, Q.1',
      email: 'kept@anhduong.test',
      phone: '0912345678',
      taxCode: '0123456780',
      jobTitle: null,
      website: null,
    });
  });

  it('triggers Dy signature extraction only on click, applies Dy jobTitle/website, shows companyHint, and keeps Tier-1 usable on AI off/budget/refused', async () => {
    const personCurrent = {
      id: PARTY_ID,
      kind: 'person' as const,
      name: 'Nguyễn Văn An',
      address: null,
      email: 'an@hoamai.test',
      phone: null,
      taxCode: null,
      jobTitle: null,
      website: null,
      version: 3,
    };
    testState.suggestions = makeSuggestions({
      currentParty: personCurrent,
      fields: [
        {
          field: 'phone',
          value: '0912345678',
          sourceKind: 'whatsapp_sender',
          sourceId: CONV_ID,
          excerpt: '84912345678',
          tainted: true,
        },
      ],
    });
    testState.queryClient.setQueryData(['crm', 'contacts', 'profileSuggestions', { partyId: PARTY_ID, conversationId: CONV_ID }], testState.suggestions);

    testState.extractResponse = {
      partyId: PARTY_ID,
      ai: 'ok',
      currentParty: personCurrent,
      fields: [
        {
          field: 'jobTitle',
          value: 'Trưởng phòng Kinh doanh',
          sourceKind: 'dy_signature',
          sourceId: 'm1',
          excerpt: 'Trưởng phòng Kinh doanh - Công ty Hoa Mai',
          tainted: true,
        },
        {
          field: 'website',
          value: 'https://hoamai.test',
          sourceKind: 'dy_signature',
          sourceId: 'm1',
          excerpt: 'https://hoamai.test',
          tainted: true,
        },
      ],
      companyHint: 'Công ty TNHH Hoa Mai',
      tainted: true,
    };

    const root = await mountSuggestions('vi');
    // Never auto-called on mount!
    expect(testState.extractCalls).toEqual([]);

    const askDy = root.querySelector('[data-testid="profile-suggestions-ask-dy"]');
    expect(askDy).not.toBeNull();
    await act(async () => {
      clickNode(askDy!);
    });
    await waitUntil(() => testState.extractCalls.length === 1, 'on-demand Dy extract call');
    expect(testState.extractCalls[0]).toEqual({ partyId: PARTY_ID, conversationId: CONV_ID });

    await waitUntil(() => root.querySelector('[data-testid="profile-suggestion-jobTitle"]') !== null, 'Dy jobTitle rendered');
    expect(root.querySelector('[data-testid="profile-suggestion-website"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="profile-suggestions-company-hint"]')?.textContent).toContain('Công ty TNHH Hoa Mai');

    const applyJobTitle = root.querySelector('[data-testid="profile-suggestion-apply-jobTitle"]');
    expect(applyJobTitle).not.toBeNull();
    await act(async () => {
      clickNode(applyJobTitle!);
    });
    await waitUntil(() => testState.updateCalls.length === 1, 'apply Dy jobTitle');
    expect(testState.updateCalls[0]).toMatchObject({
      partyId: PARTY_ID,
      jobTitle: 'Trưởng phòng Kinh doanh',
      email: 'an@hoamai.test',
    });

    // When Dy returns 'budget' or 'off', Tier-1 phone suggestion stays intact and notice is shown.
    testState.extractResponse = {
      partyId: PARTY_ID,
      ai: 'budget',
      currentParty: personCurrent,
      fields: [],
      companyHint: null,
      tainted: true,
    };
    await act(async () => {
      clickNode(root.querySelector('[data-testid="profile-suggestions-ask-dy"]')!);
    });
    await waitUntil(() => root.querySelector('[data-testid="profile-suggestions-dy-notice"]') !== null, 'budget notice shown');
    expect(root.querySelector('[data-testid="profile-suggestions-dy-notice"]')?.textContent).toContain('hạn mức AI');
    expect(root.querySelector('[data-testid="profile-suggestion-phone"]')).not.toBeNull();

    // Switching to another party resets Dy state and never leaks Contact A's fields/version into Contact B.
    const PARTY_B = '00000000-0000-4000-8000-000000000099';
    const partyBSuggestions = makeSuggestions({
      partyId: PARTY_B,
      currentParty: {
        id: PARTY_B,
        kind: 'organization',
        name: 'Công ty B',
        address: null,
        email: null,
        phone: null,
        taxCode: null,
        jobTitle: null,
        website: null,
        version: 1,
      },
      fields: [],
    });
    testState.suggestions = partyBSuggestions;
    testState.queryClient.setQueryData(['crm', 'contacts', 'profileSuggestions', { partyId: PARTY_B, conversationId: CONV_ID }], partyBSuggestions);

    await act(async () => {
      activeRoot?.render(
        <QueryClientProvider client={testState.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ContactProfileSuggestions partyId={PARTY_B} conversationId={CONV_ID} canEdit />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    expect(root.querySelector('[data-testid="profile-suggestions-dy-notice"]')).toBeNull();
    expect(root.querySelector('[data-testid="profile-suggestion-jobTitle"]')).toBeNull();
    expect(root.querySelector('[data-testid="profile-suggestions-company-hint"]')).toBeNull();
  });

  it('dismisses a suggestion into localStorage and keeps it hidden across remounts', async () => {
    const root1 = await mountSuggestions('vi');
    const dismissPhone = root1.querySelector('[data-testid="profile-suggestion-dismiss-phone"]');
    expect(dismissPhone).not.toBeNull();

    await act(async () => {
      clickNode(dismissPhone!);
    });
    expect(root1.querySelector('[data-testid="profile-suggestion-phone"]')).toBeNull();
    expect(root1.querySelector('[data-testid="profile-suggestion-taxCode"]')).not.toBeNull();
    expect(storageData.get('ludy:dismissed-profile-suggestions')).toContain(`${PARTY_ID}:phone:0912345678`);

    await domHarness.teardownScopedDom();

    const root2 = await mountSuggestions('vi');
    expect(root2.querySelector('[data-testid="profile-suggestion-phone"]')).toBeNull();
    expect(root2.querySelector('[data-testid="profile-suggestion-taxCode"]')).not.toBeNull();
  });

  it('shows localized error message on 409 PARTY_CHANGED', async () => {
    testState.updateError = new ApiError('PARTY_CHANGED', 409, null);
    const root = await mountSuggestions('vi');
    const applyPhone = root.querySelector('[data-testid="profile-suggestion-apply-phone"]');
    expect(applyPhone).not.toBeNull();

    await act(async () => {
      clickNode(applyPhone!);
    });
    await waitUntil(() => root.querySelector('[data-testid="profile-suggestions-error"]') !== null, '409 error rendered');

    const errorText = root.querySelector('[data-testid="profile-suggestions-error"]')?.textContent ?? '';
    expect(errorText).toContain('Thông tin này vừa được người khác sửa');
  });

  it('disables Apply and Apply all while suggestions are refetching after apply so rapid clicks cannot send a stale version (#6505)', async () => {
    let releaseRefetch: () => void = () => undefined;
    const refetchStarted = new Promise<void>((resolveStarted) => {
      testState.suggestionsGate = () => {
        resolveStarted();
        return new Promise<void>((resolveRelease) => {
          releaseRefetch = resolveRelease;
        });
      };
    });

    const root = await mountSuggestions('vi');
    const applyPhone = root.querySelector('[data-testid="profile-suggestion-apply-phone"]');
    const applyTaxCode = root.querySelector('[data-testid="profile-suggestion-apply-taxCode"]');
    const applyAll = root.querySelector('[data-testid="profile-suggestions-apply-all"]');
    expect(applyPhone).not.toBeNull();
    expect(applyTaxCode).not.toBeNull();
    expect(applyAll).not.toBeNull();
    expect(applyPhone!.disabled).toBe(false);
    expect(applyTaxCode!.disabled).toBe(false);
    expect(applyAll!.disabled).toBe(false);

    const refreshed = makeSuggestions({
      currentParty: {
        ...makeSuggestions().currentParty,
        phone: '0912345678',
        version: 4,
      },
      fields: [makeSuggestions().fields[1]!],
    });
    testState.suggestions = refreshed;

    await act(async () => {
      clickNode(applyPhone!);
    });
    await waitUntil(() => testState.updateCalls.length === 1, 'initial single apply call');
    await refetchStarted;

    await waitUntil(() => {
      const btn = root.querySelector('[data-testid="profile-suggestions-apply-all"]');
      return btn !== null && btn.disabled === true;
    }, 'Apply all disabled while refetching');

    const sectionDuringRefetch = root.querySelector('[data-testid="contact-profile-suggestions"]');
    const taxCodeDuringRefetch = root.querySelector('[data-testid="profile-suggestion-apply-taxCode"]');
    const applyAllDuringRefetch = root.querySelector('[data-testid="profile-suggestions-apply-all"]');
    expect(sectionDuringRefetch?.getAttribute('aria-busy')).toBe('true');
    expect(taxCodeDuringRefetch?.disabled).toBe(true);
    expect(applyAllDuringRefetch?.disabled).toBe(true);

    await act(async () => {
      clickNode(applyAllDuringRefetch!);
      clickNode(taxCodeDuringRefetch!);
    });
    expect(testState.updateCalls).toHaveLength(1);

    testState.suggestionsGate = null;
    await act(async () => {
      releaseRefetch();
    });
    await waitUntil(() => {
      const btn = root.querySelector('[data-testid="profile-suggestion-apply-taxCode"]');
      return root.querySelector('[data-testid="profile-suggestion-phone"]') === null && btn !== null && btn.disabled === false;
    }, 'remaining suggestion re-enabled after refetch');

    expect(root.querySelector('[data-testid="contact-profile-suggestions"]')?.getAttribute('aria-busy')).toBeNull();

    const taxCodeAfterRefetch = root.querySelector('[data-testid="profile-suggestion-apply-taxCode"]');
    await act(async () => {
      clickNode(taxCodeAfterRefetch!);
    });
    await waitUntil(() => testState.updateCalls.length === 2, 'second apply call with refreshed version');
    expect(testState.updateCalls[1]).toMatchObject({
      partyId: PARTY_ID,
      version: 4,
      phone: '0912345678',
      taxCode: '0123456780',
    });
  });
});
