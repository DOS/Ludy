// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for ContactMeetingFacts putToNotes truncation notice, full-notes error feedback, and error clearing (#5242).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IntlProvider } from 'use-intl';
import type { MeetingBriefDraftListOutput, MeetingBriefDraftPutToNotesOutput, MeetingFactsContact, MeetingFactsOutput } from '@ludy/kernel-contract';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000099';
const PARTY_ID = '00000000-0000-4000-8000-000000000011';

const contactFixture: MeetingFactsContact = {
  partyId: PARTY_ID,
  contactName: 'Công ty Hoa Mai',
  deals: [],
  latestQuote: null,
  invoices: null,
  messages: [],
};

const factsFixture: MeetingFactsOutput = {
  targetKind: 'meeting',
  targetId: MEETING_ID,
  wordsAllowed: true,
  contacts: [contactFixture],
};

const initialDraftsFixture: MeetingBriefDraftListOutput = {
  drafts: [
    {
      id: '00000000-0000-4000-8000-0000000000aa',
      partyId: PARTY_ID,
      targetKind: 'meeting',
      targetId: MEETING_ID,
      body: 'Ghi chú chuẩn bị trước họp',
      updatedAt: '2026-11-28T10:00:00.000Z',
    },
  ],
};

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  drafts: [] as MeetingBriefDraftListOutput['drafts'],
  putResult: {
    meetingId: '00000000-0000-4000-8000-000000000099',
    partyId: '00000000-0000-4000-8000-000000000011',
    length: 120,
    truncated: false,
  } as MeetingBriefDraftPutToNotesOutput,
  putError: null as unknown,
  putCalls: 0,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    Link: ({ children, to, params: _params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) =>
      h('a', { href: to, ...(rest as object) }, children as never),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'finance', 'meetings'] }) }));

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
                if (route === 'crm.contacts.meetingFacts') return factsFixture;
                if (route === 'meetings.briefDraft.list') return { drafts: testState.drafts };
                return {};
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input?: { body?: string }): Promise<unknown> => {
            const route = path.join('.');
            if (route === 'meetings.briefDraft.putToNotes') {
              testState.putCalls += 1;
              if (testState.putError) throw testState.putError;
              return testState.putResult;
            }
            if (route === 'meetings.briefDraft.save') {
              const saved = {
                ...initialDraftsFixture.drafts[0]!,
                body: input?.body ?? initialDraftsFixture.drafts[0]!.body,
              };
              testState.drafts = [saved];
              return { draft: saved };
            }
            if (route === 'meetings.briefDraft.remove') {
              testState.drafts = [];
              return { removed: true };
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

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 enables input/change tracking on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ContactMeetingFacts } = await import('../src/components/contact-meeting-facts.tsx');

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

describe('ContactMeetingFacts putToNotes truncation and full-notes notices (#5242)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.putCalls = 0;
    testState.putError = null;
    testState.drafts = [...initialDraftsFixture.drafts];
    testState.putResult = { meetingId: MEETING_ID, partyId: PARTY_ID, length: 120, truncated: false };
    testState.queryClient.setQueryData(['crm', 'contacts', 'meetingFacts', { targetKind: 'meeting', targetId: MEETING_ID }], factsFixture);
    testState.queryClient.setQueryData(['meetings', 'briefDraft', 'list', { targetKind: 'meeting', targetId: MEETING_ID }], {
      drafts: testState.drafts,
    });
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mountFacts(locale: 'vi' | 'en'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={testState.queryClient}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <ContactMeetingFacts slug="acme" targetKind="meeting" targetId={MEETING_ID} linkedMeetingId={MEETING_ID} isRecorder canRead />
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
    });
    return container;
  }

  it('shows a distinct localized truncation notice when putToNotes returns truncated: true in vi and en', async () => {
    testState.putResult = { meetingId: MEETING_ID, partyId: PARTY_ID, length: 6000, truncated: true };
    const viRoot = await mountFacts('vi');
    const viBtn = viRoot.querySelector('[data-testid="contact-facts-put-to-notes"]');
    expect(viBtn).not.toBeNull();
    await act(async () => {
      clickNode(viBtn!);
    });
    await waitUntil(() => viRoot.querySelector('[data-testid="contact-facts-truncated-notice"]') !== null, 'vi truncated notice');
    expect(testState.putCalls).toBe(1);
    expect(viRoot.querySelector('[data-testid="contact-facts-truncated-notice"]')?.textContent).toContain('giới hạn độ dài');
    expect(viRoot.querySelector('[data-testid="contact-facts-truncated-notice"]')?.getAttribute('role')).toBe('status');
    expect(viRoot.querySelector('[data-testid="contact-facts-status"]')).toBeNull();

    await domHarness.teardownScopedDom();

    const enRoot = await mountFacts('en');
    const enBtn = enRoot.querySelector('[data-testid="contact-facts-put-to-notes"]');
    expect(enBtn).not.toBeNull();
    await act(async () => {
      clickNode(enBtn!);
    });
    await waitUntil(() => enRoot.querySelector('[data-testid="contact-facts-truncated-notice"]') !== null, 'en truncated notice');
    expect(testState.putCalls).toBe(2);
    expect(enRoot.querySelector('[data-testid="contact-facts-truncated-notice"]')?.textContent).toContain('truncated');
    expect(enRoot.querySelector('[data-testid="contact-facts-status"]')).toBeNull();
  });

  it('shows localized BRIEF_DRAFT_NOTES_FULL error in vi and en, and clears stale errors on textarea edit or cross-mutation', async () => {
    const root = await mountFacts('vi');
    const putBtn = root.querySelector('[data-testid="contact-facts-put-to-notes"]');
    expect(putBtn).not.toBeNull();
    await act(async () => {
      clickNode(putBtn!);
    });
    await waitUntil(() => root.querySelector('[data-testid="contact-facts-status"]') !== null, 'added status');
    expect(root.querySelector('[data-testid="contact-facts-status"]')?.textContent).toContain('Đã chép bản nháp');
    expect(root.querySelector('[data-testid="contact-facts-truncated-notice"]')).toBeNull();

    // Empty message exercises vi catalog fallback for BRIEF_DRAFT_NOTES_FULL (non-empty vi server messages pass through verbatim).
    testState.putError = Object.assign(new Error(''), { code: 'BRIEF_DRAFT_NOTES_FULL', status: 422 });
    await act(async () => {
      clickNode(putBtn!);
    });
    await waitUntil(() => root.querySelector('[role="alert"]') !== null, 'vi full notes alert');
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Ghi chú cuộc họp đã đầy');
    expect(root.querySelector('[data-testid="contact-facts-status"]')).toBeNull();

    // Editing the draft textarea clears the stale putToNotes error.
    const textarea = root.querySelector('[data-testid="contact-facts-draft-input"]');
    expect(textarea).not.toBeNull();
    await act(async () => {
      typeTextarea(textarea!, 'Bản nháp ngắn hơn');
    });
    await waitUntil(() => root.querySelector('[role="alert"]') === null, 'alert cleared on textarea edit');

    // Trigger error again, then run another draft mutation (removeDraft) and verify the stale error does not linger beside draftRemoved.
    await act(async () => {
      clickNode(putBtn!);
    });
    await waitUntil(() => root.querySelector('[role="alert"]') !== null, 'vi full notes alert before remove');
    const removeBtn = root.querySelector('[data-testid="contact-facts-remove-draft"]');
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      clickNode(removeBtn!);
    });
    await waitUntil(() => root.querySelector('[data-testid="contact-facts-status"]') !== null, 'draft removed status');
    expect(root.querySelector('[data-testid="contact-facts-status"]')?.textContent).toContain('Đã xóa bản nháp riêng tư.');
    expect(root.querySelector('[role="alert"]')).toBeNull();

    await domHarness.teardownScopedDom();

    // English locale: even with a server message attached, describeError prefers the en catalog string for BRIEF_DRAFT_NOTES_FULL.
    testState.drafts = [...initialDraftsFixture.drafts];
    testState.queryClient.setQueryData(['meetings', 'briefDraft', 'list', { targetKind: 'meeting', targetId: MEETING_ID }], {
      drafts: testState.drafts,
    });
    testState.putError = Object.assign(new Error('Ghi chú đầy'), { code: 'BRIEF_DRAFT_NOTES_FULL', status: 422 });
    const enRoot = await mountFacts('en');
    const enPutBtn = enRoot.querySelector('[data-testid="contact-facts-put-to-notes"]');
    expect(enPutBtn).not.toBeNull();
    await act(async () => {
      clickNode(enPutBtn!);
    });
    await waitUntil(() => enRoot.querySelector('[role="alert"]') !== null, 'en full notes alert');
    expect(enRoot.querySelector('[role="alert"]')?.textContent).toContain('Meeting notes are full');
  });
});
