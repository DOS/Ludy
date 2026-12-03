// SPDX-License-Identifier: AGPL-3.0-only
// "Sửa ở mọi dòng" (#6190, slice 1): the offer under a corrected draft line, rendered on the server with the answer given. It asks "fix X to Y on N other lines?", lists each offered line with its time, its text and a
// checkbox (ticked unless the recorder unticked it), says how many lines the button will fix, never changes anything by itself, and is written in both languages without a dash.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { TranscriptSegment } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown => new Proxy(() => undefined, { get: (_t, prop: string) => (prop === 'key' ? () => path : node([...path, prop])) });
  return { orpc: node([]), queryClient: new QC(), errorMessage: String };
});

const { WordFixList } = await import('../src/components/meeting-transcript-word-fix.tsx');

const segment = (id: string, startSeconds: number, text: string): TranscriptSegment => ({ id, startSeconds, endSeconds: startSeconds + 9, speakerLabel: 'Người nói 1', text, stage: 'draft', corrected: false, source: 'ludy' });
const SEGMENTS = [segment('s1', 5, 'Crôp ra mắt hôm nay'), segment('s2', 3725, 'Anh Thanh nói về Crôp, Crôp tốt'), segment('s3', 60, 'Không có gì')];
const NOOP = () => undefined;
// Whether the opening tag carries the disabled attribute (the class list of the button holds "disabled:" variants, so a plain substring would always match).
const isDisabled = (tag: string): boolean => /\sdisabled(?:[=\s>])/.test(tag);
// The opening tag of the button that holds this text.
const buttonWith = (html: string, text: string): string => (html.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<\/button>/g) ?? []).find((b) => b.includes(text))?.match(/^<button[^>]*>/)?.[0] ?? '';

function offer(props: { matches: Array<{ segmentId: string; occurrences: number }>; unticked?: string[]; capped?: boolean; busy?: boolean; error?: string | null }, locale: 'en' | 'vi' = 'en') {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <WordFixList from="Crôp" to="Crove" segments={SEGMENTS} matches={props.matches} capped={props.capped ?? false} unticked={new Set(props.unticked ?? [])} busy={props.busy ?? false} error={props.error ?? null} onToggle={NOOP} onApply={NOOP} onSkip={NOOP} />
    </IntlProvider>,
  );
}

describe('WordFixList', () => {
  it('asks the question, lists each line with its time and text, and counts the lines the button will fix', () => {
    const html = offer({ matches: [{ segmentId: 's1', occurrences: 1 }, { segmentId: 's2', occurrences: 2 }] });
    expect(html).toContain('Fix &quot;Crôp&quot; to &quot;Crove&quot; on 2 other lines?');
    expect(html).toContain('Crôp ra mắt hôm nay');
    expect(html).toContain('Anh Thanh nói về Crôp, Crôp tốt');
    expect(html).toContain('Line at 0:05');
    expect(html).toContain('Line at 1:02:05');
    expect(html).toContain('1 time');
    expect(html).toContain('2 times');
    expect(html.match(/data-testid="word-fix-line"/g)).toHaveLength(2);
    expect(html.match(/role="checkbox"/g)).toHaveLength(2);
    expect(html.match(/aria-checked="true"/g)).toHaveLength(2);
    expect(html).toContain('Fix 2 chosen lines');
    expect(isDisabled(buttonWith(html, 'Fix 2 chosen lines'))).toBe(false);
    expect(html).toContain('Not now');
    expect(html).toContain('Nothing changes until you press the button.');
  });

  it('counts only the ticked lines, and one line in the singular', () => {
    const two = [{ segmentId: 's1', occurrences: 1 }, { segmentId: 's2', occurrences: 2 }];
    const html = offer({ matches: two, unticked: ['s2'] });
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(html.match(/aria-checked="false"/g)).toHaveLength(1);
    expect(html).toContain('Fix 1 chosen line');
    expect(offer({ matches: [{ segmentId: 's1', occurrences: 1 }] })).toContain('on 1 other line?');
  });

  it('cannot be applied with no line ticked, and says when the list is cut', () => {
    const html = offer({ matches: [{ segmentId: 's1', occurrences: 1 }], unticked: ['s1'], capped: true });
    expect(isDisabled(buttonWith(html, 'Fix 0 chosen lines'))).toBe(true);
    expect(html).toContain('Only the first 500 lines are listed.');
  });

  it('shows a refusal and locks the boxes while it works', () => {
    const html = offer({ matches: [{ segmentId: 's1', occurrences: 1 }], error: 'A line changed since it was offered.', busy: true });
    expect(html).toContain('A line changed since it was offered.');
    expect(isDisabled(buttonWith(html, 'Not now'))).toBe(true);
  });

  it('is written in Vietnamese with the same facts, and neither language has a dash', () => {
    const both = { matches: [{ segmentId: 's1', occurrences: 1 }, { segmentId: 's2', occurrences: 2 }] };
    const vi = offer(both, 'vi');
    expect(vi).toContain('Sửa &quot;Crôp&quot; thành &quot;Crove&quot; ở 2 dòng khác?');
    expect(vi).toContain('Dòng lúc 0:05');
    expect(vi).toContain('Sửa 2 dòng đã chọn');
    expect(vi).toContain('Để sau');
    for (const html of [offer(both), vi]) expect(html).not.toMatch(/[–—]/);
  });
});
