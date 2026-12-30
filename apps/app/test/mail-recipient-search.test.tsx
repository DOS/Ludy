// SPDX-License-Identifier: AGPL-3.0-only
// The recipient search of the mail composer over the whole CRM (#14002): one bounded read per pause in typing, only for
// contacts with an email, and none when the first page already holds every contact.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { zContactList } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const reads = vi.hoisted(() => [] as unknown[]);

vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    crm: {
      contacts: {
        list: {
          queryOptions: ({ input }: { input: unknown }) => ({
            queryKey: ['crm', 'contacts', 'list', input],
            queryFn: async () => {
              reads.push(input);
              return {
                items: [
                  { email: 'xa@example.com', name: 'Khách Xa' },
                  { email: null, name: 'Không Email' },
                ],
                next: null,
              };
            },
          }),
        },
      },
    },
  },
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MailRecipientSearchProvider } = await import('../src/components/mail/mail-recipient-search.tsx');
const { useMailRecipientSearch } = await import('../src/components/mail/mail-recipient-search-context.ts');

let current: ReturnType<typeof useMailRecipientSearch>;
function Probe() {
  current = useMailRecipientSearch();
  return null;
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 350));
  });

describe('mail recipient search (#14002)', () => {
  const harness = createScopedDomHarness();

  afterEach(async () => {
    await harness.teardownScopedDom();
    reads.length = 0;
  });

  async function mount(enabled: boolean) {
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <MailRecipientSearchProvider enabled={enabled}>
            <Probe />
          </MailRecipientSearchProvider>
        </QueryClientProvider>,
      );
    });
  }

  it('reads once per pause, only contacts with an email, and offers what it found', async () => {
    await mount(true);
    await act(async () => current.onTokenChange('kh'));
    await act(async () => current.onTokenChange('khach xa'));
    await settle();

    expect(reads).toHaveLength(1);
    expect(zContactList.parse(reads[0])).toEqual({
      filters: {
        v: 1,
        all: [
          { field: 'has_email', op: 'is', value: true },
          { field: 'search', op: 'contains', value: 'khach xa' },
        ],
      },
      limit: 50,
    });
    expect(current.found).toEqual([{ email: 'xa@example.com', name: 'Khách Xa', source: 'crm' }]);
  });

  it('reads nothing when the first page holds every contact, or for a value the server refuses', async () => {
    await mount(false);
    await act(async () => current.onTokenChange('khach'));
    await settle();
    expect(reads).toEqual([]);
    expect(current.found).toEqual([]);
    await harness.teardownScopedDom();

    await mount(true);
    await act(async () => current.onTokenChange('a'.repeat(101)));
    await settle();
    expect(reads).toEqual([]);
  });
});
