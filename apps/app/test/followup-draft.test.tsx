// SPDX-License-Identifier: AGPL-3.0-only
// The sales coworker's follow-up draft on the deals screen (#3101), rendered on the server: the button names the coworker (never "assistant"), nothing is asked until the person presses it,
// the draft reaches only a box the person edits (a copy, the mail program or the reply box: no "send" here), every state the server can answer has a sentence in both languages, and the
// mail program's draft carries the contact's address, the subject and the edited text without letting a character of the text end the link.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CRM_FOLLOWUP_LINK_SLOT, CRM_FOLLOWUP_REASONS, CRM_FOLLOWUP_STATES } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const draft = vi.fn();
const createLink = vi.fn();
const invalidateQueries = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (e: unknown) => String(e),
  client: {
    crm: {
      nextSteps: { draft: (...args: unknown[]) => draft(...args) },
      quotes: { createLink: (...args: unknown[]) => createLink(...args) },
    },
  },
  orpc: { crm: { nextSteps: { list: { queryOptions: () => ({ queryKey: ['x'], queryFn: async () => ({ items: [] }) }) } }, quotes: { key: () => ['q'] }, deals: { list: { key: () => ['d'] }, timeline: { key: () => ['dt'] } } } },
  queryClient: { invalidateQueries: (...args: unknown[]) => invalidateQueries(...args) },
}));

const { FollowupDraftAction, linkText, mailtoOf } = await import('../src/components/followup-draft.tsx');

const render = (locale: 'vi' | 'en') => {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>
        <FollowupDraftAction stepId="0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f70" dealTitle="Đơn bánh Tết" />
      </I18nProvider>
    </QueryClientProvider>,
  );
};

describe('the follow-up draft button', () => {
  it('names the coworker, asks nothing before it is pressed and shows no draft', () => {
    const html = render('vi');
    expect(html).toContain('data-testid="followup-ask"');
    expect(html).toMatch(/Nhờ [^<]+ soạn tin nhắc/);
    expect(html).not.toContain('{sales}');
    expect(html).not.toContain('data-testid="followup-draft"');
    expect(html).not.toContain('data-testid="followup-text"');
    expect(draft).not.toHaveBeenCalled();
  });

  it('is labelled with the deal for a screen reader, in both languages', () => {
    expect(render('vi')).toContain('aria-label="Nhờ ');
    expect(render('vi')).toContain('Đơn bánh Tết');
    expect(render('en')).toMatch(/aria-label="Ask [^"]+ to write a reminder: deal /);
  });
});

describe('the mail program\'s draft', () => {
  it('has the address, the subject and the edited text, each encoded so that nothing ends the link early', () => {
    const link = mailtoOf({ email: 'hoamai@khach.test', subject: 'Về báo giá số BG-2026-0042' }, 'Chào chị,\nTổng 19.800.000 đồng & phí?\nXem https://app.example.test/-/quote#abc');
    expect(link.startsWith('mailto:hoamai@khach.test?subject=')).toBe(true);
    expect(link).toContain('body=Ch%C3%A0o%20ch%E1%BB%8B%2C%0AT%E1%BB%95ng%2019.800.000');
    expect(link).toContain('%26%20ph%C3%AD%3F');
    expect(new URL(link).searchParams.get('subject')).toBe('Về báo giá số BG-2026-0042');
    expect(new URL(link).searchParams.get('body')).toBe('Chào chị,\nTổng 19.800.000 đồng & phí?\nXem https://app.example.test/-/quote#abc');
  });

  it('has no address when the contact has none, and keeps the subject and the text', () => {
    const link = mailtoOf({ email: null, subject: 'Hỏi thăm' }, 'Chào chị');
    expect(link.startsWith('mailto:?subject=')).toBe(true);
    expect(new URL(link).searchParams.get('body')).toBe('Chào chị');
  });
});

