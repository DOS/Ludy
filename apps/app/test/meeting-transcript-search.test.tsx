// SPDX-License-Identifier: AGPL-3.0-only
// Meeting Detail transcript search, speaker filter chips, 1-click quote copy, and clickable action-item timestamps (#9662).
import { readFileSync } from 'node:fs';
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionItemView, MeetingResults as ResultsData, Transcript } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  aggregateSpeakers,
  copyTranscriptQuote,
  filterTranscriptSegments,
  foldSegmentWords,
  formatQuoteTimestamp,
  formatTranscriptQuote,
  parseSearchTerms,
  stepMatchIndex,
  textMatchesQuery,
} from '../src/lib/transcript-search.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  rpcCalls: [] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const meetingId = opts?.input?.meetingId;
            const key = meetingId ? [...path, meetingId] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const cached = state.client.getQueryData(key) ?? state.client.getQueryData(path);
                return cached !== undefined ? Promise.resolve(cached) : Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'call') {
          return async () => {
            state.rpcCalls.push(path.join('.'));
            return {};
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.client, errorMessage: String, extractMeetingTranscriptDocx: vi.fn() };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingTranscript } = await import('../src/components/meeting-transcript.tsx');
const { MeetingResults } = await import('../src/components/meeting-results.tsx');

const makeSegment = (
  id: string,
  startSeconds: number,
  speakerLabel: string,
  text: string,
  stage: 'draft' | 'published' = 'published',
): Transcript['segments'][number] => ({
  id,
  startSeconds,
  endSeconds: startSeconds + 5,
  speakerLabel,
  text,
  stage,
  corrected: false,
  source: 'ludy',
});

const makeItem = (id: string, over: Partial<ActionItemView> = {}): ActionItemView => ({
  id,
  stage: 'published',
  status: 'suggested',
  title: 'Gửi báo giá chính thức cho khách',
  who: 'Anh Nam',
  whoUserId: null,
  when: 'thứ Sáu',
  whenDate: '2026-12-25',
  transcriptSeconds: 125,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: false,
  suggestion: null,
  ...over,
});

function setInputValue(input: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (input.type === '') input.type = 'search';
  setter?.call(input, value);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
}

function seedTranscript(meetingId: string, transcript: Transcript): void {
  state.client.setQueryData(['meetings', 'transcript', 'get', meetingId], transcript);
  state.client.setQueryData(['meetings', 'transcript', 'status', meetingId], { meetingId, enabled: false, state: 'none', runId: null, errorCode: null });
  state.client.setQueryData(['meetings', 'transcript', 'redactCandidates', meetingId], { candidates: [], truncated: false });
  state.client.setQueryData(['meetings', 'highlight', 'list', meetingId], { highlights: [] });
  state.client.setQueryData(['meetings', 'translation', 'transcriptStatus', meetingId], { enabled: false, state: 'none', to: 'en', done: 0, total: 0, remaining: 0, errorCode: null });
  state.client.setQueryData(['meetings', 'translation', 'transcriptGet', meetingId], { meetingId, to: 'en', parts: [] });
  state.client.setQueryData(['meetings', 'get', meetingId], { id: meetingId, recorderUserId: 'u1', readers: [] });
  state.client.setQueryData(['org', 'get'], { members: [{ userId: 'u1', displayName: 'Chị Lan', email: 'lan@example.com' }] });
  state.client.setQueryData(['meetings', 'links', 'list', meetingId], []);
}

