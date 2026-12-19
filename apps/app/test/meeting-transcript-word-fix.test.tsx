// SPDX-License-Identifier: AGPL-3.0-only
// "Sửa ở mọi dòng" (#6190, slice 1): the offer under a corrected draft line, rendered on the server with the answer given. It asks "fix X to Y on N other lines?", lists each offered line with its time, its text and a
// checkbox (ticked unless the recorder unticked it), says how many lines the button will fix, never changes anything by itself, and is written in both languages without a dash.
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TranscriptSegment } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type WordMatchesPayload = {
  matches: Array<{ segmentId: string; occurrences: number; version: string }>;
  capped: boolean;
};

type ReplaceWordInput = {
  meetingId: string;
  from: string;
  to: string;
  segments: Array<{ segmentId: string; version: string }>;
  idempotencyKey: string;
};

const mockApi = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  wordMatchesQueue: [] as WordMatchesPayload[],
  wordMatchesCalls: 0,
  replaceWordCalls: [] as ReplaceWordInput[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockApi.client = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: async () => {
              const key = path.join('.');
              if (key === 'meetings.transcript.wordMatches') {
                mockApi.wordMatchesCalls += 1;
                return mockApi.wordMatchesQueue.shift() ?? { matches: [], capped: false };
              }
              if (key === 'meetings.transcript.wordLookalikesStatus') {
                return { meetingId: 'm1', available: false, reason: 'off', estimate: null };
              }
              if (key === 'org.get') {
                return { role: 'member' };
              }
              return {};
            },
          });
        }
        if (prop === 'call') {
          return async (input?: unknown) => {
            const key = path.join('.');
            if (key === 'meetings.transcript.replaceWord') {
              const payload = input as ReplaceWordInput;
              mockApi.replaceWordCalls.push(payload);
              return { meetingId: payload.meetingId, segments: payload.segments.length, occurrences: payload.segments.length };
            }
            if (key === 'meetings.transcript.wordMatches') {
              mockApi.wordMatchesCalls += 1;
              return mockApi.wordMatchesQueue.shift() ?? { matches: [], capped: false };
            }
            return {};
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: mockApi.client, errorMessage: String };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { WordFixOffer, WordFixList, WordFixVySection, WordFixGlossarySection } = await import('../src/components/meeting-transcript-word-fix.tsx');

const segment = (id: string, startSeconds: number, text: string): TranscriptSegment => ({ id, startSeconds, endSeconds: startSeconds + 9, speakerLabel: 'Người nói 1', text, stage: 'draft', corrected: false, source: 'ludy' });
const SEGMENTS = [segment('s1', 5, 'Crôp ra mắt hôm nay'), segment('s2', 3725, 'Anh Thanh nói về Crôp, Crôp tốt'), segment('s3', 60, 'Không có gì')];
const NOOP = () => undefined;
// Whether the opening tag carries the disabled attribute (the class list of the button holds "disabled:" variants, so a plain substring would always match).
const isDisabled = (tag: string): boolean => /\sdisabled(?:[=\s>])/.test(tag);
// The opening tag of the button that holds this text.
const buttonWith = (html: string, text: string): string => (html.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<\/button>/g) ?? []).find((b) => b.includes(text))?.match(/^<button[^>]*>/)?.[0] ?? '';

function offer(props: { matches: Array<{ segmentId: string; occurrences: number }>; unticked?: string[]; capped?: boolean; busy?: boolean; error?: string | null; segments?: readonly TranscriptSegment[] }, locale: 'en' | 'vi' = 'en') {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <WordFixList from="Crôp" to="Crove" segments={props.segments ?? SEGMENTS} matches={props.matches} capped={props.capped ?? false} unticked={new Set(props.unticked ?? [])} busy={props.busy ?? false} error={props.error ?? null} onToggle={NOOP} onApply={NOOP} onSkip={NOOP} />
    </I18nProvider>,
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

  it('names each line box by its time and its own text, so two lines that start in the same second differ for a screen reader (#7570)', () => {
    const same = [segment('t1', 5, 'Crôp ở dòng đầu'), segment('t2', 5, 'Crôp ở dòng hai')];
    const html = offer({ matches: [{ segmentId: 't1', occurrences: 1 }, { segmentId: 't2', occurrences: 1 }], segments: same });
    expect(html).not.toContain('aria-label=');
    const labelled = [...html.matchAll(/role="checkbox"[^>]*?aria-labelledby="([^"]+)"|aria-labelledby="([^"]+)"[^>]*?role="checkbox"/g)].map((m) => (m[1] ?? m[2]) as string);
    expect(labelled).toHaveLength(2);
    expect(new Set(labelled).size).toBe(2);
    // Every id a box points at is on a span of the page, and the pair reads the time and then the text of its own line.
    const escaped = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const textOf = (id: string): string => (html.match(new RegExp(`id="${escaped(id)}"[^>]*>([^<]*)<`)) ?? [])[1] ?? '';
    const read = labelled.map((ids) => ids.split(' ').map(textOf).join(' | '));
    expect(read[0]).toContain('Line at 0:05');
    expect(read[0]).toContain('Crôp ở dòng đầu');
    expect(read[1]).toContain('Line at 0:05');
    expect(read[1]).toContain('Crôp ở dòng hai');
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

  it('supports unticked look-alike suggestion lists with distinct heading ids and 44px touch targets', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <I18nProvider>
        <WordFixList
          titleId="word-fix-lookalike-title-0"
          testId="word-fix-lookalike"
          lineTestId="word-fix-lookalike-line"
          titleText='Sửa từ tương tự "Cờ rốp" thành "Crove" ở 2 dòng?'
          hintText="Do Vy gợi ý từ bản ghi nháp này. Tất cả ô đều bỏ chọn sẵn để bạn quyết định dòng cần sửa."
          skipLabel="Bỏ qua"
          from="Cờ rốp"
          to="Crove"
          segments={SEGMENTS}
          matches={[{ segmentId: 's1', occurrences: 1 }, { segmentId: 's2', occurrences: 1 }]}
          capped={false}
          unticked={new Set(['s1', 's2'])}
          busy={false}
          error={null}
          onToggle={NOOP}
          onApply={NOOP}
          onSkip={NOOP}
        />
      </I18nProvider>,
    );
    expect(html).toContain('id="word-fix-lookalike-title-0"');
    expect(html.match(/aria-checked="false"/g)).toHaveLength(2);
    expect(isDisabled(buttonWith(html, 'Sửa 0 dòng đã chọn'))).toBe(true);
    expect(html).toContain('max-md:min-h-11');
    expect(html).not.toMatch(/[–—]/);
  });
});

