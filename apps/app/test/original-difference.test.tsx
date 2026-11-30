// SPDX-License-Identifier: AGPL-3.0-only
// The card of what an original says differently from the posted invoice (#2376), rendered on the server from the answer of `originals.explain`: the
// currency, totals and lines that differ in fixed copy, the coworker's words marked as written in words with no figure, and nothing at all when no
// original needs a look or the answer holds nothing to show.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { OriginalExplain } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: { originals: { explain: { queryOptions: ({ input }: { input: unknown }) => ({ queryKey: ['originals.explain', input], queryFn: async () => null }) } } },
}));

const { OriginalDifference } = await import('../src/components/original-difference.tsx');

const PROPOSAL = '00000000-0000-4000-8000-0000000000bb';
const FILE = '00000000-0000-4000-8000-0000000000aa';
const ANSWER: OriginalExplain = {
  ai: 'used',
  note: 'Hóa đơn gốc đọc tổng tiền thấp hơn hóa đơn trong sổ.',
  originals: [
    {
      fileId: FILE,
      filename: 'hd-1234.xml',
      receivedAt: '2026-11-02T08:00:00.000Z',
      differs: true,
      signature: { status: 'unverified', reason: null },
      difference: {
        currency: null,
        currencyCode: 'VND',
        fields: [{ field: 'total', posted: '2090000', read: '1980000', delta: '-110000' }],
        linesComparison: 'same_count',
        lineCounts: null,
        lines: [{ lineNo: 3, posted: '-100000', read: '-200000', delta: '-100000' }],
      },
    },
  ],
};

function card(originals: Array<{ differs: boolean; signature: { status: 'verified' | 'unverified' | 'not_applicable'; reason: string | null } | null }>, answer: OriginalExplain | null, locale: 'en' | 'vi' = 'en'): string {
  const client = new QueryClient();
  if (answer) client.setQueryData(['originals.explain', { proposalId: PROPOSAL, lang: locale }], answer);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <OriginalDifference proposalId={PROPOSAL} originals={originals} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const DIFFERING = [{ differs: true, signature: { status: 'unverified' as const, reason: null } }];

describe('the original difference card', () => {
  it('renders nothing when every original matches and is verified, though an answer is there', () => {
    expect(card([{ differs: false, signature: { status: 'verified', reason: null } }], ANSWER)).toBe('');
  });

  it('renders nothing before the answer comes', () => {
    expect(card(DIFFERING, null)).toBe('');
  });

  it('shows the totals and lines that differ in fixed copy and the coworker words marked as written in words', () => {
    const html = card(DIFFERING, ANSWER);
    expect(html).toContain('data-testid="original-difference-card"');
    expect(html).toContain('hd-1234.xml');
    expect(html).toContain('data-testid="original-difference-fields"');
    expect(html).toContain('Total');
    expect(html).toContain('data-testid="original-difference-lines"');
    expect(html).toContain('Line 3');
    expect(html).toContain('data-testid="original-difference-note-text"');
    expect(html).toContain('Hóa đơn gốc đọc tổng tiền thấp hơn hóa đơn trong sổ.');
  });

  it('shows the figures with no coworker words when the model is off', () => {
    const html = card(DIFFERING, { ...ANSWER, ai: 'off', note: '' });
    expect(html).toContain('data-testid="original-difference-fields"');
    expect(html).not.toContain('original-difference-note');
  });

  it('says the lines do not line up with their counts, and a different currency, and is in Vietnamese on request', () => {
    const first = ANSWER.originals[0] as OriginalExplain['originals'][number];
    const count = card(DIFFERING, { ...ANSWER, note: '', originals: [{ ...first, difference: { currency: null, currencyCode: 'VND', fields: [], linesComparison: 'count', lineCounts: { posted: 3, read: 4 }, lines: [] } }] });
    expect(count).toContain('data-testid="original-difference-line-count"');
    const currency = card(DIFFERING, { ...ANSWER, note: '', originals: [{ ...first, difference: { currency: { posted: 'VND', read: 'USD' }, currencyCode: 'VND', fields: [], linesComparison: 'not_compared', lineCounts: null, lines: [] } }] }, 'vi');
    expect(currency).toContain('data-testid="original-difference-currency"');
    expect(currency).toContain('Loại tiền khác nhau');
  });

  it('names an original whose figures match but whose signature is not verified, with its signature state and that the figures match, not only the note', () => {
    const first = ANSWER.originals[0] as OriginalExplain['originals'][number];
    const html = card(DIFFERING, { ...ANSWER, originals: [{ ...first, differs: false, difference: { currency: null, currencyCode: 'VND', fields: [], linesComparison: 'same_count', lineCounts: null, lines: [] } }] });
    expect(html).toContain('hd-1234.xml');
    expect(html).toContain('data-testid="original-difference-signature"');
    expect(html).toContain('data-testid="original-difference-matches"');
    expect(html).not.toContain('original-difference-fields');
    // One that cannot be compared still names its file and its signature.
    const unread = card(DIFFERING, { ...ANSWER, note: '', originals: [{ ...first, differs: false, difference: null }] });
    expect(unread).toContain('hd-1234.xml');
    expect(unread).toContain('data-testid="original-difference-signature"');
    expect(unread).not.toContain('original-difference-matches');
    expect(unread).not.toContain('original-difference-uncompared');
    // One flagged as differing whose reading cannot be compared says so, rather than showing a name alone.
    const flagged = card(DIFFERING, { ...ANSWER, note: '', originals: [{ ...first, differs: true, difference: null }] });
    expect(flagged).toContain('data-testid="original-difference-uncompared"');
    // Equal counts with other line numbers do not read "3 in the books, 3 in the original".
    const renumbered = card(DIFFERING, { ...ANSWER, note: '', originals: [{ ...first, difference: { currency: null, currencyCode: 'VND', fields: [], linesComparison: 'count', lineCounts: { posted: 3, read: 3 }, lines: [] } }] });
    expect(renumbered).toContain('data-testid="original-difference-line-count"');
    expect(renumbered).toContain('The line numbers do not match');
    expect(renumbered).not.toContain('3 in the books');
  });
});