describe('transcript-search pure helpers (#9662)', () => {
  it('folds Vietnamese diacritics and đ/Đ with word-prefix AND semantics', () => {
    expect(parseSearchTerms('Báo giá hợp đồng')).toEqual(['bao', 'gia', 'hop', 'dong']);
    expect(parseSearchTerms('   !!!   ')).toEqual([]);
    expect(parseSearchTerms('a b c d e f g h i j')).toHaveLength(8);

    expect(textMatchesQuery('Báo giá 2.500.000đ một tháng cho hợp đồng mới', 'bao gia')).toBe(true);
    expect(textMatchesQuery('Báo giá 2.500.000đ một tháng cho hợp đồng mới', 'dong')).toBe(true);
    expect(textMatchesQuery('Hop dong da ky xong', 'đồng')).toBe(true);
    expect(textMatchesQuery('Deadline is next Friday', 'dead fri')).toBe(true);
    expect(textMatchesQuery('Báo giá gói chuẩn', 'bao gia hop')).toBe(false);
  });

  it('aggregates distinct speakers in first-appearance order with line counts', () => {
    const segments = [
      makeSegment('s1', 0, 'Chị Lan', 'Chào anh'),
      makeSegment('s2', 5, 'Anh Nam', 'Chào chị'),
      makeSegment('s3', 10, 'Chị Lan', 'Em gửi báo giá'),
      makeSegment('s4', 15, 'Khách Hương', 'Cảm ơn hai bạn'),
    ];
    expect(aggregateSpeakers(segments)).toEqual([
      { label: 'Chị Lan', count: 2 },
      { label: 'Anh Nam', count: 1 },
      { label: 'Khách Hương', count: 1 },
    ]);
  });

  it('combines L30 filter, speaker filter, and keyword search, and returns the original array when unfiltered', () => {
    const segments = [
      makeSegment('s1', 0, 'Chị Lan', 'Gói này giá bao nhiêu?'),
      makeSegment('s2', 5, 'Anh Nam', 'Báo giá 2.500.000đ một tháng'),
      makeSegment('s3', 10, 'Chị Lan', 'Báo giá 5.000.000đ gửi vào thứ Sáu'),
      makeSegment('s4', 15, 'Anh Nam', 'Cảm ơn chị'),
    ];
    // Zero-allocation fast path when no filter is active (#7712).
    expect(filterTranscriptSegments(segments, { lineFilter: null, speaker: null, query: '' })).toBe(segments);

    const preFolded = segments.map((s) => foldSegmentWords(s.text));
    const filtered = filterTranscriptSegments(
      segments,
      { lineFilter: 'figure', speaker: 'Chị Lan', query: 'bao gia' },
      preFolded,
    );
    expect(filtered.map((s) => s.id)).toEqual(['s3']);

    expect(
      filterTranscriptSegments(segments, { lineFilter: 'date', speaker: null, query: 'thu sau' }, preFolded).map((s) => s.id),
    ).toEqual(['s3']);
  });

  it('wraps match navigation indices cleanly in both directions', () => {
    expect(stepMatchIndex(0, 1, 3)).toBe(1);
    expect(stepMatchIndex(2, 1, 3)).toBe(0);
    expect(stepMatchIndex(0, -1, 3)).toBe(2);
    expect(stepMatchIndex(0, 1, 1)).toBe(0);
    expect(stepMatchIndex(0, 1, 0)).toBe(0);
  });

  it('formats [mm:ss] Speaker: text quotes cleanly and handles clipboard availability', async () => {
    expect(formatQuoteTimestamp(0)).toBe('00:00');
    expect(formatQuoteTimestamp(65.9)).toBe('01:05');
    expect(formatQuoteTimestamp(3725.4)).toBe('01:02:05');
    expect(formatQuoteTimestamp(-5)).toBe('00:00');
    expect(formatQuoteTimestamp(Number.NaN)).toBe('00:00');

    expect(formatTranscriptQuote({ startSeconds: 65.4, speakerLabel: 'Anh Nam', text: 'Báo giá 2.500.000đ' })).toBe(
      '[01:05] Anh Nam: Báo giá 2.500.000đ',
    );
    expect(formatTranscriptQuote({ startSeconds: 5, speakerLabel: '  ', text: 'Ghi chú' })).toBe('[00:05] Ghi chú');

    const written: string[] = [];
    expect(await copyTranscriptQuote('[01:05] Anh Nam: Báo giá', { writeText: async (t) => void written.push(t) })).toBe(true);
    expect(written).toEqual(['[01:05] Anh Nam: Báo giá']);
    expect(await copyTranscriptQuote('x', undefined)).toBe(false);
    expect(await copyTranscriptQuote('x', { writeText: async () => Promise.reject(new Error('denied')) })).toBe(false);
  });
});