describe('the copy', () => {
  for (const locale of ['vi', 'en'] as const) {
    it(`has a sentence for every state and every reason the server answers, in ${locale}, with no leftover placeholder and no "assistant"`, () => {
      const copy = (catalog(locale) as unknown as { deals: { nextSteps: { followup: { state: Record<string, string>; reason: Record<string, string> } } } }).deals.nextSteps.followup;
      expect(Object.keys(copy.state).sort()).toEqual([...CRM_FOLLOWUP_STATES].sort());
      expect(Object.keys(copy.reason)).toHaveLength(CRM_FOLLOWUP_REASONS.length);
      const all = JSON.stringify(copy);
      expect(all).not.toContain('{sales}');
      expect(all).not.toMatch(/assistant|trợ lý/i);
      expect(all).not.toMatch(/[\u2013\u2014]/);
    });
  }

  it('tells the person, in both languages, that the place of the quote link becomes a link only when the text is used (#3114)', () => {
    const vi = (catalog('vi') as unknown as { deals: { nextSteps: { followup: Record<string, unknown> } } }).deals.nextSteps.followup;
    const en = (catalog('en') as unknown as { deals: { nextSteps: { followup: Record<string, unknown> } } }).deals.nextSteps.followup;
    expect(vi.linkLater).toContain(CRM_FOLLOWUP_LINK_SLOT);
    expect(en.linkLater).toContain(CRM_FOLLOWUP_LINK_SLOT);
  });
});

describe('making the quote link only when the text is used (#3114)', () => {
  const quoteId = '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f71';
  const sample = `Chào Công ty Hoa Mai,\n\nXem báo giá: ${CRM_FOLLOWUP_LINK_SLOT}\n\nCảm ơn anh/chị.`;

  beforeEach(() => {
    createLink.mockReset();
    invalidateQueries.mockClear();
    vi.stubGlobal('window', { location: { origin: 'https://app.example.test' } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('creates one live link on first use, refreshes quote queries, and does not create a second link on reuse', async () => {
    createLink.mockResolvedValueOnce({ path: '/-/quote#tok_live_1' });
    const first = await linkText({ hasLink: true, quoteId }, sample);
    expect(createLink).toHaveBeenCalledTimes(1);
    expect(createLink).toHaveBeenCalledWith({ quoteId });
    expect(invalidateQueries).toHaveBeenCalled();
    expect(first).toEqual({
      text: 'Chào Công ty Hoa Mai,\n\nXem báo giá: https://app.example.test/-/quote#tok_live_1\n\nCảm ơn anh/chị.',
      linked: true,
    });

    const again = await linkText({ hasLink: true, quoteId }, first.text);
    expect(createLink).toHaveBeenCalledTimes(1);
    expect(again).toEqual({ text: first.text, linked: null });
  });

  it('creates no link when the draft has no quote link or the person edited the placeholder away', async () => {
    expect(await linkText({ hasLink: false, quoteId: null }, 'Chào chị')).toEqual({ text: 'Chào chị', linked: null });
    expect(await linkText({ hasLink: true, quoteId }, 'Chào chị, không kèm liên kết.')).toEqual({
      text: 'Chào chị, không kèm liên kết.',
      linked: null,
    });
    expect(createLink).not.toHaveBeenCalled();
  });

  it('strips the placeholder cleanly when the quote hit its link limit or expired, and rethrows other errors', async () => {
    for (const code of ['QUOTE_LINK_LIMIT', 'QUOTE_LINK_EXPIRED']) {
      createLink.mockRejectedValueOnce({ code });
      const res = await linkText({ hasLink: true, quoteId }, sample);
      expect(res.linked).toBe(false);
      expect(res.text).not.toContain(CRM_FOLLOWUP_LINK_SLOT);
      expect(res.text).not.toContain('Xem báo giá:');
      expect(res.text).toContain('Chào Công ty Hoa Mai,');
    }

    createLink.mockRejectedValueOnce(new Error('network down'));
    await expect(linkText({ hasLink: true, quoteId }, sample)).rejects.toThrow('network down');
  });
});