describe('WordFixVySection & WordFixGlossarySection (#6190 slice 2)', () => {
  it('shows budget estimate before the Vy click and renders blocked/empty states cleanly without dashes', () => {
    setActiveLocale('en');
    const readyEn = renderToStaticMarkup(
      <I18nProvider>
        <WordFixVySection
          status={{ meetingId: 'm1', available: true, reason: null, estimate: { inputTokens: 1500, outputTokens: 120, cost: '0.0012' } }}
          busy={false}
          error={null}
          answer={null}
          hasVisibleSuggestions={false}
          onAsk={NOOP}
          onDismiss={NOOP}
        />
      </I18nProvider>,
    );
    expect(readyEn).toContain('Ask Vy to spot look-alike mishearings');
    expect(readyEn).toContain('about 1,620 tokens (around 0.0012)');
    expect(readyEn).not.toContain('USD');
    expect(readyEn).not.toMatch(/[–—]/);

    setActiveLocale('vi');
    const readyVi = renderToStaticMarkup(
      <I18nProvider>
        <WordFixVySection
          status={{ meetingId: 'm1', available: true, reason: null, estimate: { inputTokens: 1500, outputTokens: 120, cost: '0.0012' } }}
          busy={false}
          error={null}
          answer={{ state: 'none', errorCode: null, suggestions: [], dropped: 0 }}
          hasVisibleSuggestions={false}
          onAsk={NOOP}
        />
      </I18nProvider>,
    );
    expect(readyVi).toContain('Vy không tìm thấy từ nào khác');
    expect(readyVi).not.toMatch(/[–—]/);

    const readyViEstimate = renderToStaticMarkup(
      <I18nProvider>
        <WordFixVySection
          status={{ meetingId: 'm1', available: true, reason: null, estimate: { inputTokens: 1500, outputTokens: 120, cost: '0.0012' } }}
          busy={false}
          error={null}
          answer={null}
          hasVisibleSuggestions={false}
          onAsk={NOOP}
        />
      </I18nProvider>,
    );
    expect(readyViEstimate).toContain('1.620 token (khoảng 0,0012)');
    expect(readyViEstimate).not.toContain('USD');

    const pausedVi = renderToStaticMarkup(
      <I18nProvider>
        <WordFixVySection
          status={{ meetingId: 'm1', available: false, reason: 'paused', estimate: null }}
          busy={false}
          error={null}
          answer={null}
          hasVisibleSuggestions={false}
          onAsk={NOOP}
        />
      </I18nProvider>,
    );
    expect(pausedVi).toContain('Vy đang tạm dừng');
    expect(pausedVi).not.toMatch(/[–—]/);

    setActiveLocale('en');
    const transcribingEn = renderToStaticMarkup(
      <I18nProvider>
        <WordFixVySection
          status={{ meetingId: 'm1', available: false, reason: 'transcribing', estimate: null }}
          busy={false}
          error={null}
          answer={null}
          hasVisibleSuggestions={false}
          onAsk={NOOP}
        />
      </I18nProvider>,
    );
    expect(transcribingEn).toContain('still being transcribed');
    expect(transcribingEn).not.toMatch(/[–—]/);

    // A draft the run would refuse (#7567) offers no button and no estimate.
    const tooLong = renderToStaticMarkup(
      <I18nProvider>
        <WordFixVySection status={{ meetingId: 'm1', available: false, reason: 'too_long', estimate: null }} busy={false} error={null} answer={null} hasVisibleSuggestions={false} onAsk={NOOP} onDismiss={NOOP} />
      </I18nProvider>,
    );
    expect(tooLong).toBe('');
  });

  it('offers owner/admin glossary add button and confirmation in vi and en without dashes', () => {
    setActiveLocale('vi');
    const addVi = renderToStaticMarkup(
      <I18nProvider>
        <WordFixGlossarySection word="Crove" added={false} busy={false} error={null} onAdd={NOOP} />
      </I18nProvider>,
    );
    expect(addVi).toContain('Thêm &quot;Crove&quot; vào bảng thuật ngữ');
    expect(addVi).not.toMatch(/[–—]/);

    setActiveLocale('en');
    const doneEn = renderToStaticMarkup(
      <I18nProvider>
        <WordFixGlossarySection word="Crove" added={true} busy={false} error={null} onAdd={NOOP} />
      </I18nProvider>,
    );
    expect(doneEn).toContain('Added &quot;Crove&quot; to glossary.');
    expect(doneEn).not.toMatch(/[–—]/);
  });
});