describe('MeetingTranscript search, speaker filter chips, and 1-click quote copy (#9662)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.rpcCalls.length = 0;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    state.client.clear();
    vi.useRealTimers();
  });

  it('hides speaker filter chips when fewer than 2 distinct speakers exist', () => {
    state.client.clear();
    seedTranscript('m-single', {
      meetingId: 'm-single',
      isRecorder: false,
      stage: 'published',
      segments: [
        makeSegment('s1', 0, 'Chị Lan', 'Xin chào'),
        makeSegment('s2', 5, 'Chị Lan', 'Báo giá mới'),
      ],
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MeetingTranscript meetingId="m-single" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).not.toContain('data-testid="transcript-speaker-filters"');
    expect(html).toContain('data-testid="transcript-search-input"');
    expect(html.match(/data-testid="transcript-copy-quote"/g)).toHaveLength(2);
  });

  it('supports diacritic-insensitive search, Prev/Next navigation, combined speaker+L30+keyword filters, Show in context, and meeting-switch reset', async () => {
    state.client.clear();
    state.rpcCalls.length = 0;
    const m1Transcript: Transcript = {
      meetingId: 'm1',
      isRecorder: true,
      stage: 'draft',
      segments: [
        makeSegment('s1', 0, 'Chị Lan', 'Chào anh, báo giá gói cơ bản là 2.500.000đ nhé?', 'draft'),
        makeSegment('s2', 65, 'Anh Nam', 'Báo giá mới sẽ gửi trước thứ Sáu <img src=x onerror=alert(1)>', 'draft'),
        makeSegment('s3', 130, 'Chị Lan', 'Hợp đồng này có cần ký lại không?', 'draft'),
        makeSegment('s4', 195, 'Anh Nam', 'Không cần đâu chị, báo giá cũ giữ nguyên.', 'draft'),
      ],
    };
    const m2Transcript: Transcript = {
      meetingId: 'm2',
      isRecorder: false,
      stage: 'published',
      segments: [
        makeSegment('m2-s1', 10, 'Khách Hương', 'Chốt tiến độ tuần sau.', 'published'),
        makeSegment('m2-s2', 20, 'Anh Nam', 'Vâng chị.', 'published'),
      ],
    };
    seedTranscript('m1', m1Transcript);
    seedTranscript('m2', m2Transcript);

    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderMeeting = async (meetingId: string, locale: 'vi' | 'en' = 'vi') => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale={locale} messages={catalog(locale)}>
              <MeetingTranscript meetingId={meetingId} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderMeeting('m1', 'vi');

    // Speaker chips show when >= 2 speakers exist, with display names and line counts.
    const speakerBar = container.querySelector('[data-testid="transcript-speaker-filters"]');
    expect(speakerBar).not.toBeNull();
    const speakerChips = container.querySelectorAll('[data-testid="transcript-speaker-filter"]');
    expect(speakerChips).toHaveLength(2);
    expect(speakerChips[0]?.textContent).toBe('Chị Lan (2)');
    expect(speakerChips[1]?.textContent).toBe('Anh Nam (2)');
    expect(speakerChips[0]?.getAttribute('aria-pressed')).toBe('false');
    expect(speakerChips[0]?.className).toContain('max-md:min-h-11');

    // Diacritic-insensitive search: "bao gia" matches s1, s2, s4 (3 lines), highlights with <mark>, no raw HTML injection.
    const searchInput = container.querySelector('[data-testid="transcript-search-input"]');
    expect(searchInput).not.toBeNull();
    await act(async () => {
      setInputValue(searchInput!, 'bao gia');
    });

    const matchedLines = container.querySelectorAll('[data-testid="transcript-line"]');
    expect(matchedLines).toHaveLength(3);
    expect(container.querySelector('[data-testid="transcript-search-count"]')?.textContent).toBe('1 / 3');
    expect(container.querySelectorAll('[data-testid="transcript-search-mark"]').length).toBeGreaterThanOrEqual(6);
    // Raw HTML payload stays plain text inside <p>, never injected as an <img> element.
    expect(container.querySelector('img')).toBeNull();
    // Merge-up buttons must be hidden while filtered so non-adjacent lines cannot be merged.
    expect(container.querySelectorAll('[data-testid="transcript-merge-up"]')).toHaveLength(0);

    // WCAG 2.5.3: Prev, Next, Clear buttons have aria-label starting with visible label and 44px mobile touch targets.
    const prevBtn = container.querySelector('[data-testid="transcript-search-prev"]');
    const nextBtn = container.querySelector('[data-testid="transcript-search-next"]');
    const clearBtn = container.querySelector('[data-testid="transcript-search-clear"]');
    expect(prevBtn?.getAttribute('aria-label')?.startsWith(viMessages.meetings.transcript.search.prev)).toBe(true);
    expect(nextBtn?.getAttribute('aria-label')?.startsWith(viMessages.meetings.transcript.search.next)).toBe(true);
    expect(clearBtn?.getAttribute('aria-label')?.startsWith(viMessages.meetings.transcript.search.clear)).toBe(true);
    expect(prevBtn?.className).toContain('max-md:min-h-11');
    expect(nextBtn?.className).toContain('max-md:min-h-11');
    expect(clearBtn?.className).toContain('max-md:min-h-11');

    // Step Next / Prev and verify scrollIntoView is invoked on active match.
    const scrolled: FakeDomNode[] = [];
    for (const li of matchedLines) {
      (li as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {
        scrolled.push(li);
      };
    }
    expect(matchedLines[0]?.getAttribute('data-search-match-active')).toBe('true');

    await act(async () => {
      nextBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="transcript-search-count"]')?.textContent).toBe('2 / 3');
    expect(container.querySelectorAll('[data-testid="transcript-line"]')[1]?.getAttribute('data-search-match-active')).toBe('true');
    expect(scrolled).toHaveLength(1);

    await act(async () => {
      prevBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="transcript-search-count"]')?.textContent).toBe('1 / 3');

    // Combine keyword search ("bao gia") + speaker chip ("Anh Nam") + L30 chip ("date") -> narrows to s2 only.
    await act(async () => {
      speakerChips[1]?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(speakerChips[1]?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="transcript-line"]')).toHaveLength(2);
    expect(container.querySelector('[data-testid="transcript-search-count"]')?.textContent).toBe('1 / 2');

    const dateChip = container.querySelector('[data-testid="transcript-filter-date"]');
    await act(async () => {
      dateChip?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelectorAll('[data-testid="transcript-line"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="transcript-search-count"]')?.textContent).toBe('1 / 1');

    // "Show in context" clears keyword + speaker + L30 filters and jumps to full transcript focusing s2.
    const showInContextBtn = container.querySelector('[data-testid="transcript-show-in-context"]');
    expect(showInContextBtn).not.toBeNull();
    await act(async () => {
      showInContextBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const allLinesAfterShow = container.querySelectorAll('[data-testid="transcript-line"]');
    expect(allLinesAfterShow).toHaveLength(4);
    expect(allLinesAfterShow[1]?.getAttribute('data-focused')).toBe('true');
    expect(container.querySelector('[data-testid="transcript-search-input"]')?.value).toBe('');
    expect(container.querySelectorAll('[data-testid="transcript-speaker-filter"]')[1]?.getAttribute('aria-pressed')).toBe('false');

    // Re-apply a speaker filter and keyword, then switch meetings -> state must reset cleanly (tenancy/meeting switch).
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="transcript-search-input"]')!, 'hop dong');
    });
    expect(container.querySelectorAll('[data-testid="transcript-line"]')).toHaveLength(1);

    await renderMeeting('m2', 'vi');
    expect(container.querySelector('[data-testid="transcript-search-input"]')?.value).toBe('');
    expect(container.querySelectorAll('[data-testid="transcript-line"]')).toHaveLength(2);
    // Zero backend RPC calls invoked during client-side search & filtering.
    expect(state.rpcCalls).toEqual([]);
  });

  it('copies [mm:ss] Speaker: text on 1 click for both draft and published lines with aria-live confirmation and graceful clipboard failure', async () => {
    state.client.clear();
    state.rpcCalls.length = 0;
    seedTranscript('m-copy', {
      meetingId: 'm-copy',
      isRecorder: true,
      stage: 'draft',
      segments: [
        makeSegment('d1', 65.4, 'Anh Nam', 'Báo giá 2.500.000đ một tháng', 'draft'),
        makeSegment('p1', 3725, 'Chị Lan', 'Chốt gửi hợp đồng thứ Sáu', 'published'),
      ],
    });

    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const copiedTexts: string[] = [];
    let shouldFailClipboard = false;
    const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            if (shouldFailClipboard) throw new Error('permission denied');
            copiedTexts.push(text);
          },
        },
      },
    });

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <MeetingTranscript meetingId="m-copy" />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      const copyBtns = container.querySelectorAll('[data-testid="transcript-copy-quote"]');
      expect(copyBtns).toHaveLength(2);
      expect(copyBtns[0]?.textContent).toBe(en.meetings.transcript.copyQuote);
      expect(copyBtns[0]?.getAttribute('aria-label')).toBe('Copy quote at 1:05');
      expect(copyBtns[0]?.className).toContain('max-md:min-h-11');

      // Copy draft line.
      await act(async () => {
        copyBtns[0]?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await flushMicrotasks();
      });
      expect(copiedTexts).toEqual(['[01:05] Anh Nam: Báo giá 2.500.000đ một tháng']);
      expect(container.querySelectorAll('[data-testid="transcript-copy-quote"]')[0]?.textContent).toBe(en.meetings.transcript.copiedQuote);
      expect(container.querySelector('[data-testid="transcript-copy-status"]')?.textContent).toBe('Copied quote at 1:05.');

      // Copy published line (>= 1 hour).
      await act(async () => {
        copyBtns[1]?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await flushMicrotasks();
      });
      expect(copiedTexts[1]).toBe('[01:02:05] Chị Lan: Chốt gửi hợp đồng thứ Sáu');
      expect(container.querySelector('[data-testid="transcript-copy-status"]')?.textContent).toBe('Copied quote at 1:02:05.');

      // Graceful failure announcement when clipboard rejects.
      shouldFailClipboard = true;
      await act(async () => {
        copyBtns[0]?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="transcript-copy-status"]')?.textContent).toBe(en.meetings.transcript.quoteCopyFailed);
      expect(state.rpcCalls).toEqual([]);
    } finally {
      if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
      else delete (globalThis as Record<string, unknown>).navigator;
    }
  });

  it('supports Enter/Shift+Enter/Escape keyboard search navigation with IME guard and 0-match filter reset', async () => {
    state.client.clear();
    seedTranscript('m-kbd', {
      meetingId: 'm-kbd',
      isRecorder: false,
      stage: 'published',
      segments: [
        makeSegment('k1', 0, 'Chị Lan', 'Báo giá đợt một là 2.500.000đ', 'published'),
        makeSegment('k2', 30, 'Anh Nam', 'Báo giá đợt hai là 3.000.000đ', 'published'),
      ],
    });

    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingTranscript meetingId="m-kbd" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const input = container.querySelector('[data-testid="transcript-search-input"]')!;
    await act(async () => {
      setInputValue(input, 'bao gia');
    });
    expect(container.querySelector('[data-testid="transcript-search-count"]')?.textContent).toBe('1 / 2');

    // IME composing Enter must not step matches.
    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="transcript-search-count"]')?.textContent).toBe('1 / 2');

    // Plain Enter steps forward; Shift+Enter steps backward.
    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: false, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="transcript-search-count"]')?.textContent).toBe('2 / 2');

    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: true, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="transcript-search-count"]')?.textContent).toBe('1 / 2');

    // Escape clears search query.
    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(input.value).toBe('');

    // 0-match search displays Reset filters button and recovers cleanly on click.
    await act(async () => {
      setInputValue(input, 'khongtontai');
    });
    expect(container.querySelector('[data-testid="transcript-search-count"]')?.textContent).toBe(viMessages.meetings.transcript.search.noMatches);
    const resetBtn = container.querySelector('[data-testid="transcript-filters-reset"]');
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(input.value).toBe('');
    expect(container.querySelectorAll('[data-testid="transcript-line"]')).toHaveLength(2);
  });

  it('maintains VI/EN key parity and zero em dashes across all new transcript & action-item strings', () => {
    const flatten = (o: Record<string, unknown>, prefix = ''): [string, string][] =>
      Object.entries(o).flatMap(([k, v]) =>
        typeof v === 'object' && v !== null
          ? flatten(v as Record<string, unknown>, `${prefix}${k}.`)
          : [[`${prefix}${k}`, String(v)]],
      );
    const enSearch = flatten(en.meetings.transcript.search);
    const viSearch = flatten(viMessages.meetings.transcript.search);
    expect(viSearch.map(([k]) => k).sort()).toEqual(enSearch.map(([k]) => k).sort());

    const enSpeakers = flatten(en.meetings.transcript.speakerFilters);
    const viSpeakers = flatten(viMessages.meetings.transcript.speakerFilters);
    expect(viSpeakers.map(([k]) => k).sort()).toEqual(enSpeakers.map(([k]) => k).sort());

    for (const [, text] of [...enSearch, ...viSearch, ...enSpeakers, ...viSpeakers]) {
      expect(text).not.toMatch(/[–—]/);
    }
    expect(en.meetings.results.jumpToTranscript).toContain('{time}');
    expect(viMessages.meetings.results.jumpToTranscript).toContain('{time}');
    expect(en.meetings.results.jumpToTranscript).not.toMatch(/[–—]/);
    expect(viMessages.meetings.results.jumpToTranscript).not.toMatch(/[–—]/);
  });
});

