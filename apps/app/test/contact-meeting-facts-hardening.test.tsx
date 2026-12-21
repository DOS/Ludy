// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for ContactMeetingFacts (#11238): org-scoped identity & remount fencing,
// synchronous ref locks for metered Dy research and draft mutations, targeted/fenced cache invalidation,
// DRAFT_STALE recovery in putToNotes, scope-fenced mutation errors, strict decimal check,
// Unicode code-point textarea budget, and Vietnamese IME composition guards.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MeetingBriefDraft,
  MeetingBriefDraftListOutput,
  MeetingBriefDraftPutToNotesOutput,
  MeetingBriefTargetKind,
  MeetingFactsContact,
  MeetingFactsOutput,
  MeetingResearchOutput,
} from '@ludy/kernel-contract';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const MEETING_ID = '00000000-0000-4000-8000-000000000099';
const AGENDA_ID = '00000000-0000-4000-8000-000000000077';
const PARTY_ID = '00000000-0000-4000-8000-000000000011';

function makeContact(over: Partial<MeetingFactsContact> = {}): MeetingFactsContact {
  return {
    partyId: PARTY_ID,
    contactName: 'Công ty Hoa Mai',
    websiteUrl: 'https://hoamai.test',
    deals: [
      {
        dealId: '00000000-0000-4000-8000-000000000021',
        title: 'Gói tư vấn thuế',
        stage: 'Báo giá',
        amount: '25000000',
        expectedClose: '2026-12-31',
      },
    ],
    latestQuote: null,
    invoices: {
      openCount: 1,
      overdueAmount: '+0.00',
      lastInvoiceDate: '2026-11-10',
      lastPaidDate: '2026-11-01',
    },
    messages: ['Chào anh, gửi giúp em bảng giá mới.'],
    ...over,
  };
}

function makeFacts(
  contact: MeetingFactsContact = makeContact(),
  targetKind: MeetingBriefTargetKind = 'meeting',
  targetId: string = MEETING_ID,
): MeetingFactsOutput {
  return {
    targetKind,
    targetId,
    wordsAllowed: true,
    contacts: [contact],
  };
}

function makeDraft(over: Partial<MeetingBriefDraft> = {}): MeetingBriefDraft {
  return {
    id: '00000000-0000-4000-8000-0000000000aa',
    partyId: PARTY_ID,
    targetKind: 'meeting',
    targetId: MEETING_ID,
    body: 'Bản nháp chuẩn bị ban đầu',
    updatedAt: '2026-12-20T10:00:00.000Z',
    ...over,
  };
}

type SaveCallInput = {
  targetKind: MeetingBriefTargetKind;
  targetId: string;
  partyId: string;
  body: string;
  basedOn?: string | null;
};

type RemoveCallInput = {
  targetKind: MeetingBriefTargetKind;
  targetId: string;
  partyId: string;
};

type PutCallInput = {
  targetKind: MeetingBriefTargetKind;
  targetId: string;
  partyId: string;
  meetingId: string;
};

