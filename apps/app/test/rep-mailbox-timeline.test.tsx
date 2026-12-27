// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for CRM Wave J4 (#13111) RepMailboxTimeline:
// - Verifies replying to an email synced from the second active mailbox preselects that matching connection
//   instead of defaulting to activeConnections[0] (preserving provider thread continuity and sender identity).
// - Verifies fallback to activeConnections[0] when the original connection was disconnected or is null.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RepMailboxTimelineResult } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const CONN_1 = '11111111-1111-4111-8111-111111111111';
const CONN_2 = '22222222-2222-4222-8222-222222222222';
const CONTACT_ID = '33333333-3333-4333-8333-333333333333';
const MSG_2 = '44444444-4444-4444-8444-444444444444';

const timelineFixture: RepMailboxTimelineResult = {
  activeConnections: [
    {
      id: CONN_1,
      provider: 'gmail',
      mailboxEmail: 'rep-primary@example.com',
      defaultVisibility: 'shared_with_crm',
      sandboxMode: true,
    },
    {
      id: CONN_2,
      provider: 'outlook',
      mailboxEmail: 'rep-secondary@example.com',
      defaultVisibility: 'shared_with_crm',
      sandboxMode: true,
    },
  ],
  messages: [
    {
      id: MSG_2,
      connectionId: CONN_2,
      memberId: '55555555-5555-4555-8555-555555555555',
      isOwn: true,
      providerMessageId: 'outlook-msg-2',
      threadId: 'outlook-thread-2',
      contactId: CONTACT_ID,
      dealId: null,
      direction: 'inbound',
      fromEmail: 'buyer@client.example',
      toEmails: ['rep-secondary@example.com'],
      subject: 'Pricing follow-up',
      snippet: 'Please confirm pricing',
      bodyText: 'Please confirm pricing on the secondary mailbox thread.',
      sentAt: '2026-12-26T09:10:00.000Z',
      visibility: 'shared_with_crm',
      deliveryStatus: 'synced',
      sendError: null,
      createdAt: '2026-12-26T09:10:00.000Z',
    },
  ],
  proposals: [],
};

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement: h } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => h('a', { href: to }, children),
    useParams: () => ({ slug: 'acme' }),
  };
});

const sendReplyMock = vi.fn(async () => timelineFixture.messages[0]);

vi.mock('../src/lib/api.ts', () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    queryClient: qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    client: {
      crm: {
        repMailbox: {
          sendReply: sendReplyMock,
          setVisibility: vi.fn(),
          approveProposal: vi.fn(),
          dismissProposal: vi.fn(),
        },
      },
    },
    orpc: {
      crm: {
        repMailbox: {
          key: () => ['crm', 'repMailbox'],
          contactEmails: {
            queryOptions: () => ({
              queryKey: ['crm', 'repMailbox', 'contactEmails', CONTACT_ID],
              queryFn: async () => timelineFixture,
            }),
          },
          dealEmails: {
            queryOptions: () => ({
              queryKey: ['crm', 'repMailbox', 'dealEmails'],
              queryFn: async () => timelineFixture,
            }),
          },
        },
        deals: {
          key: () => ['crm', 'deals'],
        },
      },
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { RepMailboxTimeline, resolveReplyConnectionId } = await import('../src/components/rep-mailbox-timeline.tsx');

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    if (child instanceof FakeDomNode) {
      const hit = findByTestId(child, testId);
      if (hit) return hit;
    }
  }
  return null;
}

describe('RepMailboxTimeline multi-connection reply selection (#13111)', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.teardownScopedDom();
      harness = null;
    }
  });

  it('resolveReplyConnectionId picks the message connection when active and falls back to the first active connection', () => {
    expect(resolveReplyConnectionId(timelineFixture.activeConnections, CONN_2)).toBe(CONN_2);
    expect(resolveReplyConnectionId(timelineFixture.activeConnections, CONN_1)).toBe(CONN_1);
    expect(resolveReplyConnectionId(timelineFixture.activeConnections, '99999999-9999-4999-8999-999999999999')).toBe(
      CONN_1,
    );
    expect(resolveReplyConnectionId(timelineFixture.activeConnections, null)).toBe(CONN_1);
    expect(resolveReplyConnectionId([], CONN_2)).toBe('');
  });

  it('preselects the second active mailbox connection when replying to an email synced from it', async () => {
    setActiveLocale('vi');
    harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    (globalThis.document.body as unknown as FakeDomNode).appendChild(container);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['crm', 'repMailbox', 'contactEmails', CONTACT_ID], timelineFixture);

    const root = createRoot(container as unknown as Element);
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <I18nProvider>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <RepMailboxTimeline
                mode="contact"
                contactId={CONTACT_ID}
                contactEmail="buyer@client.example"
                canEdit
              />
            </IntlProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const replyBtn = findByTestId(container, `rep-mailbox-reply-btn-${MSG_2}`);
    expect(replyBtn).not.toBeNull();

    await act(async () => {
      replyBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const select = findByTestId(container, 'rep-mailbox-reply-connection');
    expect(select).not.toBeNull();
    expect(select!.value).toBe(CONN_2);

    await act(async () => {
      root.unmount();
    });
  });
});