describe('MeetingResults clickable action-item timestamps (#9662)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    state.client.clear();
  });

  function seedResults(items: ActionItemView[]): void {
    const payload: ResultsData = {
      meetingId: 'm1',
      isRecorder: false,
      draft: null,
      published: {
        id: 'r1',
        feature: 'manual',
        stage: 'published',
        summary: 'Tóm tắt ngắn gọn',
        decisions: ['Chốt báo giá'],
        tainted: false,
      },
      items,
      transcriptDraft: 0,
      transcriptUnread: 0,
      transcriptUnreadKey: '',
    };
    state.client.setQueryData(['meetings', 'results', 'get', 'm1'], payload);
    state.client.setQueryData(['meetings', 'results', 'get'], payload);
    state.client.setQueryData(['org', 'get'], { members: [], role: 'member' });
    state.client.setQueryData(['me', 'get'], { userId: 'u1' });
    state.client.setQueryData(['chart', 'get'], { positions: [] });
  }

  it('renders action-item timestamp as an accessible jump button when onJump is provided and triggers onJump(seconds)', async () => {
    state.client.clear();
    seedResults([
      makeItem('i1', { transcriptSeconds: 125 }),
      makeItem('i2', { transcriptSeconds: null }),
    ]);

    const jumped: number[] = [];
    const body = domHarness.installScopedDom();
    (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingResults meetingId="m1" readers={[]} onJump={(sec) => jumped.push(sec)} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const jumpBtns = container.querySelectorAll('[data-testid="action-item-timestamp-jump"]');
    expect(jumpBtns).toHaveLength(1);
    expect(jumpBtns[0]?.textContent).toBe('2:05');
    expect(jumpBtns[0]?.getAttribute('aria-label')).toBe(viMessages.meetings.results.jumpToTranscript.replace('{time}', '2:05'));
    expect(jumpBtns[0]?.className).toContain('max-md:min-h-11');

    await act(async () => {
      jumpBtns[0]?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(jumped).toEqual([125]);
  });

  it('falls back to a non-interactive span when onJump is omitted', () => {
    state.client.clear();
    seedResults([makeItem('i1', { transcriptSeconds: 125 })]);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MeetingResults meetingId="m1" readers={[]} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).not.toContain('data-testid="action-item-timestamp-jump"');
    expect(html).toContain('<span class="font-mono">2:05</span>');
  });

  it('wires onJump={jumpTo} from MeetingDetailPage into MeetingResults', () => {
    const source = readFileSync(new URL('../src/routes/meeting-detail.tsx', import.meta.url), 'utf8');
    const element = /<MeetingResults\b[\s\S]*?\n\s*\/>/.exec(source)?.[0] ?? '';
    expect(element).toContain('onJump={jumpTo}');
  });
});
