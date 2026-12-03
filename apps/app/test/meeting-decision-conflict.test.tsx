// SPDX-License-Identifier: AGPL-3.0-only
// "Quyết định có thể mâu thuẫn" beside the publish button (#6097), rendered on the server with no network: with no status answer (AI off, not the recorder) there is no card and no word about it; the answer shows
// both lines as plain text (markup in a line stays text), the date and a link to the earlier meeting only where the page knows its organization, one line of why, "dropped", and the fixed words of a failure, in
// Vietnamese and English. The card never blocks the publish: it has no publish control and nothing is saved.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { DecisionConflictAnswer } from '@ludy/kernel-contract';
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

const { MeetingDecisionConflict, DecisionConflictResult, decisionConflictRunCodeOf, decisionConflictNoneKey } = await import('../src/components/meeting-decision-conflict.tsx');

const wrap = (node: React.ReactNode, locale: 'en' | 'vi' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
const gate = (enabled: boolean | null, isRecorder: boolean, locale: 'en' | 'vi' = 'vi') => {
  client.current.clear();
  if (enabled !== null) client.current.setQueryData(['meetings', 'decisionConflict', 'status'], { meetingId: 'm1', enabled, reason: enabled ? null : 'off' });
  return wrap(<MeetingDecisionConflict meetingId="m1" isRecorder={isRecorder} slug="cty-a" />, locale);
};
const M1 = '11111111-1111-4111-8111-111111111111';
const ANSWER: DecisionConflictAnswer = {
  state: 'listed',
  errorCode: null,
  conflicts: [{ draft: 'Giá sỉ từ 100 cái. <script>x</script>', earlier: 'Giá sỉ từ 50 cái.', earlierMeetingId: M1, earlierHeldOn: '2026-11-20', why: 'Giá sỉ đổi từ 50 cái lên 100 cái.' }],
  dropped: 2,
};
const result = (answer: DecisionConflictAnswer, slug: string | undefined, locale: 'en' | 'vi' = 'vi') => wrap(<DecisionConflictResult answer={answer} slug={slug} onDismiss={() => undefined} />, locale);

describe('the card', () => {
  it('is not in the page, and says nothing, without a status answer, with AI off, or for a person who is not the recorder', () => {
    expect(gate(null, true)).toBe('');
    expect(gate(false, true)).toBe('');
    expect(gate(true, false)).toBe('');
  });

  it('shows the title, the button and one live region for the recorder when Vy may work, in both languages, and no publish control', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = gate(true, true, locale);
      expect(html).toContain('data-testid="decision-conflict"');
      expect(html).toContain('data-testid="decision-conflict-run"');
      expect(html).toContain('role="status"');
      // The card has the one run button and no publish control of its own (its text says "before publishing").
      expect(html.match(/<button/g)).toHaveLength(1);
    }
    expect(gate(true, true, 'vi')).toContain('Quyết định có thể mâu thuẫn');
    expect(gate(true, true, 'en')).toContain('Decisions that may conflict');
  });
});

describe('the answer', () => {
  it('shows both lines as written, as plain text, with the date, a link to the earlier meeting only when the organization is known, the why and the dropped count', () => {
    const html = result(ANSWER, 'cty-a', 'en');
    expect(html).toContain('data-testid="decision-conflict-line"');
    expect(html).toContain('Giá sỉ từ 50 cái.');
    expect(html).toContain('2026-11-20');
    // Markup in a line stays text.
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain(`href="/o/cty-a/meetings/${M1}"`);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('Giá sỉ đổi từ 50 cái lên 100 cái.');
    expect(html).toContain('2 of Vy');
    expect(html).toContain('data-testid="decision-conflict-dismiss"');
    expect(result(ANSWER, undefined, 'en')).not.toContain('decision-conflict-open');
    expect(result(ANSWER, 'cty-a', 'vi')).toContain('Trước đó (2026-11-20):');
  });

  it('shows nothing for "none" (the live region says it), and the fixed words of a failure with the way on: you can still publish', () => {
    expect(result({ state: 'none', errorCode: null, conflicts: [], dropped: 0 }, 'cty-a')).toBe('');
    const failed = result({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED', conflicts: [], dropped: 0 }, 'cty-a', 'en');
    expect(failed).toContain('data-testid="decision-conflict-failed"');
    expect(failed).toContain('The AI budget for this period is used up.');
    expect(result({ state: 'failed', errorCode: 'SOMETHING_ELSE', conflicts: [], dropped: 0 }, 'cty-a', 'en')).toContain('You can still publish.');
    expect(decisionConflictRunCodeOf('DECISION_CONFLICT_TIMEOUT')).toBe('DECISION_CONFLICT_TIMEOUT');
    expect(decisionConflictRunCodeOf(null)).toBe('default');
    // A reading Vy could not make is a failure with its own words, never "no conflict"; and an answer whose every point was dropped says "could not check", not "none found".
    expect(decisionConflictRunCodeOf('DECISION_CONFLICT_UNPARSABLE')).toBe('DECISION_CONFLICT_UNPARSABLE');
    expect(result({ state: 'failed', errorCode: 'DECISION_CONFLICT_UNPARSABLE', conflicts: [], dropped: 0 }, 'cty-a', 'vi')).toContain('Vy chưa kiểm tra được');
    expect(decisionConflictNoneKey(0)).toBe('none');
    expect(decisionConflictNoneKey(2)).toBe('unchecked');
  });

  it('has every word in both languages', () => {
    const keys = (o: Record<string, unknown>): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === 'string' ? [k] : keys(v as Record<string, unknown>).map((s) => `${k}.${s}`)));
    const enDc = (en as unknown as { meetings: { decisionConflict: Record<string, unknown> } }).meetings.decisionConflict;
    const viDc = (viMessages as unknown as { meetings: { decisionConflict: Record<string, unknown> } }).meetings.decisionConflict;
    expect(keys(viDc).sort()).toEqual(keys(enDc).sort());
  });
});
