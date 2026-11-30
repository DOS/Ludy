// SPDX-License-Identifier: AGPL-3.0-only
// The coworker's plain-words note beside the VAT worksheet (#5422): a card only when the answer came back used, nothing at all for every other state (the worksheet is the same with AI off, spent, busy,
// refused or with nothing to say), a note role with a title and a hint that says it states no figure and that a person files the return, both languages, and the screen asks for the note of the period,
// entity, language and the person's own choices as enums.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

let explained: { ai: string; text: string | null } | undefined;
let fetching = false;
const asked: unknown[] = [];
vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    vat: {
      workingExplain: {
        queryOptions: (options: { input: unknown }) => {
          asked.push(options.input);
          return { queryKey: ['vat-working-explain'], queryFn: () => Promise.resolve(null) };
        },
      },
    },
  },
  client: {},
  queryClient: {},
  apiFetch: () => undefined,
  getCurrentOrg: () => null,
  errorMessage: String,
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: explained, isFetching: fetching }),
  useMutation: () => ({ mutate: () => undefined, isPending: false, error: null }),
}));

const { WorkingNote } = await import('../src/routes/vat.tsx');

const render = (node: React.ReactNode, locale: 'vi' | 'en' = 'vi') =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
const note = (locale: 'vi' | 'en' = 'vi', props: Partial<Parameters<typeof WorkingNote>[0]> = {}) =>
  render(<WorkingNote period="2026-Q3" legalEntityId={undefined} ready version={1} deduct="none" carryEdited={false} {...props} />, locale);

const TEXT = 'Chỉ tiêu [22] lấy từ [43] của tờ khai kỳ trước đã được đánh dấu.';

beforeEach(() => {
  explained = undefined;
  fetching = false;
  asked.length = 0;
});

describe('WorkingNote', () => {
  it('shows the note in a note region with its title and hint when the answer came back used', () => {
    explained = { ai: 'used', text: TEXT };
    const html = note();
    expect(html).toContain('data-testid="vat-working-note"');
    expect(html).toContain('role="note"');
    expect(html).toContain('aria-labelledby="vat-working-note-title"');
    expect(html).toContain('id="vat-working-note-title"');
    expect(html).toContain('data-testid="vat-working-note-text"');
    expect(html).toContain(TEXT);
    expect(html).toContain('không nêu con số nào');
    expect(html).not.toContain('aria-busy');
    fetching = true;
    expect(note()).toContain('aria-busy="true"');
  });

  it('is nothing at all while the answer is awaited and for every state without text', () => {
    for (const state of [undefined, { ai: 'off', text: null }, { ai: 'busy', text: null }, { ai: 'budget', text: null }, { ai: 'failed', text: null }, { ai: 'quiet', text: null }, { ai: 'used', text: null }]) {
      explained = state;
      expect(note()).toBe('');
    }
  });

  it('says in both languages that it states no figure and that a person files the return', () => {
    explained = { ai: 'used', text: 'Line [22] comes from the previous period.' };
    expect(note('vi')).toContain('không tự nộp tờ khai hay nộp thuế');
    const html = note('en');
    expect(html).toContain('states no figure');
    expect(html).toContain('does not file returns or pay tax');
    expect(html).toContain('Line [22] comes from the previous period.');
  });

  it('asks for the note of the working\'s period, entity and language and the person\'s own choices', () => {
    note('en', { deduct: 'all', carryEdited: true, legalEntityId: '0192f0aa-1111-7222-8333-944445555777' });
    expect(asked).toEqual([{ period: '2026-Q3', legalEntityId: '0192f0aa-1111-7222-8333-944445555777', deduct: 'all', carryEdited: true, lang: 'en' }]);
  });
});
