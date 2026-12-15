// SPDX-License-Identifier: AGPL-3.0-only
// "What to do first" on the Open actions tab (#8899): one button that stays when AI is off, with a polite live region for the answer and a phone-size target; the panel shows up to five picks with the row's own facts,
// Vy's one-line reason when Vy picked, a link to the meeting, and says whether the order is Vy's or the code's and why. Rendered on the server from the query cache.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { OPEN_FOCUS_PICKS_MAX, OPEN_FOCUS_WHY, type OpenFocusAnswer, type OpenFocusPick } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});
vi.mock('../src/i18n/provider.tsx', () => ({ useFormat: () => ({ date: (v: string) => `date:${v.slice(0, 10)}`, aiAmount: (v: string) => `$${v}`, number: (v: number | bigint | string) => String(v), money: (v: string) => `vnd:${v}` }) }));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const { MeetingOpenFocus, OpenFocusResult } = await import('../src/components/meeting-open-focus.tsx');

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const pick = (n: number, over: Partial<OpenFocusPick> = {}): OpenFocusPick => ({
  id: id(n),
  meetingId: id(900 + n),
  meetingTitle: `Họp số ${n}`,
  heldAt: '2026-12-01T02:00:00.000Z',
  title: `Việc số ${n}`,
  whenDate: null,
  overdue: false,
  assigned: true,
  reason: null,
  ...over,
});
const answer = (over: Partial<OpenFocusAnswer> = {}): OpenFocusAnswer => ({
  by: 'vy',
  why: null,
  picks: [
    pick(1, { whenDate: '2026-12-10', overdue: true, assigned: false, reason: 'Quá hạn, chưa giao cho ai.' }),
    pick(2, { whenDate: '2026-12-18', reason: 'Hạn trong tuần này.' }),
  ],
  rows: 12,
  offered: 12,
  more: false,
  dropped: 0,
  ...over,
});

function render(node: ReactNode, locale: 'en' | 'vi' = 'en') {
  client.current.clear();
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}
const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

describe('MeetingOpenFocus', () => {
  it('has one labelled button, at least 44 px on a phone, that controls a polite live region that is there from the start', () => {
    const html = render(<MeetingOpenFocus slug="acme" ask={{}} />);
    expect(html.match(/data-testid="open-focus-run"/g)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*type="button"/);
    expect(html).toContain('max-md:min-h-11');
    const controls = /data-testid="open-focus-run"[^>]*aria-controls="([^"]+)"|aria-controls="([^"]+)"[^>]*data-testid="open-focus-run"/.exec(html);
    const panelId = controls?.[1] ?? controls?.[2];
    expect(panelId).toBeTruthy();
    // The live region is the element that carries that id (found by its tag text, no pattern built from the id).
    const region = (html.match(/<div[^>]*>/g) ?? []).find((tag) => tag.includes(`id="${panelId as string}"`));
    expect(region).toContain('aria-live="polite"');
    // Nothing is shown before the click.
    expect(html).not.toContain('data-testid="open-focus-panel"');
    expect(text(html)).toContain(catalog('en').meetings.openFocus.submit);
    expect(text(render(<MeetingOpenFocus slug="acme" ask={{}} />, 'vi'))).toContain(catalog('vi').meetings.openFocus.submit);
  });

  it('names the coworker through the placeholder, never a literal name, and keeps the same keys in both languages', () => {
    expect(en.meetings.openFocus.submit).toContain('{gm}');
    expect(viMessages.meetings.openFocus.submit).toContain('{gm}');
    expect(Object.keys(viMessages.meetings.openFocus).sort()).toEqual(Object.keys(en.meetings.openFocus).sort());
    expect(Object.keys(viMessages.meetings.openFocus.why).sort()).toEqual(Object.keys(en.meetings.openFocus.why).sort());
    // A reason for every way the code order can stand in for Vy.
    expect(Object.keys(en.meetings.openFocus.why).sort()).toEqual([...OPEN_FOCUS_WHY].sort());
    expect(Object.keys(viMessages.commands.meetings.open_focus).sort()).toEqual(Object.keys(en.commands.meetings.open_focus).sort());
  });
});