type ResearchCallInput = {
  targetKind: MeetingBriefTargetKind;
  targetId: string;
  partyId: string;
  readWebsite: boolean;
  expectedWebsiteUrl?: string;
};

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  facts: null as unknown as MeetingFactsOutput,
  drafts: [] as MeetingBriefDraft[],
  researchCalls: [] as ResearchCallInput[],
  saveCalls: [] as SaveCallInput[],
  removeCalls: [] as RemoveCallInput[],
  putCalls: [] as PutCallInput[],
  researchImpl: null as null | ((input: ResearchCallInput) => Promise<MeetingResearchOutput>),
  saveImpl: null as null | ((input: SaveCallInput) => Promise<{ draft: MeetingBriefDraft }>),
  removeImpl: null as null | ((input: RemoveCallInput) => Promise<{ removed: boolean }>),
  putImpl: null as null | ((input: PutCallInput) => Promise<MeetingBriefDraftPutToNotesOutput>),
  clipboardImpl: null as null | ((text: string) => Promise<void>),
  copiedTexts: [] as string[],
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    Link: ({ children, to, params: _params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) =>
      h('a', { href: to, ...(rest as object) }, children as never),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'finance', 'meetings'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: {
      queries: { retryOnMount: false, retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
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
                if (route === 'crm.contacts.meetingFacts') return testState.facts;
                if (route === 'meetings.briefDraft.list') return { drafts: testState.drafts } satisfies MeetingBriefDraftListOutput;
                return {};
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input?: unknown): Promise<unknown> => {
            const route = path.join('.');
            if (route === 'crm.contacts.meetingResearch') {
              const typed = input as ResearchCallInput;
              testState.researchCalls.push(typed);
              if (testState.researchImpl) return testState.researchImpl(typed);
              return {
                ai: 'ok',
                partyId: typed.partyId,
                websiteUrl: null,
                websiteOutcome: 'skipped',
                summary: 'Tóm tắt gợi ý từ Dy.',
                points: ['Chốt báo giá trước cuối tháng.'],
                websiteQuotes: [],
                tainted: true,
              } satisfies MeetingResearchOutput;
            }
            if (route === 'meetings.briefDraft.save') {
              const typed = input as SaveCallInput;
              testState.saveCalls.push(typed);
              if (testState.saveImpl) return testState.saveImpl(typed);
              const saved: MeetingBriefDraft = {
                id: '00000000-0000-4000-8000-0000000000aa',
                partyId: typed.partyId,
                targetKind: typed.targetKind,
                targetId: typed.targetId,
                body: typed.body,
                updatedAt: '2026-12-20T10:05:00.000Z',
              };
              testState.drafts = [saved];
              return { draft: saved };
            }
            if (route === 'meetings.briefDraft.remove') {
              const typed = input as RemoveCallInput;
              testState.removeCalls.push(typed);
              if (testState.removeImpl) return testState.removeImpl(typed);
              testState.drafts = [];
              return { removed: true };
            }
            if (route === 'meetings.briefDraft.putToNotes') {
              const typed = input as PutCallInput;
              testState.putCalls.push(typed);
              if (testState.putImpl) return testState.putImpl(typed);
              return {
                meetingId: typed.meetingId,
                partyId: typed.partyId,
                length: 120,
                truncated: false,
              } satisfies MeetingBriefDraftPutToNotesOutput;
            }
            return {};
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 enables input/change tracking on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ContactMeetingFacts, isImeComposingKeyEvent, isNonZeroDecimal } = await import(
  '../src/components/contact-meeting-facts.tsx'
);

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeTextarea(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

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

describe('ContactMeetingFacts pure helpers (#11238)', () => {
  it('validates strict signed non-zero decimal amounts', () => {
    expect(isNonZeroDecimal('0')).toBe(false);
    expect(isNonZeroDecimal('0.00')).toBe(false);
    expect(isNonZeroDecimal('+0.00')).toBe(false);
    expect(isNonZeroDecimal('-0.0')).toBe(false);
    expect(isNonZeroDecimal('-0')).toBe(false);
    expect(isNonZeroDecimal('+0')).toBe(false);
    expect(isNonZeroDecimal('.0')).toBe(false);
    expect(isNonZeroDecimal('0.')).toBe(false);
    expect(isNonZeroDecimal('')).toBe(false);
    expect(isNonZeroDecimal('  ')).toBe(false);
    expect(isNonZeroDecimal(' 100 ')).toBe(false);
    expect(isNonZeroDecimal('abc')).toBe(false);
    expect(isNonZeroDecimal('+')).toBe(false);
    expect(isNonZeroDecimal('1.2.3')).toBe(false);
    expect(isNonZeroDecimal('1e5')).toBe(false);

    expect(isNonZeroDecimal('0.01')).toBe(true);
    expect(isNonZeroDecimal('1500000')).toBe(true);
    expect(isNonZeroDecimal('-0.01')).toBe(true);
    expect(isNonZeroDecimal('+100.50')).toBe(true);
    expect(isNonZeroDecimal('.5')).toBe(true);
    expect(isNonZeroDecimal('10.')).toBe(true);
  });

  it('detects Vietnamese IME composition keydown events from isComposing or keyCode 229', () => {
    expect(isImeComposingKeyEvent({ isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeComposingKeyEvent({ isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposingKeyEvent({ isComposing: false, keyCode: 13, nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeComposingKeyEvent({ isComposing: false, keyCode: 13, nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isImeComposingKeyEvent({ isComposing: false, keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(
      false,
    );
  });
});

describe('ContactMeetingFacts hardening (#11238)', () => {
  const domHarness = createScopedDomHarness();
  let originalClipboard: PropertyDescriptor | undefined;

  function seedCache(
    options: {
      contact?: MeetingFactsContact;
      drafts?: MeetingBriefDraft[];
      targetKind?: MeetingBriefTargetKind;
      targetId?: string;
      aiOn?: boolean;
    } = {},
  ): void {
    const targetKind = options.targetKind ?? 'meeting';
    const targetId = options.targetId ?? MEETING_ID;
    const contact = options.contact ?? makeContact();
    testState.facts = makeFacts(contact, targetKind, targetId);
    testState.drafts = options.drafts ? [...options.drafts] : [makeDraft({ targetKind, targetId })];
    testState.queryClient.setQueryData(['crm', 'contacts', 'meetingFacts', { targetKind, targetId }], testState.facts);
    testState.queryClient.setQueryData(['meetings', 'briefDraft', 'list', { targetKind, targetId }], {
      drafts: testState.drafts,
    });
    testState.queryClient.setQueryData(['ai', 'meter', { module: 'crm' }], {
      aiOn: options.aiOn ?? true,
      state: 'none',
      percent: null,
      scope: null,
      resetAt: '2027-01-01T00:00:00.000Z',
    });
  }

  function mountHost() {
    const body = domHarness.installScopedDom();
    setActiveLocale('vi');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      async render(node: ReactNode) {
        await act(async () => {
          root.render(
            <QueryClientProvider client={testState.queryClient}>
              <IntlProvider locale="vi" messages={catalog('vi')}>
                {node}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    testState.queryClient.clear();
    testState.researchCalls = [];
    testState.saveCalls = [];
    testState.removeCalls = [];
    testState.putCalls = [];
    testState.researchImpl = null;
    testState.saveImpl = null;
    testState.removeImpl = null;
    testState.putImpl = null;
    testState.clipboardImpl = null;
    testState.copiedTexts = [];
    originalClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard');
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          testState.copiedTexts.push(text);
          if (testState.clipboardImpl) return testState.clipboardImpl(text);
        },
      },
    });
  });

  afterEach(async () => {
    setActiveLocale('vi');
    if (originalClipboard) {
      Object.defineProperty(globalThis.navigator, 'clipboard', originalClipboard);
    } else {
      delete (globalThis.navigator as unknown as Record<string, unknown>).clipboard;
    }
    await domHarness.teardownScopedDom();
  });

  it('remounts ContactFactItem, resets collapsible open, and fences in-flight research, draft, putToNotes, copy, errors, and invalidations across org switches', async () => {
    seedCache({ drafts: [makeDraft()] });
    const invalidateSpy = vi.spyOn(testState.queryClient, 'invalidateQueries');

    // Collapsible open state resets on slug change even when targetKind and targetId stay identical.
    const collapsibleHost = mountHost();
    await collapsibleHost.render(
      <ContactMeetingFacts slug="org-a" targetKind="meeting" targetId={MEETING_ID} collapsible canRead />,
    );
    const toggle = collapsibleHost.container.querySelector('[data-testid="contact-facts-toggle"]');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      clickNode(toggle!);
    });
    expect(collapsibleHost.container.querySelector('[data-testid="contact-meeting-facts"]')).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');

    await collapsibleHost.render(
      <ContactMeetingFacts slug="org-b" targetKind="meeting" targetId={MEETING_ID} collapsible canRead />,
    );
    expect(collapsibleHost.container.querySelector('[data-testid="contact-meeting-facts"]')).toBeNull();
    expect(
      collapsibleHost.container.querySelector('[data-testid="contact-facts-toggle"]')?.getAttribute('aria-expanded'),
    ).toBe('false');
    await domHarness.teardownScopedDom();

    // Non-collapsible: start in-flight research, dirty putToNotes auto-save, and clipboard copy on org-a, then switch to org-b.
    const researchDeferred = createDeferred<MeetingResearchOutput>();
    const saveDeferred = createDeferred<{ draft: MeetingBriefDraft }>();
    const copyDeferred = createDeferred<void>();
    testState.researchImpl = () => researchDeferred.promise;
    testState.saveImpl = () => saveDeferred.promise;
    testState.clipboardImpl = () => copyDeferred.promise;

    const host = mountHost();
    await host.render(
      <ContactMeetingFacts
        slug="org-a"
        targetKind="meeting"
        targetId={MEETING_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );

    const textarea = host.container.querySelector('[data-testid="contact-facts-draft-input"]');
    const researchBtn = host.container.querySelector('[data-testid="contact-facts-research-btn"]');
    const putBtn = host.container.querySelector('[data-testid="contact-facts-put-to-notes"]');
    const copyBtn = host.container.querySelector('[data-testid="contact-facts-copy-brief"]');
    expect(textarea).not.toBeNull();
    expect(researchBtn).not.toBeNull();
    expect(putBtn).not.toBeNull();
    expect(copyBtn).not.toBeNull();

    await act(async () => {
      typeTextarea(textarea!, 'Bản nháp riêng của Org A');
    });
    await act(async () => {
      clickNode(researchBtn!);
      clickNode(putBtn!);
      clickNode(copyBtn!);
    });
    expect(testState.researchCalls).toHaveLength(1);
    expect(testState.saveCalls).toHaveLength(1);
    expect(testState.putCalls).toHaveLength(0);

    // Switch org while all three async flows are in flight.
    await host.render(
      <ContactMeetingFacts
        slug="org-b"
        targetKind="meeting"
        targetId={MEETING_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );

    // Org B remounted cleanly without Org A's typed draft.
    const orgBTextarea = host.container.querySelector('[data-testid="contact-facts-draft-input"]');
    expect(orgBTextarea).not.toBeNull();
    expect(orgBTextarea).not.toBe(textarea);
    expect((orgBTextarea as unknown as { defaultValue?: string }).defaultValue).toBe('Bản nháp chuẩn bị ban đầu');
    expect(host.container.querySelector('[data-testid="contact-facts-update-draft"]')).toBeNull();
    expect(host.container.querySelector('[data-testid="contact-facts-char-count"]')?.textContent).toBe('25 / 8000');

    // Settle Org A's in-flight calls: save resolves, research rejects, copy resolves.
    await act(async () => {
      saveDeferred.resolve({ draft: makeDraft({ body: 'Bản nháp riêng của Org A', updatedAt: '2026-12-20T10:02:00.000Z' }) });
      researchDeferred.reject(new Error('Org A research failed'));
      copyDeferred.resolve(undefined);
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });

    // Org A's late settlements must NOT call putToNotes, churn caches, or surface status/errors on Org B.
    expect(testState.putCalls).toHaveLength(0);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(host.container.querySelector('[data-testid="contact-facts-research-result"]')).toBeNull();
    expect(host.container.querySelector('[data-testid="contact-facts-research-status"]')).toBeNull();
    expect(host.container.querySelector('[data-testid="contact-facts-status"]')).toBeNull();
    expect(host.container.querySelector('[data-testid="contact-facts-copy-status"]')).toBeNull();
    expect(host.container.querySelector('[role="alert"]')).toBeNull();
  });

  it('fences late draft mutation rejections across org switches so previous org errors never render', async () => {
    seedCache({ drafts: [makeDraft()] });
    const removeDeferred = createDeferred<{ removed: boolean }>();
    testState.removeImpl = () => removeDeferred.promise;

    const host = mountHost();
    await host.render(
      <ContactMeetingFacts
        slug="org-a"
        targetKind="meeting"
        targetId={MEETING_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );

    const removeBtn = host.container.querySelector('[data-testid="contact-facts-remove-draft"]');
    await act(async () => {
      clickNode(removeBtn!);
    });
    expect(testState.removeCalls).toHaveLength(1);

    await host.render(
      <ContactMeetingFacts
        slug="org-b"
        targetKind="meeting"
        targetId={MEETING_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );

    await act(async () => {
      removeDeferred.reject(new Error('Org A remove failed'));
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });

    expect(host.container.querySelector('[role="alert"]')).toBeNull();
  });

  it('blocks same-tick double clicks on metered Dy research and draft mutations via synchronous ref locks and releases on settlement', async () => {
    seedCache({ drafts: [makeDraft()] });
    const researchDeferred = createDeferred<MeetingResearchOutput>();
    const putDeferred = createDeferred<MeetingBriefDraftPutToNotesOutput>();
    testState.researchImpl = () => researchDeferred.promise;
    testState.putImpl = () => putDeferred.promise;

    const host = mountHost();
    await host.render(
      <ContactMeetingFacts
        slug="acme"
        targetKind="meeting"
        targetId={MEETING_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );

    // Same-tick double click on metered Dy research fires only 1 RPC.
    const researchBtn = host.container.querySelector('[data-testid="contact-facts-research-btn"]')!;
    await act(async () => {
      clickNode(researchBtn);
      clickNode(researchBtn);
    });
    expect(testState.researchCalls).toHaveLength(1);

    // Same-tick double click on Put to notes + cross-action Remove draft fires only 1 putToNotes RPC and 0 remove calls.
    const putBtn = host.container.querySelector('[data-testid="contact-facts-put-to-notes"]')!;
    const removeBtn = host.container.querySelector('[data-testid="contact-facts-remove-draft"]')!;
    await act(async () => {
      clickNode(putBtn);
      clickNode(putBtn);
      clickNode(removeBtn);
    });
    expect(testState.putCalls).toHaveLength(1);
    expect(testState.removeCalls).toHaveLength(0);

    // Reject both so we verify onSettled releases locks on error as well as success.
    await act(async () => {
      researchDeferred.reject(new Error('Transient AI error'));
      putDeferred.reject(new Error('Transient notes error'));
      await Promise.resolve();
    });
    await waitUntil(() => host.container.querySelector('[role="alert"]') !== null, 'put error surfaced');

    // After settlement, locks are released and retries work.
    testState.researchImpl = null;
    testState.putImpl = null;
    await act(async () => {
      clickNode(host.container.querySelector('[data-testid="contact-facts-research-btn"]')!);
      clickNode(host.container.querySelector('[data-testid="contact-facts-remove-draft"]')!);
    });
    await waitUntil(() => testState.researchCalls.length === 2 && testState.removeCalls.length === 1, 'post-settle retries');
    expect(testState.researchCalls).toHaveLength(2);
    expect(testState.removeCalls).toHaveLength(1);

    // Same-tick double click on Keep draft fires only 1 save call.
    seedCache({ drafts: [] });
    await host.render(
      <ContactMeetingFacts
        slug="acme-2"
        targetKind="meeting"
        targetId={MEETING_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );
    const keepSaveDeferred = createDeferred<{ draft: MeetingBriefDraft }>();
    testState.saveImpl = () => keepSaveDeferred.promise;
    const keepBtn = host.container.querySelector('[data-testid="contact-facts-keep-draft"]')!;
    await act(async () => {
      clickNode(keepBtn);
      clickNode(keepBtn);
    });
    expect(testState.saveCalls).toHaveLength(1);
    await act(async () => {
      keepSaveDeferred.resolve({ draft: makeDraft({ body: 'Đã lưu' }) });
      await Promise.resolve();
    });

    // Same-tick double Ctrl+Enter on an edited draft fires only 1 save call.
    testState.saveCalls = [];
    seedCache({ drafts: [makeDraft({ body: 'Bản nháp cũ' })] });
    await host.render(
      <ContactMeetingFacts
        slug="acme-3"
        targetKind="meeting"
        targetId={MEETING_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );
    const shortcutDeferred = createDeferred<{ draft: MeetingBriefDraft }>();
    testState.saveImpl = () => shortcutDeferred.promise;
    const shortcutTextarea = host.container.querySelector('[data-testid="contact-facts-draft-input"]')!;
    await act(async () => {
      typeTextarea(shortcutTextarea, 'Bản nháp bấm nhanh hai lần');
    });
    await act(async () => {
      shortcutTextarea.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      });
      shortcutTextarea.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(testState.saveCalls).toHaveLength(1);
    await act(async () => {
      shortcutDeferred.resolve({ draft: makeDraft({ body: 'Bản nháp bấm nhanh hai lần' }) });
      await Promise.resolve();
    });
  });

  it('scopes briefDraft.list and notesGet invalidations to targetKind/targetId and meetingId', async () => {
    const inheritedDraft = makeDraft({ targetKind: 'agenda', targetId: AGENDA_ID });
    seedCache({ drafts: [inheritedDraft], targetKind: 'meeting', targetId: MEETING_ID });
    const invalidateSpy = vi.spyOn(testState.queryClient, 'invalidateQueries');

    const host = mountHost();
    await host.render(
      <ContactMeetingFacts
        slug="acme"
        targetKind="meeting"
        targetId={MEETING_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );

    const putBtn = host.container.querySelector('[data-testid="contact-facts-put-to-notes"]')!;
    await act(async () => {
      clickNode(putBtn);
    });
    await waitUntil(() => host.container.querySelector('[data-testid="contact-facts-status"]') !== null, 'putToNotes status');

    const keys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(keys).toContainEqual(['meetings', 'briefDraft', 'list', { targetKind: 'meeting', targetId: MEETING_ID }]);
    expect(keys).toContainEqual(['meetings', 'briefDraft', 'list', { targetKind: 'agenda', targetId: AGENDA_ID }]);
    expect(keys).toContainEqual(['meetings', 'results', 'notesGet', { meetingId: MEETING_ID }]);
    // Never invalidate unscoped briefDraft.list.key().
    expect(keys).not.toContainEqual(['meetings', 'briefDraft', 'list']);

    // Editing an agenda draft that is linked to a meeting also invalidates that linked meeting's scoped draft list.
    invalidateSpy.mockClear();
    const agendaDraft = makeDraft({ targetKind: 'agenda', targetId: AGENDA_ID, body: 'Bản nháp từ lịch' });
    seedCache({ drafts: [agendaDraft], targetKind: 'agenda', targetId: AGENDA_ID });
    await host.render(
      <ContactMeetingFacts
        slug="acme-agenda"
        targetKind="agenda"
        targetId={AGENDA_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );
    const agendaTextarea = host.container.querySelector('[data-testid="contact-facts-draft-input"]')!;
    await act(async () => {
      typeTextarea(agendaTextarea, 'Bản nháp lịch đã cập nhật');
    });
    await act(async () => {
      clickNode(host.container.querySelector('[data-testid="contact-facts-update-draft"]')!);
    });
    await waitUntil(() => host.container.querySelector('[data-testid="contact-facts-status"]') !== null, 'agenda draft saved');
    const agendaKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
    expect(agendaKeys).toContainEqual(['meetings', 'briefDraft', 'list', { targetKind: 'agenda', targetId: AGENDA_ID }]);
    expect(agendaKeys).toContainEqual(['meetings', 'briefDraft', 'list', { targetKind: 'meeting', targetId: MEETING_ID }]);
    expect(agendaKeys).not.toContainEqual(['meetings', 'briefDraft', 'list']);
  });

  it('syncs editBaseRef after auto-save inside putToNotes so retry and subsequent save avoid DRAFT_STALE', async () => {
    let serverUpdatedAt = '2026-12-20T10:00:00.000Z';
    let serverBody = 'Bản nháp cũ';
    const initialDraft = makeDraft({ body: serverBody, updatedAt: serverUpdatedAt });
    seedCache({ drafts: [initialDraft] });

    // Simulate strict server-side optimistic locking (DRAFT_STALE when basedOn !== serverUpdatedAt).
    let saveStep = 0;
    testState.saveImpl = async (input) => {
      if (input.basedOn !== serverUpdatedAt) {
        throw Object.assign(new Error('DRAFT_STALE'), { code: 'DRAFT_STALE', status: 409 });
      }
      saveStep += 1;
      serverBody = input.body;
      serverUpdatedAt = `2026-12-20T10:0${saveStep}:00.000Z`;
      // Deliberately do NOT mutate cached prop immediately so we prove editBaseRef itself holds the new updatedAt.
      return {
        draft: makeDraft({
          targetKind: input.targetKind,
          targetId: input.targetId,
          body: serverBody,
          updatedAt: serverUpdatedAt,
        }),
      };
    };

    let failNextPut = true;
    testState.putImpl = async (input) => {
      if (failNextPut) {
        failNextPut = false;
        throw Object.assign(new Error(''), { code: 'BRIEF_DRAFT_NOTES_FULL', status: 422 });
      }
      return { meetingId: input.meetingId, partyId: input.partyId, length: 90, truncated: false };
    };

    const host = mountHost();
    await host.render(
      <ContactMeetingFacts
        slug="acme"
        targetKind="meeting"
        targetId={MEETING_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );

    const textarea = host.container.querySelector('[data-testid="contact-facts-draft-input"]')!;
    await act(async () => {
      typeTextarea(textarea, 'Bản nháp mới cần đưa vào ghi chú');
    });

    // Attempt 1: auto-save succeeds (serverUpdatedAt -> 10:01:00Z), then putToNotes fails.
    const putBtn = host.container.querySelector('[data-testid="contact-facts-put-to-notes"]')!;
    await act(async () => {
      clickNode(putBtn);
    });
    await waitUntil(() => host.container.querySelector('[role="alert"]') !== null, 'first putToNotes failed');
    expect(testState.saveCalls).toHaveLength(1);
    expect(testState.saveCalls[0]?.basedOn).toBe('2026-12-20T10:00:00.000Z');
    expect(testState.putCalls).toHaveLength(1);

    // Attempt 2 (retry putToNotes without stale DRAFT_STALE error): uses synced 10:01:00Z updatedAt and succeeds!
    await act(async () => {
      clickNode(host.container.querySelector('[data-testid="contact-facts-put-to-notes"]')!);
    });
    await waitUntil(() => host.container.querySelector('[data-testid="contact-facts-status"]') !== null, 'retry putToNotes succeeded');
    expect(testState.saveCalls).toHaveLength(2);
    expect(testState.saveCalls[1]?.basedOn).toBe('2026-12-20T10:01:00.000Z');
    expect(testState.putCalls).toHaveLength(2);
    expect(host.container.querySelector('[role="alert"]')).toBeNull();

    // Subsequent manual Save after editing also uses synced 10:02:00Z updatedAt without DRAFT_STALE.
    await act(async () => {
      typeTextarea(host.container.querySelector('[data-testid="contact-facts-draft-input"]')!, 'Bản nháp chỉnh thêm sau đó');
    });
    await act(async () => {
      clickNode(host.container.querySelector('[data-testid="contact-facts-update-draft"]')!);
    });
    await waitUntil(() => testState.saveCalls.length === 3, 'subsequent manual save succeeded');
    expect(testState.saveCalls[2]?.basedOn).toBe('2026-12-20T10:02:00.000Z');
    expect(host.container.querySelector('[role="alert"]')).toBeNull();
  });

  it('guards save shortcut against Vietnamese IME composition and uses code-point budget without UTF-16 maxLength clipping', async () => {
    seedCache({
      contact: makeContact({
        invoices: { openCount: 1, overdueAmount: '+0.00', lastInvoiceDate: null, lastPaidDate: null },
      }),
      drafts: [makeDraft()],
    });

    const host = mountHost();
    await host.render(
      <ContactMeetingFacts
        slug="acme"
        targetKind="meeting"
        targetId={MEETING_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );

    // Strict decimal zero check: '+0.00' is NOT rendered as overdue warning badge.
    expect(host.container.querySelector('[data-testid="contact-facts-overdue"]')).toBeNull();

    // Textarea must NOT carry UTF-16 maxLength that clips emoji/Vietnamese code-point budgets prematurely.
    const textarea = host.container.querySelector('[data-testid="contact-facts-draft-input"]')!;
    expect(textarea.getAttribute('maxlength')).toBeNull();
    expect(textarea.getAttribute('maxLength')).toBeNull();

    // 5,000 astral emojis = 10,000 UTF-16 code units, 5,000 code points (well within 8,000 code-point budget).
    const astralDraft = '🎉'.repeat(5000);
    await act(async () => {
      typeTextarea(textarea, astralDraft);
    });
    expect(host.container.querySelector('[data-testid="contact-facts-char-count"]')?.textContent).toBe('5000 / 8000');
    expect(textarea.getAttribute('aria-invalid')).toBeNull();
    expect(host.container.querySelector('[data-testid="contact-facts-update-draft"]')?.disabled).toBe(false);

    // During Vietnamese IME composition (isComposing: true or keyCode: 229), Ctrl+Enter / Cmd+Enter is ignored.
    await act(async () => {
      textarea.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        isComposing: true,
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      });
      textarea.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        ctrlKey: false,
        metaKey: true,
        altKey: false,
        isComposing: false,
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(testState.saveCalls).toHaveLength(0);

    // Over code-point limit (8,001 code points): marks aria-invalid, disables save & putToNotes, and blocks shortcut.
    await act(async () => {
      typeTextarea(textarea, 'a'.repeat(8001));
    });
    expect(host.container.querySelector('[data-testid="contact-facts-char-count"]')?.textContent).toBe('8001 / 8000');
    expect(textarea.getAttribute('aria-invalid')).toBe('true');
    expect(host.container.querySelector('[data-testid="contact-facts-update-draft"]')?.disabled).toBe(true);
    expect(host.container.querySelector('[data-testid="contact-facts-put-to-notes"]')?.disabled).toBe(true);
    await act(async () => {
      textarea.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(testState.saveCalls).toHaveLength(0);

    // Back to valid astral + Vietnamese text within 8,000 code points (8,001 UTF-16 code units, 8,000 code points).
    const exactCodePointDraft = `${'ế'.repeat(7999)}🎉`;
    await act(async () => {
      typeTextarea(textarea, exactCodePointDraft);
    });
    expect(host.container.querySelector('[data-testid="contact-facts-char-count"]')?.textContent).toBe('8000 / 8000');
    expect(textarea.getAttribute('aria-invalid')).toBeNull();
    await act(async () => {
      textarea.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        isComposing: false,
        keyCode: 13,
        bubbles: true,
        cancelable: true,
      });
    });
    await waitUntil(() => testState.saveCalls.length === 1, 'valid Ctrl+Enter save');
    expect(testState.saveCalls[0]?.body).toBe(exactCodePointDraft);
  });

  it('keeps AI-off research guard non-locking and preserves 44px mobile targets', async () => {
    seedCache({
      contact: makeContact({
        invoices: { openCount: 1, overdueAmount: '0.01', lastInvoiceDate: null, lastPaidDate: null },
      }),
      drafts: [makeDraft()],
      aiOn: false,
    });

    const host = mountHost();
    await host.render(
      <ContactMeetingFacts
        slug="acme"
        targetKind="meeting"
        targetId={MEETING_ID}
        linkedMeetingId={MEETING_ID}
        isRecorder
        canRead
      />,
    );

    // Positive non-zero overdue amount renders warning badge.
    expect(host.container.querySelector('[data-testid="contact-facts-overdue"]')).not.toBeNull();

    // Clicking Dy research while AI is off calls zero RPCs and shows AI-off status.
    const researchBtn = host.container.querySelector('[data-testid="contact-facts-research-btn"]')!;
    expect(researchBtn.className).toContain('min-h-11');
    await act(async () => {
      clickNode(researchBtn);
    });
    expect(testState.researchCalls).toHaveLength(0);
    expect(host.container.querySelector('[data-testid="contact-facts-research-status"]')?.textContent).toContain('AI đang tắt');
  });
});