describe('WordFixOffer capped continuation (#7698)', () => {
  const domHarness = createScopedDomHarness(() => {
    mockApi.client.clear();
    mockApi.wordMatchesQueue.length = 0;
    mockApi.wordMatchesCalls = 0;
    mockApi.replaceWordCalls.length = 0;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  const flushAsync = () =>
    act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

  async function mountOffer() {
    setActiveLocale('en');
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={mockApi.client}>
          <I18nProvider>
            <WordFixOffer meetingId="m1" from="Crôp" to="Crove" segments={SEGMENTS} onClose={NOOP} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();
    return container;
  }

  it('shows the completed-batch summary and offers the next batch when capped is true', async () => {
    mockApi.wordMatchesQueue.push(
      { matches: [{ segmentId: 's1', occurrences: 1, version: 'v1' }], capped: true },
      { matches: [{ segmentId: 's2', occurrences: 2, version: 'v2' }], capped: false },
    );

    const container = await mountOffer();
    expect(mockApi.wordMatchesCalls).toBe(1);
    expect(container.querySelector('[data-testid="word-fix"]')).not.toBeNull();
    expect(container.textContent).toContain('Only the first 500 lines are listed.');
    expect(container.textContent).toContain('Crôp ra mắt hôm nay');

    const applyBtn = container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line');
    expect(applyBtn).toBeDefined();
    await act(async () => {
      applyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    await flushAsync();

    expect(mockApi.replaceWordCalls).toHaveLength(1);
    expect(mockApi.replaceWordCalls[0]?.segments).toEqual([{ segmentId: 's1', version: 'v1' }]);
    expect(mockApi.wordMatchesCalls).toBe(2);
    expect(container.querySelector('[data-testid="word-fix-done"]')?.textContent).toContain('Fixed 1 line.');
    expect(container.querySelector('[data-testid="word-fix"]')).not.toBeNull();
    expect(container.textContent).toContain('Anh Thanh nói về Crôp, Crôp tốt');
    expect(container.textContent).not.toContain('Only the first 500 lines are listed.');

    const nextApplyBtn = container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line');
    expect(nextApplyBtn).toBeDefined();
    await act(async () => {
      nextApplyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(mockApi.replaceWordCalls).toHaveLength(2);
    expect(mockApi.replaceWordCalls[1]?.segments).toEqual([{ segmentId: 's2', version: 'v2' }]);
    expect(mockApi.replaceWordCalls[1]?.idempotencyKey).not.toBe(mockApi.replaceWordCalls[0]?.idempotencyKey);
    expect(mockApi.wordMatchesCalls).toBe(2);
    expect(container.querySelector('[data-testid="word-fix-done"]')?.textContent).toContain('Fixed 2 lines.');
    expect(container.querySelector('[data-testid="word-fix"]')).toBeNull();
  });

  it('hides the list and does not re-query when capped is false', async () => {
    mockApi.wordMatchesQueue.push({ matches: [{ segmentId: 's1', occurrences: 1, version: 'v1' }], capped: false });

    const container = await mountOffer();
    expect(mockApi.wordMatchesCalls).toBe(1);

    const applyBtn = container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line');
    expect(applyBtn).toBeDefined();
    await act(async () => {
      applyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(mockApi.replaceWordCalls).toHaveLength(1);
    expect(mockApi.wordMatchesCalls).toBe(1);
    expect(container.querySelector('[data-testid="word-fix-done"]')?.textContent).toContain('Fixed 1 line.');
    expect(container.querySelector('[data-testid="word-fix"]')).toBeNull();
  });
  it('sends one replace call when Apply is clicked twice before React re-renders (#10050)', async () => {
    mockApi.wordMatchesQueue.push({ matches: [{ segmentId: 's1', occurrences: 1, version: 'v1' }], capped: false });

    const container = await mountOffer();
    const applyBtn = container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line');
    expect(applyBtn).toBeDefined();
    await act(async () => {
      applyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      applyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(mockApi.replaceWordCalls).toHaveLength(1);
  });
});