describe('OpenFocusResult', () => {
  const show = (a: OpenFocusAnswer, locale: 'en' | 'vi' = 'en') => render(<OpenFocusResult slug="acme" answer={a} />, locale);

  it('shows Vy\'s picks in order with the row\'s facts, the one-line reason and a link to the meeting, and says they are Vy\'s', () => {
    const html = show(answer());
    expect(html).toContain('data-testid="open-focus-panel"');
    expect(html).toContain('data-by="vy"');
    expect(html.match(/data-testid="open-focus-pick"/g)).toHaveLength(2);
    const t = text(html);
    expect(t).toContain(catalog('en').meetings.openFocus.byVy);
    expect(t).toContain('1. Việc số 1');
    expect(t).toContain('2. Việc số 2');
    expect(t.indexOf('Việc số 1')).toBeLessThan(t.indexOf('Việc số 2'));
    expect(t).toContain('Quá hạn, chưa giao cho ai.');
    expect(t).toContain('Hạn trong tuần này.');
    expect(t).toContain('Due: date:2026-12-10');
    expect(t).toContain('Open meeting: Họp số 1');
    expect(html).toContain(`href="/acme/meetings/${id(901)}"`);
    expect(html).toContain(`href="/acme/meetings/${id(902)}"`);
    // Overdue and unassigned are said on the row that is, and only there.
    expect(html.match(/data-testid="open-focus-overdue"/g)).toHaveLength(1);
    expect(html.match(/data-testid="open-focus-unassigned"/g)).toHaveLength(1);
    expect(html.match(/data-testid="open-focus-reason"/g)).toHaveLength(2);
    // Vy's own picks carry no note about the code order.
    expect(html).not.toContain('data-testid="open-focus-rules"');
    expect(text(html)).toContain(en.meetings.openFocus.private);
  });

  it('says the order is the code\'s, with the reason, and shows no reason line when Vy made no pick', () => {
    for (const why of OPEN_FOCUS_WHY) {
      const html = show(answer({ by: 'rules', why, picks: [pick(1, { whenDate: '2026-12-10', overdue: true }), pick(2)] }));
      expect(html).toContain('data-by="rules"');
      const t = text(html);
      expect(t).toContain(catalog('en').meetings.openFocus.byRules);
      expect(t).toContain(catalog('en').meetings.openFocus.rulesHint);
      expect(t).toContain(catalog('en').meetings.openFocus.why[why]);
      expect(html).not.toContain('data-testid="open-focus-reason"');
    }
    // A list with nothing to say about why (nothing was offered to Vy) still says it is the code's order.
    const plain = show(answer({ by: 'rules', why: null, picks: [pick(1)] }));
    expect(text(plain)).toContain(catalog('en').meetings.openFocus.rulesHint);
  });

  it('reads in Vietnamese too', () => {
    const t = text(show(answer({ by: 'rules', why: 'off', picks: [pick(1, { overdue: true, whenDate: '2026-12-10' })] }), 'vi'));
    expect(t).toContain(catalog('vi').meetings.openFocus.byRules);
    expect(t).toContain(catalog('vi').meetings.openFocus.why.off);
    expect(t).toContain('Quá hạn');
    expect(t).toContain('Hạn: date:2026-12-10');
  });

  it('says there is nothing to pick from when there is no pick', () => {
    const html = show(answer({ by: 'rules', why: null, picks: [], rows: 0, offered: 0 }));
    expect(html).toContain('data-testid="open-focus-none"');
    expect(html).not.toContain('data-testid="open-focus-pick"');
  });

  it('never shows more than the five picks the answer is bounded to', () => {
    expect(OPEN_FOCUS_PICKS_MAX).toBe(5);
    const html = show(answer({ picks: [1, 2, 3, 4, 5].map((n) => pick(n)) }));
    expect(html.match(/data-testid="open-focus-pick"/g)).toHaveLength(5);
  });

  it('says what was left out: rows past the first ones, rows with a contact detail, picks that failed the checks', () => {
    const quiet = show(answer());
    for (const testId of ['open-focus-more', 'open-focus-contact', 'open-focus-dropped']) expect(quiet).not.toContain(`data-testid="${testId}"`);
    const html = show(answer({ rows: 50, offered: 47, more: true, dropped: 2 }));
    expect(html).toContain('data-testid="open-focus-more"');
    expect(html).toContain('data-testid="open-focus-contact"');
    expect(html).toContain('data-testid="open-focus-dropped"');
    const t = text(html);
    expect(t).toContain('Only the first 50 items of the list were considered.');
    expect(t).toContain('3 items with contact details were not sent to');
    expect(t).toContain('2 suggestions from');
  });

  it('writes a title or a reason as text and never as markup', () => {
    const html = show(answer({ picks: [pick(1, { title: '<img src=x onerror=alert(1)>', reason: '<script>alert(1)</script>' })] }));
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;img');
  });
});
