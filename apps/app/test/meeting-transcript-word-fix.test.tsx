// SPDX-License-Identifier: AGPL-3.0-only
// "Sửa ở mọi dòng" (#6190, slice 1): the offer under a corrected draft line, rendered on the server with the answer given. It asks "fix X to Y on N other lines?", lists each offered line with its time, its text and a
// checkbox (ticked unless the recorder unticked it), says how many lines the button will fix, never changes anything by itself, and is written in both languages without a dash.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  TranscriptSegment,
  TranscriptWordLookalike,
  TranscriptWordLookalikesAnswer,
  TranscriptWordLookalikesStatus,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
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

type LookalikesInput = {
  meetingId: string;
  from: string;
  to: string;
};

type GlossaryTermItem = {
  id: string;
  term: string;
  createdAt: string;
  updatedAt: string;
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function opKey(path: string[], opts?: { input?: unknown }): unknown[] {
  return opts?.input !== undefined ? [path, { input: opts.input }] : [path, {}];
}

const mockApi = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  wordMatchesQueue: [] as WordMatchesPayload[],
  wordMatchesCalls: 0,
  wordMatchesHandler: null as ((input: { meetingId: string; from: string }) => Promise<WordMatchesPayload>) | null,
  replaceWordCalls: [] as ReplaceWordInput[],
  replaceWordHandler: null as ((input: ReplaceWordInput) => Promise<{ meetingId: string; segments: number; occurrences: number }>) | null,
  lookalikesStatus: { meetingId: 'm1', available: false, reason: 'off', estimate: null } as TranscriptWordLookalikesStatus,
  lookalikesStatusHandler: null as ((input: { meetingId: string }) => TranscriptWordLookalikesStatus) | null,
  lookalikesCalls: [] as LookalikesInput[],
  lookalikesHandler: null as ((input: LookalikesInput) => Promise<TranscriptWordLookalikesAnswer>) | null,
  orgData: { orgId: 'org-1', role: 'member' } as { orgId?: string; slug?: string; role: string },
  glossaryTerms: [] as GlossaryTermItem[],
  glossaryAddCalls: [] as Array<{ term: string }>,
  glossaryAddHandler: null as ((input: { term: string }) => Promise<{ termId: string }>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockApi.client = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opKey(path, opts),
            queryFn: async () => {
              const key = path.join('.');
              if (key === 'meetings.transcript.wordMatches') {
                mockApi.wordMatchesCalls += 1;
                const input = (opts?.input ?? { meetingId: 'm1', from: '' }) as { meetingId: string; from: string };
                if (mockApi.wordMatchesHandler) return mockApi.wordMatchesHandler(input);
                return mockApi.wordMatchesQueue.shift() ?? { matches: [], capped: false };
              }
              if (key === 'meetings.transcript.wordLookalikesStatus') {
                const input = (opts?.input ?? { meetingId: 'm1' }) as { meetingId: string };
                if (mockApi.lookalikesStatusHandler) return mockApi.lookalikesStatusHandler(input);
                return mockApi.lookalikesStatus;
              }
              if (key === 'org.get') {
                return mockApi.orgData;
              }
              if (key === 'meetings.glossary.list') {
                return { terms: mockApi.glossaryTerms };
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
              if (mockApi.replaceWordHandler) return mockApi.replaceWordHandler(payload);
              return { meetingId: payload.meetingId, segments: payload.segments.length, occurrences: payload.segments.length };
            }
            if (key === 'meetings.transcript.wordMatches') {
              mockApi.wordMatchesCalls += 1;
              const payload = (input ?? { meetingId: 'm1', from: '' }) as { meetingId: string; from: string };
              if (mockApi.wordMatchesHandler) return mockApi.wordMatchesHandler(payload);
              return mockApi.wordMatchesQueue.shift() ?? { matches: [], capped: false };
            }
            if (key === 'meetings.transcript.wordLookalikes') {
              const payload = input as LookalikesInput;
              mockApi.lookalikesCalls.push(payload);
              if (mockApi.lookalikesHandler) return mockApi.lookalikesHandler(payload);
              return { state: 'none', errorCode: null, suggestions: [], dropped: 0 };
            }
            if (key === 'meetings.glossary.add') {
              const payload = input as { term: string };
              mockApi.glossaryAddCalls.push(payload);
              if (mockApi.glossaryAddHandler) return mockApi.glossaryAddHandler(payload);
              return { termId: 'term-1' };
            }
            return {};
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => opKey(path, opts);
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: mockApi.client, errorMessage: String };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      createElement('span', {
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        ...(disabled ? { 'aria-disabled': 'true' } : {}),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { WordFixOffer, WordLookalikeCard, WordFixList, WordFixVySection, WordFixGlossarySection } = await import(
  '../src/components/meeting-transcript-word-fix.tsx'
);

const segment = (id: string, startSeconds: number, text: string): TranscriptSegment => ({
  id,
  startSeconds,
  endSeconds: Number.isFinite(startSeconds) ? startSeconds + 9 : 9,
  speakerLabel: 'Người nói 1',
  text,
  stage: 'draft',
  corrected: false,
  source: 'ludy',
});
const SEGMENTS = [
  segment('s1', 5, 'Crôp ra mắt hôm nay'),
  segment('s2', 3725, 'Anh Thanh nói về Crôp, Crôp tốt'),
  segment('s3', 60, 'Không có gì'),
];
const NOOP = () => undefined;
// Whether the opening tag carries the disabled attribute (the class list of the button holds "disabled:" variants, so a plain substring would always match).
const isDisabled = (tag: string): boolean => /\sdisabled(?:[=\s>])/.test(tag);
// The opening tag of the button that holds this text.
const buttonWith = (html: string, text: string): string =>
  (html.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<\/button>/g) ?? []).find((b) => b.includes(text))?.match(/^<button[^>]*>/)?.[0] ?? '';

function resetMockApi() {
  setCurrentOrg(null);
  mockApi.client.clear();
  mockApi.wordMatchesQueue.length = 0;
  mockApi.wordMatchesCalls = 0;
  mockApi.wordMatchesHandler = null;
  mockApi.replaceWordCalls.length = 0;
  mockApi.replaceWordHandler = null;
  mockApi.lookalikesStatus = { meetingId: 'm1', available: false, reason: 'off', estimate: null };
  mockApi.lookalikesStatusHandler = null;
  mockApi.lookalikesCalls.length = 0;
  mockApi.lookalikesHandler = null;
  mockApi.orgData = { orgId: 'org-1', role: 'member' };
  mockApi.glossaryTerms = [];
  mockApi.glossaryAddCalls.length = 0;
  mockApi.glossaryAddHandler = null;
}

function offer(
  props: {
    matches: Array<{ segmentId: string; occurrences: number }>;
    unticked?: string[];
    capped?: boolean;
    busy?: boolean;
    error?: string | null;
    segments?: readonly TranscriptSegment[];
  },
  locale: 'en' | 'vi' = 'en',
) {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <WordFixList
        from="Crôp"
        to="Crove"
        segments={props.segments ?? SEGMENTS}
        matches={props.matches}
        capped={props.capped ?? false}
        unticked={new Set(props.unticked ?? [])}
        busy={props.busy ?? false}
        error={props.error ?? null}
        onToggle={NOOP}
        onApply={NOOP}
        onSkip={NOOP}
      />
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
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    for (const tag of buttons) {
      expect(tag).toContain('type="button"');
      expect(tag).toContain('min-h-11');
    }
  });

  it('names each line box by its time and its own text, so two lines that start in the same second differ for a screen reader (#7570)', () => {
    const same = [segment('t1', 5, 'Crôp ở dòng đầu'), segment('t2', 5, 'Crôp ở dòng hai')];
    const html = offer({ matches: [{ segmentId: 't1', occurrences: 1 }, { segmentId: 't2', occurrences: 1 }], segments: same });
    expect(html).not.toContain('aria-label=');
    const labelled = [...html.matchAll(/role="checkbox"[^>]*?aria-labelledby="([^"]+)"|aria-labelledby="([^"]+)"[^>]*?role="checkbox"/g)].map(
      (m) => (m[1] ?? m[2]) as string,
    );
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

  it('uses unique useId-based aria-labelledby title IDs across multiple instances instead of hardcoded word-fix-title (#11189)', () => {
    setActiveLocale('en');
    const html = renderToStaticMarkup(
      <I18nProvider>
        <div>
          <WordFixList
            from="Crôp"
            to="Crove"
            segments={SEGMENTS}
            matches={[{ segmentId: 's1', occurrences: 1 }]}
            capped={false}
            unticked={new Set()}
            busy={false}
            error={null}
            onToggle={NOOP}
            onApply={NOOP}
            onSkip={NOOP}
          />
          <WordFixList
            from="Crôp"
            to="Crove"
            segments={SEGMENTS}
            matches={[{ segmentId: 's2', occurrences: 2 }]}
            capped={false}
            unticked={new Set()}
            busy={false}
            error={null}
            onToggle={NOOP}
            onApply={NOOP}
            onSkip={NOOP}
          />
        </div>
      </I18nProvider>,
    );
    expect(html).not.toContain('id="word-fix-title"');
    const sectionIds = [...html.matchAll(/<section[^>]*aria-labelledby="([^"]+)"/g)].map((m) => m[1] as string);
    const headingIds = [...html.matchAll(/<h3[^>]*id="([^"]+)"/g)].map((m) => m[1] as string);
    expect(sectionIds).toHaveLength(2);
    expect(headingIds).toEqual(sectionIds);
    expect(new Set(sectionIds).size).toBe(2);
  });

  it('clamps non-finite and negative timestamps to 0:00 without rendering NaN or Infinity (#11189)', () => {
    const edgeSegments = [
      segment('edge-1', Number.NaN, 'Crôp ở dòng thứ nhất'),
      segment('edge-2', -5, 'Crôp ở dòng thứ hai'),
      segment('edge-3', Number.POSITIVE_INFINITY, 'Crôp ở dòng thứ ba'),
      segment('edge-4', Number.NEGATIVE_INFINITY, 'Crôp ở dòng thứ tư'),
    ];
    const html = offer({
      segments: edgeSegments,
      matches: edgeSegments.map((s) => ({ segmentId: s.id, occurrences: 1 })),
    });
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Infinity');
    expect(html.match(/Line at 0:00/g)).toHaveLength(4);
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
        <WordFixVySection
          status={{ meetingId: 'm1', available: false, reason: 'too_long', estimate: null }}
          busy={false}
          error={null}
          answer={null}
          hasVisibleSuggestions={false}
          onAsk={NOOP}
          onDismiss={NOOP}
        />
      </I18nProvider>,
    );
    expect(tooLong).toBe('');
  });

  it('omits Vy token estimate instead of rendering NaN or Infinity on invalid token counts (#11189)', () => {
    setActiveLocale('en');
    for (const estimate of [
      { inputTokens: Number.NaN, outputTokens: 120, cost: '0.0012' },
      { inputTokens: 100, outputTokens: -5, cost: '0.0012' },
      { inputTokens: Number.POSITIVE_INFINITY, outputTokens: 10, cost: null },
      { inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE, cost: null },
    ]) {
      const html = renderToStaticMarkup(
        <I18nProvider>
          <WordFixVySection
            status={{ meetingId: 'm1', available: true, reason: null, estimate }}
            busy={false}
            error={null}
            answer={null}
            hasVisibleSuggestions={false}
            onAsk={NOOP}
          />
        </I18nProvider>,
      );
      expect(html).not.toContain('word-fix-vy-estimate');
      expect(html).not.toContain('NaN');
      expect(html).not.toContain('Infinity');
    }
  });

  it('offers owner/admin glossary add button and confirmation in vi and en without dashes', () => {
    setActiveLocale('vi');
    const addVi = renderToStaticMarkup(
      <I18nProvider>
        <WordFixGlossarySection word="Crove" added={false} busy={false} error={null} onAdd={NOOP} />
      </I18nProvider>,
    );
    expect(addVi).toContain('Thêm &quot;Crove&quot; vào bảng thuật ngữ');
    expect(addVi).toContain('type="button"');
    expect(addVi).toContain('max-md:min-h-11');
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
  const domHarness = createScopedDomHarness(resetMockApi);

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
});

describe('WordFixOffer & WordLookalikeCard hardening (#11189)', () => {
  const domHarness = createScopedDomHarness(resetMockApi);

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  const flushAsync = () =>
    act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

  function clickNode(node: FakeDomNode | null | undefined): void {
    if (!node) throw new Error('Expected DOM node to click');
    node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  }

  function createMountedRoot() {
    setActiveLocale('en');
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (node: ReactNode) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={mockApi.client}>
              <I18nProvider>{node}</I18nProvider>
            </QueryClientProvider>,
          );
        });
        await flushAsync();
      },
    };
  }

  it('prevents duplicate metered Vy, apply, and glossaryAdd RPCs on synchronous double-clicks or repeated Ctrl+Enter', async () => {
    mockApi.orgData = { orgId: 'org-1', role: 'owner' };
    mockApi.lookalikesStatus = {
      meetingId: 'm1',
      available: true,
      reason: null,
      estimate: { inputTokens: 800, outputTokens: 100, cost: '0.0005' },
    };
    mockApi.wordMatchesQueue.push({
      matches: [{ segmentId: 's1', occurrences: 1, version: 'v1' }],
      capped: false,
    });

    const vyDeferred = createDeferred<TranscriptWordLookalikesAnswer>();
    mockApi.lookalikesHandler = () => vyDeferred.promise;

    const replaceDeferred = createDeferred<{ meetingId: string; segments: number; occurrences: number }>();
    mockApi.replaceWordHandler = () => replaceDeferred.promise;

    const glossaryDeferred = createDeferred<{ termId: string }>();
    mockApi.glossaryAddHandler = () => glossaryDeferred.promise;

    const { container, render } = createMountedRoot();
    await render(<WordFixOffer meetingId="m1" from="Crôp" to="Crove" segments={SEGMENTS} onClose={NOOP} />);

    // Vy is never called automatically before the user clicks.
    expect(mockApi.lookalikesCalls).toHaveLength(0);

    // Double-click Vy ask synchronously in the same act turn.
    const askVyBtn = container.querySelector('[data-testid="word-fix-ask-vy"]')!;
    await act(async () => {
      clickNode(askVyBtn);
      clickNode(askVyBtn);
    });
    expect(mockApi.lookalikesCalls).toHaveLength(1);

    // Double-trigger apply via repeated Ctrl+Enter alone synchronously before settlement.
    const section = container.querySelector('[data-testid="word-fix"]')!;
    await act(async () => {
      section.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
      section.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    });
    expect(mockApi.replaceWordCalls).toHaveLength(1);

    // Clicking apply button while the Ctrl+Enter call is still in flight is also ignored.
    const applyBtn = container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line')!;
    await act(async () => {
      clickNode(applyBtn);
      clickNode(applyBtn);
    });
    expect(mockApi.replaceWordCalls).toHaveLength(1);

    // Double-click glossary add synchronously before settlement.
    const glossaryBtn = container.querySelector('[data-testid="word-fix-glossary-add"]')!;
    await act(async () => {
      clickNode(glossaryBtn);
      clickNode(glossaryBtn);
    });
    expect(mockApi.glossaryAddCalls).toHaveLength(1);

    // Settle Vy with failure and verify lock releases so retry works.
    await act(async () => {
      vyDeferred.reject(new Error('temporary vy outage'));
    });
    await flushAsync();
    const retryVyDeferred = createDeferred<TranscriptWordLookalikesAnswer>();
    mockApi.lookalikesHandler = () => retryVyDeferred.promise;
    const retryBtn = container.querySelector('[data-testid="word-fix-ask-vy"]')!;
    await act(async () => {
      clickNode(retryBtn);
      clickNode(retryBtn);
    });
    expect(mockApi.lookalikesCalls).toHaveLength(2);

    // Resolve remaining promises cleanly.
    await act(async () => {
      retryVyDeferred.resolve({ state: 'none', errorCode: null, suggestions: [], dropped: 0 });
      replaceDeferred.resolve({ meetingId: 'm1', segments: 1, occurrences: 1 });
      glossaryDeferred.resolve({ termId: 'term-1' });
    });
    await flushAsync();
  });

  it('resets state, idempotency keys, dismissed tokens, and ignores stale callbacks on meetingId, from/to, and active org switch', async () => {
    mockApi.orgData = { orgId: 'org-1', role: 'owner' };
    mockApi.lookalikesStatusHandler = ({ meetingId }) => ({
      meetingId,
      available: true,
      reason: null,
      estimate: { inputTokens: 400, outputTokens: 50, cost: null },
    });
    mockApi.wordMatchesHandler = async ({ meetingId }) => ({
      matches: [
        { segmentId: 's1', occurrences: 1, version: `${meetingId}-v1` },
        { segmentId: 's2', occurrences: 2, version: `${meetingId}-v2` },
      ],
      capped: false,
    });

    const m1Replace = createDeferred<{ meetingId: string; segments: number; occurrences: number }>();
    const m1Vy = createDeferred<TranscriptWordLookalikesAnswer>();
    const m1Glossary = createDeferred<{ termId: string }>();
    mockApi.replaceWordHandler = () => m1Replace.promise;
    mockApi.lookalikesHandler = () => m1Vy.promise;
    mockApi.glossaryAddHandler = () => m1Glossary.promise;

    const { container, render } = createMountedRoot();
    await render(<WordFixOffer meetingId="m1" from="Crôp" to="Crove" segments={SEGMENTS} onClose={NOOP} />);

    // Untick first checkbox on m1, then kick off in-flight replace, Vy, and glossary mutations on m1.
    const m1Checkboxes = container.querySelectorAll('[role="checkbox"]');
    expect(m1Checkboxes).toHaveLength(2);
    await act(async () => {
      clickNode(m1Checkboxes[0]);
    });
    expect(container.querySelector('[data-testid="word-fix-summary"]')?.textContent).toContain('1/2');

    await act(async () => {
      clickNode(container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line'));
      clickNode(container.querySelector('[data-testid="word-fix-ask-vy"]'));
      clickNode(container.querySelector('[data-testid="word-fix-glossary-add"]'));
    });
    const m1Key = mockApi.replaceWordCalls[0]!.idempotencyKey;

    // Switch to m2 while m1 mutations are still in flight.
    mockApi.replaceWordHandler = async (input) => ({
      meetingId: input.meetingId,
      segments: input.segments.length,
      occurrences: input.segments.length,
    });
    await render(<WordFixOffer meetingId="m2" from="Crôp" to="Crove" segments={SEGMENTS} onClose={NOOP} />);

    // Unticked selection reset: all 2 lines on m2 start ticked, and no m1 done/glossary banner leaked.
    expect(container.querySelector('[data-testid="word-fix-summary"]')?.textContent).toContain('2/2');
    expect(container.querySelector('[data-testid="word-fix-done"]')).toBeNull();
    expect(container.querySelector('[data-testid="word-fix-glossary-done"]')).toBeNull();

    // Resolve stale m1 callbacks now: none may leak into m2's UI.
    await act(async () => {
      m1Replace.resolve({ meetingId: 'm1', segments: 1, occurrences: 1 });
      m1Vy.resolve({
        state: 'ready',
        errorCode: null,
        dropped: 0,
        suggestions: [{ token: 'Cờ rốp', matches: [{ segmentId: 's1', occurrences: 1, version: 'm1-v1' }], capped: false }],
      });
      m1Glossary.resolve({ termId: 'term-stale' });
    });
    await flushAsync();

    expect(container.querySelector('[data-testid="word-fix-done"]')).toBeNull();
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).toBeNull();
    expect(container.querySelector('[data-testid="word-fix-glossary-done"]')).toBeNull();

    // Ask Vy on m2, dismiss the look-alike token, then verify switching `to` clears dismissedTokens so the token appears again.
    mockApi.lookalikesHandler = async () => ({
      state: 'ready',
      errorCode: null,
      dropped: 0,
      suggestions: [{ token: 'Cờ rốp', matches: [{ segmentId: 's1', occurrences: 1, version: 'm2-v1' }], capped: false }],
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="word-fix-ask-vy"]'));
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).not.toBeNull();
    const dismissTokenBtn = container
      .querySelector('[data-testid="word-fix-lookalike"]')!
      .querySelectorAll('button')
      .find((b) => b.textContent === 'Dismiss')!;
    await act(async () => {
      clickNode(dismissTokenBtn);
    });
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).toBeNull();

    // Applying on m2 uses a brand-new idempotencyKey.
    await act(async () => {
      clickNode(container.querySelectorAll('button').find((b) => b.textContent === 'Fix 2 chosen lines'));
    });
    await flushAsync();
    expect(mockApi.replaceWordCalls).toHaveLength(2);
    const m2Key = mockApi.replaceWordCalls[1]!.idempotencyKey;
    expect(m2Key).not.toBe(m1Key);
    expect(container.querySelector('[data-testid="word-fix-done"]')?.textContent).toContain('Fixed 2 lines.');

    // Switching `to` resets the completed banner, dismissed tokens, and generates a fresh idempotencyKey.
    await render(<WordFixOffer meetingId="m2" from="Crôp" to="Ludy" segments={SEGMENTS} onClose={NOOP} />);
    expect(container.querySelector('[data-testid="word-fix-done"]')).toBeNull();
    expect(container.querySelector('[data-testid="word-fix"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="word-fix-ask-vy"]'));
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).not.toBeNull();

    // Now test active org switch suppressing cross-org cache invalidation and resetting state.
    const org1Replace = createDeferred<{ meetingId: string; segments: number; occurrences: number }>();
    mockApi.replaceWordHandler = () => org1Replace.promise;
    await act(async () => {
      clickNode(container.querySelectorAll('button').find((b) => b.textContent === 'Fix 2 chosen lines'));
    });
    const org1Key = mockApi.replaceWordCalls[2]!.idempotencyKey;
    expect(org1Key).not.toBe(m2Key);

    // Switch active org from org-1 to org-2 and seed org-2's transcript.get cache for m2.
    mockApi.orgData = { orgId: 'org-2', role: 'owner' };
    const m2TranscriptKey = [['meetings', 'transcript', 'get'], { input: { meetingId: 'm2' } }];
    mockApi.client.setQueryData(m2TranscriptKey, { meetingId: 'm2', segments: [] });
    await act(async () => {
      mockApi.client.setQueryData([['org', 'get'], {}], mockApi.orgData);
    });
    await flushAsync();

    // Resolving org-1's late mutation must NOT invalidate org-2's cache or show done banner in org-2.
    await act(async () => {
      org1Replace.resolve({ meetingId: 'm2', segments: 2, occurrences: 2 });
    });
    await flushAsync();
    expect(mockApi.client.getQueryState(m2TranscriptKey)?.isInvalidated).toBe(false);
    expect(container.querySelector('[data-testid="word-fix-done"]')).toBeNull();
  });

  it('suppresses late glossary and transcript cache invalidations when unmounted across an active org slug switch', async () => {
    setCurrentOrg('org-alpha');
    mockApi.orgData = { orgId: 'org-1', role: 'owner' };
    mockApi.wordMatchesHandler = async () => ({
      matches: [{ segmentId: 's1', occurrences: 1, version: 'v1' }],
      capped: false,
    });
    const lateReplace = createDeferred<{ meetingId: string; segments: number; occurrences: number }>();
    const lateGlossary = createDeferred<{ termId: string }>();
    mockApi.replaceWordHandler = () => lateReplace.promise;
    mockApi.glossaryAddHandler = () => lateGlossary.promise;

    const { container, root, render } = createMountedRoot();
    await render(<WordFixOffer meetingId="m1" from="Crôp" to="Crove" segments={SEGMENTS} onClose={NOOP} />);

    await act(async () => {
      clickNode(container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line'));
      clickNode(container.querySelector('[data-testid="word-fix-glossary-add"]'));
    });

    // Unmount and switch SPA org slug to org-beta before either mutation settles.
    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);
    setCurrentOrg('org-beta');

    const betaTranscriptKey = [['meetings', 'transcript', 'get'], { input: { meetingId: 'm1' } }];
    const betaGlossaryKey = [['meetings', 'glossary', 'list'], { input: {} }];
    mockApi.client.setQueryData(betaTranscriptKey, { meetingId: 'm1', segments: [] });
    mockApi.client.setQueryData(betaGlossaryKey, { terms: [] });

    await act(async () => {
      lateReplace.resolve({ meetingId: 'm1', segments: 1, occurrences: 1 });
      lateGlossary.resolve({ termId: 'term-alpha' });
    });
    await flushAsync();

    expect(mockApi.client.getQueryState(betaTranscriptKey)?.isInvalidated).toBe(false);
    expect(mockApi.client.getQueryState(betaGlossaryKey)?.isInvalidated).toBe(false);
  });

  it('scopes post-mutation React Query invalidations to { input: { meetingId } } without thrashing unrelated meetings', async () => {
    mockApi.wordMatchesHandler = async ({ meetingId }) => ({
      matches: [{ segmentId: 's1', occurrences: 1, version: `${meetingId}-v1` }],
      capped: true,
    });

    const m1Keys = {
      transcriptGet: [['meetings', 'transcript', 'get'], { input: { meetingId: 'm1' } }],
      speakingStyle: [['meetings', 'speakingStyle', 'get'], { input: { meetingId: 'm1' } }],
      trackerHits: [['meetings', 'tracker', 'hits'], { input: { meetingId: 'm1' } }],
      wordMatchesOther: [['meetings', 'transcript', 'wordMatches'], { input: { meetingId: 'm1', from: 'Other' } }],
    };
    const m2Keys = {
      transcriptGet: [['meetings', 'transcript', 'get'], { input: { meetingId: 'm2' } }],
      speakingStyle: [['meetings', 'speakingStyle', 'get'], { input: { meetingId: 'm2' } }],
      trackerHits: [['meetings', 'tracker', 'hits'], { input: { meetingId: 'm2' } }],
      wordMatches: [['meetings', 'transcript', 'wordMatches'], { input: { meetingId: 'm2', from: 'Crôp' } }],
    };
    for (const k of [...Object.values(m1Keys), ...Object.values(m2Keys)]) {
      mockApi.client.setQueryData(k, { seeded: true });
    }

    const { container, render } = createMountedRoot();
    await render(<WordFixOffer meetingId="m1" from="Crôp" to="Crove" segments={SEGMENTS} onClose={NOOP} />);

    await act(async () => {
      clickNode(container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line'));
    });
    await flushAsync();

    // Every m1 query was invalidated.
    expect(mockApi.client.getQueryState(m1Keys.transcriptGet)?.isInvalidated).toBe(true);
    expect(mockApi.client.getQueryState(m1Keys.speakingStyle)?.isInvalidated).toBe(true);
    expect(mockApi.client.getQueryState(m1Keys.trackerHits)?.isInvalidated).toBe(true);
    expect(mockApi.client.getQueryState(m1Keys.wordMatchesOther)?.isInvalidated).toBe(true);

    // Every m2 query stayed fresh (untouched).
    expect(mockApi.client.getQueryState(m2Keys.transcriptGet)?.isInvalidated).toBe(false);
    expect(mockApi.client.getQueryState(m2Keys.speakingStyle)?.isInvalidated).toBe(false);
    expect(mockApi.client.getQueryState(m2Keys.trackerHits)?.isInvalidated).toBe(false);
    expect(mockApi.client.getQueryState(m2Keys.wordMatches)?.isInvalidated).toBe(false);

    // Error-path transcript.get invalidation is also scoped to m1 only.
    mockApi.client.setQueryData(m1Keys.transcriptGet, { seeded: 'fresh-m1' });
    mockApi.client.setQueryData(m2Keys.transcriptGet, { seeded: 'fresh-m2' });
    mockApi.replaceWordHandler = async () => {
      throw new Error('version mismatch');
    };
    await act(async () => {
      clickNode(container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line'));
    });
    await flushAsync();
    expect(mockApi.client.getQueryState(m1Keys.transcriptGet)?.isInvalidated).toBe(true);
    expect(mockApi.client.getQueryState(m2Keys.transcriptGet)?.isInvalidated).toBe(false);
  });

  it('fences WordLookalikeCard onError wordMatches refetch against refreshEpoch advances, unmounts, and prop switches, and locks double-apply', async () => {
    const suggestion1: TranscriptWordLookalike = {
      token: 'Cờ rốp',
      matches: [{ segmentId: 's1', occurrences: 1, version: 'v1' }],
      capped: false,
    };
    const errorRefetchDeferred = createDeferred<WordMatchesPayload>();
    const epochRefetchDeferred = createDeferred<WordMatchesPayload>();
    let wordMatchesCallIdx = 0;
    mockApi.wordMatchesHandler = () => {
      wordMatchesCallIdx += 1;
      return wordMatchesCallIdx === 1 ? errorRefetchDeferred.promise : epochRefetchDeferred.promise;
    };

    const failApply = createDeferred<{ meetingId: string; segments: number; occurrences: number }>();
    mockApi.replaceWordHandler = () => failApply.promise;

    const { container, root, render } = createMountedRoot();
    await render(
      <WordLookalikeCard
        meetingId="m1"
        orgScope="org-1"
        suggestion={suggestion1}
        to="Crove"
        segments={SEGMENTS}
        refreshEpoch={0}
        onReplaced={NOOP}
        onDismiss={NOOP}
      />,
    );

    // Starts unticked: apply is disabled until human approves a line.
    const checkbox = container.querySelector('[role="checkbox"]')!;
    expect(checkbox.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      clickNode(checkbox);
    });

    // Double-clicking apply synchronously fires at most one replaceWord call.
    const applyBtn = container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line')!;
    await act(async () => {
      clickNode(applyBtn);
      clickNode(applyBtn);
    });
    expect(mockApi.replaceWordCalls).toHaveLength(1);

    // Reject apply -> triggers error-path wordMatches refetch #1 (still pending); stale rows hide while refetching.
    await act(async () => {
      failApply.reject(new Error('stale version'));
    });
    await flushAsync();
    expect(mockApi.wordMatchesCalls).toBe(1);
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).toBeNull();

    // Advance refreshEpoch -> triggers refetch #2; stale rows stay hidden until #2 settles.
    await render(
      <WordLookalikeCard
        meetingId="m1"
        orgScope="org-1"
        suggestion={suggestion1}
        to="Crove"
        segments={SEGMENTS}
        refreshEpoch={1}
        onReplaced={NOOP}
        onDismiss={NOOP}
      />,
    );
    expect(mockApi.wordMatchesCalls).toBe(2);
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).toBeNull();

    await act(async () => {
      epochRefetchDeferred.resolve({
        matches: [{ segmentId: 's2', occurrences: 2, version: 'v2-fresh' }],
        capped: false,
      });
    });
    await flushAsync();
    expect(container.textContent).toContain('Anh Thanh nói về Crôp, Crôp tốt');

    // Now resolve the stale error-path refetch #1: it MUST be ignored so s2 remains rendered.
    await act(async () => {
      errorRefetchDeferred.resolve({
        matches: [{ segmentId: 's1', occurrences: 1, version: 'v1-stale' }],
        capped: false,
      });
    });
    await flushAsync();
    expect(container.textContent).toContain('Anh Thanh nói về Crôp, Crôp tốt');
    expect(container.textContent).not.toContain('Crôp ra mắt hôm nay');

    // Also verify switching suggestion.token resets error/ticked/matchesData and unmounting during error refetch is safe.
    const unmountRefetch = createDeferred<WordMatchesPayload>();
    mockApi.wordMatchesHandler = () => unmountRefetch.promise;
    mockApi.replaceWordHandler = async () => {
      throw new Error('fail before unmount');
    };
    const suggestion2: TranscriptWordLookalike = {
      token: 'Cờ rớp',
      matches: [{ segmentId: 's1', occurrences: 1, version: 'v9' }],
      capped: false,
    };
    await render(
      <WordLookalikeCard
        meetingId="m1"
        orgScope="org-1"
        suggestion={suggestion2}
        to="Crove"
        segments={SEGMENTS}
        refreshEpoch={0}
        onReplaced={NOOP}
        onDismiss={NOOP}
      />,
    );
    // Error from suggestion1 was cleared and new suggestion2 starts unticked.
    expect(container.textContent).not.toContain('stale version');
    expect(container.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      clickNode(container.querySelector('[role="checkbox"]'));
    });
    await act(async () => {
      clickNode(container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line'));
    });
    await flushAsync();

    // Unmount before unmountRefetch resolves, then resolve it: must not throw or mutate state.
    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);
    await act(async () => {
      unmountRefetch.resolve({ matches: [{ segmentId: 's2', occurrences: 2, version: 'v-after-unmount' }], capped: false });
    });
    await flushAsync();
  });

  it('hides stale WordLookalikeCard rows while refreshEpoch or error refetch is in flight and clears refetching on early return (#10050)', async () => {
    const suggestion: TranscriptWordLookalike = {
      token: 'Cờ rốp',
      matches: [{ segmentId: 's1', occurrences: 1, version: 'v1' }],
      capped: false,
    };
    const epoch1Deferred = createDeferred<WordMatchesPayload>();
    const epoch2Deferred = createDeferred<WordMatchesPayload>();
    const errorDeferred = createDeferred<WordMatchesPayload>();
    let callIdx = 0;
    mockApi.wordMatchesHandler = () => {
      callIdx += 1;
      if (callIdx === 1) return epoch1Deferred.promise;
      if (callIdx === 2) return epoch2Deferred.promise;
      return errorDeferred.promise;
    };
    mockApi.replaceWordHandler = async () => {
      throw new Error('version drift');
    };

    const { container, render } = createMountedRoot();
    await render(
      <WordLookalikeCard
        meetingId="m1"
        orgScope="org-1"
        suggestion={suggestion}
        to="Crove"
        segments={SEGMENTS}
        refreshEpoch={0}
        onReplaced={NOOP}
        onDismiss={NOOP}
      />,
    );
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).not.toBeNull();

    // Advancing refreshEpoch hides stale rows immediately while wordMatches is in flight.
    await render(
      <WordLookalikeCard
        meetingId="m1"
        orgScope="org-1"
        suggestion={suggestion}
        to="Crove"
        segments={SEGMENTS}
        refreshEpoch={1}
        onReplaced={NOOP}
        onDismiss={NOOP}
      />,
    );
    expect(mockApi.wordMatchesCalls).toBe(1);
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).toBeNull();

    // Advancing refreshEpoch again supersedes epoch1; resolving stale epoch1 must NOT reveal stale rows early.
    await render(
      <WordLookalikeCard
        meetingId="m1"
        orgScope="org-1"
        suggestion={suggestion}
        to="Crove"
        segments={SEGMENTS}
        refreshEpoch={2}
        onReplaced={NOOP}
        onDismiss={NOOP}
      />,
    );
    expect(mockApi.wordMatchesCalls).toBe(2);
    await act(async () => {
      epoch1Deferred.resolve({
        matches: [{ segmentId: 's1', occurrences: 1, version: 'v1-stale' }],
        capped: false,
      });
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).toBeNull();

    // Resolving the latest epoch2 reveals fresh rows.
    await act(async () => {
      epoch2Deferred.resolve({
        matches: [{ segmentId: 's2', occurrences: 2, version: 'v2-fresh' }],
        capped: false,
      });
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).not.toBeNull();
    expect(container.textContent).toContain('Anh Thanh nói về Crôp, Crôp tốt');

    // Trigger apply.onError while refreshEpoch is 2 -> hides stale rows during error-recovery refetch.
    await act(async () => {
      clickNode(container.querySelector('[role="checkbox"]'));
    });
    await act(async () => {
      clickNode(container.querySelectorAll('button').find((b) => b.textContent === 'Fix 1 chosen line'));
    });
    await flushAsync();
    expect(mockApi.wordMatchesCalls).toBe(3);
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).toBeNull();

    // Resetting refreshEpoch to 0 hits the early-return path and clears refetching so the card cannot stick hidden.
    await render(
      <WordLookalikeCard
        meetingId="m1"
        orgScope="org-1"
        suggestion={suggestion}
        to="Crove"
        segments={SEGMENTS}
        refreshEpoch={0}
        onReplaced={NOOP}
        onDismiss={NOOP}
      />,
    );
    expect(container.querySelector('[data-testid="word-fix-lookalike"]')).not.toBeNull();
    expect(container.textContent).toContain('Anh Thanh nói về Crôp, Crôp tốt');

    // Late errorDeferred settlement after reset must be ignored.
    await act(async () => {
      errorDeferred.resolve({
        matches: [{ segmentId: 's1', occurrences: 1, version: 'v1-late' }],
        capped: false,
      });
    });
    await flushAsync();
    expect(container.textContent).toContain('Anh Thanh nói về Crôp, Crôp tốt');
    expect(container.textContent).not.toContain('Crôp ra mắt hôm nay');
  });

  it('deduplicates Vietnamese NFD vs NFC glossary terms accurately and renders unique useId title IDs with type=button across all cards', async () => {
    mockApi.orgData = { orgId: 'org-1', role: 'owner' };
    // Stored glossary term in NFD with different casing ("Đa\u0300 Na\u0306\u0303ng" vs NFC "Đà Nẵng").
    mockApi.glossaryTerms = [
      { id: 'g1', term: 'ĐA\u0300 NA\u0306\u0303NG', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    ];
    mockApi.wordMatchesHandler = async () => ({
      matches: [{ segmentId: 's1', occurrences: 1, version: 'v1' }],
      capped: false,
    });
    mockApi.lookalikesStatus = {
      meetingId: 'm1',
      available: true,
      reason: null,
      estimate: { inputTokens: 300, outputTokens: 50, cost: null },
    };
    mockApi.lookalikesHandler = async () => ({
      state: 'ready',
      errorCode: null,
      dropped: 0,
      suggestions: [
        { token: 'Cờ rốp', matches: [{ segmentId: 's1', occurrences: 1, version: 'v1' }], capped: false },
        { token: 'Cờ rớp', matches: [{ segmentId: 's2', occurrences: 2, version: 'v2' }], capped: false },
      ],
    });

    const { container, render } = createMountedRoot();
    // NFC "Đà Nẵng" matches NFD "ĐA\u0300 NA\u0306\u0303NG" -> glossary add card must NOT appear.
    await render(<WordFixOffer meetingId="m1" from="Da Nang" to={'Đà Nẵng'.normalize('NFC')} segments={SEGMENTS} onClose={NOOP} />);
    expect(container.querySelector('[data-testid="word-fix-glossary"]')).toBeNull();

    // Distinct term "Hòa Bình" is NOT in glossary -> glossary add card appears.
    await render(<WordFixOffer meetingId="m1" from="Hoa Binh" to={'Hòa Bình'.normalize('NFC')} segments={SEGMENTS} onClose={NOOP} />);
    expect(container.querySelector('[data-testid="word-fix-glossary"]')).not.toBeNull();

    // Explicitly trigger Vy look-alikes -> renders 2 lookalike cards with unique useId title IDs and all unticked.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="word-fix-ask-vy"]'));
    });
    await flushAsync();

    const sections = container.querySelectorAll('section');
    expect(sections).toHaveLength(3); // 1 Slice 1 list + 2 lookalike cards
    const labelledIds = sections.map((s) => s.getAttribute('aria-labelledby'));
    expect(labelledIds.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(labelledIds).size).toBe(3);
    expect(labelledIds).not.toContain('word-fix-title');
    expect(labelledIds).not.toContain('word-fix-lookalike-title-0');
    expect(labelledIds).not.toContain('word-fix-lookalike-title-1');

    // Every rendered button across the whole offer tree has explicit type="button" and >= 44px mobile touch target.
    const buttons = container.querySelectorAll('button');
    expect(buttons.length).toBeGreaterThan(0);
    for (const btn of buttons) {
      expect(btn.type || btn.getAttribute('type')).toBe('button');
      expect(btn.className).toContain('min-h-11');
    }
  });
});
