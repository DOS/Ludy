// SPDX-License-Identifier: AGPL-3.0-only
// The card of what a person may do about an original that differs from its posted invoice or is not verified (#2376 B2), rendered on the server from the answer of `originals.remedy`: the reversal
// form while the posting stands (for those who may ask), the waiting reversal, the fixed words for a locked period and for a posting with no entry, and the re-read once the document is voided.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { InboxOriginal, OriginalRemedy } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children?: unknown }) => <a>{children as never}</a> }));
vi.mock('../src/lib/api.ts', () => ({
  queryClient: { invalidateQueries: async () => undefined },
  orpc: {
    originals: { remedy: { queryOptions: ({ input }: { input: unknown }) => ({ queryKey: ['originals.remedy', input], queryFn: async () => null }) } },
    inbox: { request: { mutationOptions: () => ({ mutationFn: async () => ({ proposalId: 'x' }) }) } },
    files: { reextract: { mutationOptions: () => ({ mutationFn: async () => ({ fileId: 'x', version: 2 }) }) } },
  },
}));

const { OriginalRemedy: Card } = await import('../src/components/original-remedy.tsx');

const PROPOSAL = '00000000-0000-4000-8000-0000000000bb';
const ENTRY = '00000000-0000-4000-8000-0000000000cc';
const FILE = '00000000-0000-4000-8000-0000000000aa';
const DIFFERING = [{ differs: true, signature: { status: 'unverified' as const, reason: null } }];

function card(answer: OriginalRemedy | null, role: string | null = 'owner', originals: ReadonlyArray<Pick<InboxOriginal, 'differs' | 'signature'>> = DIFFERING, locale: 'en' | 'vi' = 'en'): string {
  const client = new QueryClient();
  if (answer) client.setQueryData(['originals.remedy', { proposalId: PROPOSAL }], answer);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <Card proposalId={PROPOSAL} slug="acme" role={role} originals={originals} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('the original remedy card', () => {
  it('renders nothing when no original needs a look or before the answer comes', () => {
    expect(card({ state: 'cannot' }, 'owner', [{ differs: false, signature: { status: 'verified', reason: null } }])).toBe('');
    expect(card(null)).toBe('');
  });

  it('offers the reversal form to a member who may ask, with the reason filled in', () => {
    const html = card({ state: 'can_reverse', entryId: ENTRY, entryDate: '2026-09-15' });
    expect(html).toContain('data-testid="original-remedy-card"');
    expect(html).toContain('data-testid="original-remedy-form"');
    expect(html).toContain('The XML original differs from the posted document');
  });

  it('shows no form to a viewer, only that a member may ask', () => {
    const html = card({ state: 'can_reverse', entryId: ENTRY, entryDate: '2026-09-15' }, 'viewer');
    expect(html).not.toContain('original-remedy-form');
    expect(html).toContain('Only an owner, an admin or a member can ask for the reversal');
  });

  it('says a reversal waits for approval, and says so in fixed words for a locked period, a filed VAT return and a posting with no entry', () => {
    expect(card({ state: 'reversal_pending', reversalProposalId: ENTRY })).toContain('data-testid="original-remedy-pending"');
    const locked = card({ state: 'locked', lockedThrough: '2026-09-30' });
    expect(locked).toContain('data-testid="original-remedy-locked"');
    expect(locked).toContain('The accountant decides how to correct it');
    expect(locked).not.toContain('original-remedy-form');
    const declared = card({ state: 'declared', period: '2026-Q3' });
    expect(declared).toContain('data-testid="original-remedy-declared"');
    expect(declared).toContain('2026-Q3');
    expect(declared).toContain('a supplementary declaration included');
    expect(declared).not.toContain('original-remedy-form');
    const cannot = card({ state: 'cannot' }, 'owner', DIFFERING, 'vi');
    expect(cannot).toContain('data-testid="original-remedy-cannot"');
    expect(cannot).toContain('Kế toán quyết định cách sửa');
  });

  it('offers the re-read of each original once the document is voided, and links the proposal a re-read made', () => {
    const html = card({
      state: 'voided',
      originals: [
        { fileId: FILE, filename: 'hd-1.xml', rereadProposalId: null },
        { fileId: ENTRY, filename: 'hd-2.xml', rereadProposalId: PROPOSAL },
      ],
    });
    expect(html).toContain('Read the original again');
    expect(html).toContain('A proposal was made from this original');
    expect(html.match(/data-testid="original-remedy-reread"/g)).toHaveLength(2);
    // A viewer sees the files and the made proposal, but no button.
    expect(card({ state: 'voided', originals: [{ fileId: FILE, filename: 'hd-1.xml', rereadProposalId: null }] }, 'viewer')).not.toContain('Read the original again');
  });
});
