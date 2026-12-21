// SPDX-License-Identifier: AGPL-3.0-only
// The search box and the hits on the meetings screen (L2, #2589, #10631), in Vietnamese and English:
// SSR rendering, pure helper unit checks, and mounted DOM regressions for org-switch state isolation,
// Vietnamese IME submit guard, Unicode/bidi sanitization, copy-quote lock & unmount safety, paging clamp
// with busy disabling, invalid timestamp/date hardening, unique useId() DOM IDs, and scoped aria-live.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MEETING_SEARCH_HITS_MAX,
  MEETING_SEARCH_QUERY_MAX,
  type MeetingSearchResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const searchMock = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  calls: [] as Array<Record<string, unknown>>,
  handler: null as null | ((input: Record<string, unknown>) => Promise<MeetingSearchResult>),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  searchMock.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const input = opts?.input ?? {};
            return {
              queryKey: [...path, JSON.stringify(input)],
              queryFn: async () => {
                searchMock.calls.push(input);
                if (searchMock.handler) return searchMock.handler(input);
                return Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: searchMock.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});
vi.mock('../src/i18n/provider.tsx', () => ({ useFormat: () => ({ date: (v: string) => `date:${v.slice(0, 10)}` }) }));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, search, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string>; search?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: `${to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '')}?seg=${search?.seg ?? ''}`, ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingSearch,
  SEARCH_PAGE,
  SearchResults,
  clampSearchOffset,
  cleanSearchText,
  safeFormatDate,
  safeSeconds,
} = await import('../src/components/meeting-search.tsx');

const hit = (over: Partial<MeetingSearchResult['hits'][number]> = {}): MeetingSearchResult['hits'][number] => ({
  meetingId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b',
  meetingTitle: 'Họp báo giá',
  heldAt: '2026-11-10T03:00:00.000Z',
  segmentId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c',
  startSeconds: 72,
  speakerLabel: 'Lan',
  text: 'Anh Tuấn đề nghị chiết khấu 5% cho đơn đầu',
  stage: 'published',
  ...over,
});

function render(node: ReactNode, locale: 'en' | 'vi') {
  return renderToStaticMarkup(
    <QueryClientProvider client={searchMock.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'search';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode | null | undefined): void {
  if (!form) throw new Error('Expected form node to submit');
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('the search box', () => {
  it('shows the label, the placeholder and the note in both languages, and no result before a search', () => {
    const vn = render(<MeetingSearch slug="acme" />, 'vi');
    expect(vn).toContain('Tìm trong nội dung các cuộc họp');
    expect(vn).toContain('Gõ không dấu cũng tìm được');
    expect(vn).toContain('type="search"');
    expect(vn).not.toContain('meeting-search-hit');
    const eng = render(<MeetingSearch slug="acme" />, 'en');
    expect(eng).toContain('Search inside meetings');
    expect(eng).toContain('Typing without Vietnamese marks works too');
    expect(eng).not.toContain('Xóa kết quả');
  });

  it('assigns unique DOM IDs across two simultaneously rendered MeetingSearch instances and keeps aria-live off the results wrapper', () => {
    const html = render(
      <>
        <MeetingSearch slug="acme" />
        <MeetingSearch slug="beta" />
      </>,
      'vi',
    );
    const inputIds = [...html.matchAll(/\sid="(meeting-content-search-input-[^"]+)"/g)].map((m) => m[1]);
    const labelIds = [...html.matchAll(/\sid="(meeting-content-search-label-[^"]+)"/g)].map((m) => m[1]);
    expect(inputIds).toHaveLength(2);
    expect(labelIds).toHaveLength(2);
    expect(inputIds[0]).not.toBe(inputIds[1]);
    expect(labelIds[0]).not.toBe(labelIds[1]);
    expect(html).toContain(`for="${inputIds[0]}"`);
    expect(html).toContain(`for="${inputIds[1]}"`);
    expect(html).toContain(`aria-labelledby="${labelIds[0]}"`);
    expect(html).toContain(`aria-labelledby="${labelIds[1]}"`);
    expect(html).not.toMatch(/data-testid="meeting-search-results"[^>]*aria-live/);
    expect(html).not.toMatch(/aria-live="polite"[^>]*data-testid="meeting-search-results"/);
  });
});

describe('the hits', () => {
  const page = { hits: [hit(), hit({ segmentId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d', stage: 'draft', startSeconds: 3725, text: 'Nháp: chiết khấu cho Hà' })], hasMore: false, capped: false };
  it('shows the meeting, date, time, speaker and the line with the typed words marked, linked to the transcript line', () => {
    const html = render(<SearchResults slug="acme" result={page} typed="chiet khau" page={1} onPage={() => {}} />, 'vi');
    expect(html).toContain('Họp báo giá');
    expect(html).toContain('date:2026-11-10');
    expect(html).toContain('1:12');
    expect(html).toContain('1:02:05');
    expect(html).toContain('Lan');
    expect(html).toContain('<mark');
    expect(html).toMatch(/<mark[^>]*>chiết<\/mark>/);
    expect(html).toMatch(/<mark[^>]*>khấu<\/mark>/);
    expect(html).toContain('href="/acme/meetings/0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b?seg=0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c"');
    // The link's name is its content (meeting, line, speaker), not a fixed label.
    expect(html).not.toContain('aria-label');
    // Concise summary carries polite live status instead of the outer results wrapper.
    expect(html).toMatch(/role="status"[^>]*aria-live="polite"[^>]*data-testid="meeting-search-summary"/);
    // A draft line is marked as the member's own; a published one is not.
    expect(html.match(/Bản nháp của bạn/g)).toHaveLength(1);
    expect(html).not.toContain('Trang trước');
  });
  it('says so in both languages when nothing was found', () => {
    const none = { hits: [], hasMore: false, capped: false };
    const viNone = render(<SearchResults slug="acme" result={none} typed="zzz" page={1} onPage={() => {}} />, 'vi');
    expect(viNone).toContain('Không thấy dòng nào có các từ này');
    expect(viNone).toMatch(/role="status"[^>]*aria-live="polite"[^>]*data-testid="meeting-search-none"/);
    expect(render(<SearchResults slug="acme" result={none} typed="zzz" page={1} onPage={() => {}} />, 'en')).toContain('No line with these words');
  });
  it('shows the paging when there is a next page or a previous one, and the cap note at the cap', () => {
    const more = render(<SearchResults slug="acme" result={{ ...page, hasMore: true }} typed="chiet" page={1} onPage={() => {}} />, 'en');
    expect(more).toContain('Next page');
    expect(more).toContain('Page 1');
    expect(more).toMatch(/Previous page[^>]*>|disabled[^>]*>Previous page/);
    const capped = render(<SearchResults slug="acme" result={{ ...page, hasMore: true, capped: true }} typed="chiet" page={10} onPage={() => {}} />, 'en');
    expect(capped).toContain('Only the first 200 results are shown');
    expect(capped).toContain('Page 10');
    // At the cap there is nothing after it: Next is disabled.
    expect(capped).toMatch(/<button[^>]*disabled[^>]*>Next page<\/button>/);
  });
  it('disables both pagination buttons while busy is true and guards malformed timestamps and dates', () => {
    const busyHtml = render(
      <SearchResults slug="acme" result={{ ...page, hasMore: true }} typed="chiet" page={2} busy onPage={() => {}} />,
      'en',
    );
    expect(busyHtml).toMatch(/<button[^>]*disabled[^>]*>Previous page<\/button>/);
    expect(busyHtml).toMatch(/<button[^>]*disabled[^>]*>Next page<\/button>/);

    const malformed = {
      hits: [
        hit({ startSeconds: Number.NaN, heldAt: 'not-a-date' }),
        hit({
          segmentId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5e',
          startSeconds: -42,
          heldAt: '   ',
        }),
        hit({
          segmentId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5f',
          startSeconds: Number.POSITIVE_INFINITY,
          heldAt: '',
        }),
      ],
      hasMore: false,
      capped: false,
    };
    const safeHtml = render(<SearchResults slug="acme" result={malformed} typed="chiet" page={1} onPage={() => {}} />, 'vi');
    expect(safeHtml).not.toContain('NaN');
    expect(safeHtml).not.toContain('Infinity');
    expect(safeHtml).not.toContain('date:not-a-date');
    expect(safeHtml).not.toContain('aria-label');
    expect(safeHtml.match(/>0:00</g)?.length).toBeGreaterThanOrEqual(3);
  });
});

describe('MeetingSearch hardening helpers (#10631)', () => {
  it('strips control, NUL, and bidi format chars, normalizes NFC, and respects max UTF-16 length', () => {
    expect(cleanSearchText('\u0000\u202Echiết\n\tkhấu\u200B\u200F')).toBe('chiết khấu');
    expect(cleanSearchText('\u0000a\u200B')).toBe('a');
    expect(Array.from(cleanSearchText('a\u0301'))).toHaveLength(1);
    expect(Array.from(cleanSearchText('🔥'))).toHaveLength(1);
    const overMax = '🔥'.repeat(MEETING_SEARCH_QUERY_MAX);
    const clipped = cleanSearchText(overMax);
    expect(clipped.length).toBeLessThanOrEqual(MEETING_SEARCH_QUERY_MAX);
    expect(clipped.length % 2).toBe(0);
  });

  it('clamps seconds, dates, and paging offsets safely', () => {
    expect(safeSeconds(72)).toBe(72);
    expect(safeSeconds(0)).toBe(0);
    expect(safeSeconds(-5)).toBe(0);
    expect(safeSeconds(Number.NaN)).toBe(0);
    expect(safeSeconds(Number.POSITIVE_INFINITY)).toBe(0);

    expect(safeFormatDate('2026-11-10T03:00:00.000Z', (v) => `ok:${v.slice(0, 10)}`)).toBe('ok:2026-11-10');
    expect(safeFormatDate('', (v) => v)).toBe('');
    expect(safeFormatDate('not-a-date', (v) => v)).toBe('');
    expect(safeFormatDate('2026-11-10T03:00:00.000Z', () => {
      throw new Error('boom');
    })).toBe('');

    const maxOffset = MEETING_SEARCH_HITS_MAX - SEARCH_PAGE;
    expect(clampSearchOffset(-40)).toBe(0);
    expect(clampSearchOffset(Number.NaN)).toBe(0);
    expect(clampSearchOffset(40)).toBe(40);
    expect(clampSearchOffset(maxOffset + 100)).toBe(maxOffset);
  });
});

describe('MeetingSearch & SearchResults mounted DOM regressions (#10631)', () => {
  const domHarness = createScopedDomHarness(() => {
    searchMock.client.clear();
    searchMock.calls.length = 0;
    searchMock.handler = null;
  });
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function stubClipboard(writeText: (text: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          root.render(
            <StrictMode>
              <QueryClientProvider client={searchMock.client}>
                <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                  {nextNode}
                </IntlProvider>
              </QueryClientProvider>
            </StrictMode>,
          );
        });
      },
    };
  }

  it('tears down typed text, asked results, and tooShort state immediately on org slug switch', async () => {
    searchMock.handler = async () => ({
      hits: [hit({ meetingTitle: 'Họp riêng Org A' })],
      hasMore: false,
      capped: false,
    });

    const view = mount(<MeetingSearch slug="org-a" />);
    await view.render();

    const inputA = view.container.querySelector('input[type="search"]')!;
    const formA = view.container.querySelector('form')!;
    await act(async () => {
      setFieldValue(inputA, 'chiết khấu');
    });
    await act(async () => {
      submitForm(formA);
      await flushMicrotasks();
    });

    const hitsA = view.container.querySelectorAll('[data-testid="meeting-search-hit"]');
    expect(hitsA).toHaveLength(1);
    expect(hitsA[0]?.getAttribute('href')).toContain('/org-a/meetings/');

    // Also trigger tooShort while org A results are displayed so org switch proves all three states reset.
    await act(async () => {
      setFieldValue(inputA, 'a');
    });
    await act(async () => {
      submitForm(formA);
    });
    expect(view.container.querySelector('[data-slot="alert"]')).not.toBeNull();

    // Switch org slug -> text, results, tooShort alert, and org A links vanish synchronously with zero org B hits rendered.
    await view.render(<MeetingSearch slug="org-b" />);
    expect(view.container.querySelector('input[type="search"]')?.value).toBe('');
    expect(view.container.querySelectorAll('[data-testid="meeting-search-hit"]')).toHaveLength(0);
    expect(view.container.textContent).not.toContain('Họp riêng Org A');
    expect(view.container.querySelector('[data-slot="alert"]')).toBeNull();

    // Re-running the same query in org B fetches fresh org B results rather than reusing org A cache.
    searchMock.handler = async () => ({
      hits: [hit({ meetingTitle: 'Họp của Org B' })],
      hasMore: false,
      capped: false,
    });
    const inputB = view.container.querySelector('input[type="search"]')!;
    const formB = view.container.querySelector('form')!;
    await act(async () => {
      setFieldValue(inputB, 'chiết khấu');
    });
    await act(async () => {
      submitForm(formB);
      await flushMicrotasks();
    });
    expect(searchMock.calls).toHaveLength(2);
    const hitsB = view.container.querySelectorAll('[data-testid="meeting-search-hit"]');
    expect(hitsB).toHaveLength(1);
    expect(hitsB[0]?.getAttribute('href')).toContain('/org-b/meetings/');
    expect(view.container.textContent).toContain('Họp của Org B');
    expect(view.container.textContent).not.toContain('Họp riêng Org A');
  });

  it('guards Vietnamese IME Enter submission, strips control/bidi chars, counts Unicode code points, and clears tooShort on edit', async () => {
    searchMock.handler = async () => ({ hits: [hit()], hasMore: false, capped: false });

    const view = mount(<MeetingSearch slug="acme" />);
    await view.render();

    const input = view.container.querySelector('input[type="search"]')!;
    const form = view.container.querySelector('form')!;
    await act(async () => {
      setFieldValue(input, 'chiết khấu');
    });

    // Pressing Enter while composing must call preventDefault() and form submit during composition must be ignored.
    let enterAllowed = true;
    await act(async () => {
      input.dispatchEvent({ type: 'compositionstart', bubbles: true });
      enterAllowed = input.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        isComposing: true,
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      });
      submitForm(form);
      await flushMicrotasks();
    });
    expect(enterAllowed).toBe(false);
    expect(searchMock.calls).toHaveLength(0);

    // End composition -> submitting control+1 char or a single 2-code-unit emoji shows tooShort with 0 RPCs.
    await act(async () => {
      input.dispatchEvent({ type: 'compositionend', bubbles: true });
      setFieldValue(input, '\u0000a\u200B');
    });
    await act(async () => {
      submitForm(form);
    });
    expect(view.container.textContent).toContain(viMessages.meetings.contentSearch.tooShort);
    expect(searchMock.calls).toHaveLength(0);

    // Editing input clears tooShort immediately.
    await act(async () => {
      setFieldValue(input, '🔥');
    });
    expect(view.container.textContent).not.toContain(viMessages.meetings.contentSearch.tooShort);

    // Single emoji (UTF-16 length 2, Unicode code points 1) still triggers tooShort.
    await act(async () => {
      submitForm(form);
    });
    expect(view.container.textContent).toContain(viMessages.meetings.contentSearch.tooShort);
    expect(searchMock.calls).toHaveLength(0);

    // Submitting a query with bidi/control chars sends the cleaned query and clears tooShort.
    await act(async () => {
      setFieldValue(input, '\u202Echiết\u0000 khấu\u200F');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(view.container.textContent).not.toContain(viMessages.meetings.contentSearch.tooShort);
    expect(searchMock.calls).toHaveLength(1);
    expect(searchMock.calls[0]?.q).toBe('chiết khấu');
  });

  it('clamps paging offsets and disables pagination while a page fetch is in flight', async () => {
    const page2 = createDeferred<MeetingSearchResult>();
    let req = 0;
    searchMock.handler = async (input) => {
      req += 1;
      if (req === 1) return { hits: [hit()], hasMore: true, capped: false };
      if (input.offset === SEARCH_PAGE) return page2.promise;
      return { hits: [hit()], hasMore: true, capped: false };
    };

    const view = mount(<MeetingSearch slug="acme" />);
    await view.render();

    const input = view.container.querySelector('input[type="search"]')!;
    const form = view.container.querySelector('form')!;
    await act(async () => {
      setFieldValue(input, 'chiết khấu');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });
    expect(searchMock.calls).toEqual([{ q: 'chiết khấu', limit: SEARCH_PAGE, offset: 0 }]);

    // Rapid double-click on Next in the same tick fires only offset=20 and never skips to offset=40.
    const nextBtn = () => view.container.querySelector('[data-testid="meeting-search-next"]')!;
    const prevBtn = () => view.container.querySelector('[data-testid="meeting-search-prev"]')!;
    await act(async () => {
      clickNode(nextBtn());
      clickNode(nextBtn());
      await flushMicrotasks();
    });
    expect(searchMock.calls).toHaveLength(2);
    expect(searchMock.calls[1]?.offset).toBe(SEARCH_PAGE);

    // While page 2 is still fetching, both Previous and Next are disabled and clicks are ignored.
    expect(prevBtn().disabled).toBe(true);
    expect(nextBtn().disabled).toBe(true);
    await act(async () => {
      clickNode(nextBtn());
      clickNode(prevBtn());
    });
    expect(searchMock.calls).toHaveLength(2);

    // Resolve page 2 -> controls re-enable cleanly.
    await act(async () => {
      page2.resolve({ hits: [hit({ segmentId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a59' })], hasMore: true, capped: false });
      await flushMicrotasks();
    });
    expect(prevBtn().disabled).toBe(false);
    expect(nextBtn().disabled).toBe(false);

    // Walk to the max offset (180 = MEETING_SEARCH_HITS_MAX - SEARCH_PAGE); clicking Next at max offset stays clamped at 180.
    searchMock.handler = async () => ({ hits: [hit()], hasMore: true, capped: false });
    for (let step = 2; step < MEETING_SEARCH_HITS_MAX / SEARCH_PAGE; step += 1) {
      await act(async () => {
        clickNode(nextBtn());
        await flushMicrotasks();
      });
    }
    const maxOffset = MEETING_SEARCH_HITS_MAX - SEARCH_PAGE;
    expect(searchMock.calls[searchMock.calls.length - 1]?.offset).toBe(maxOffset);
    const countAtCap = searchMock.calls.length;
    await act(async () => {
      clickNode(nextBtn());
      await flushMicrotasks();
    });
    expect(searchMock.calls).toHaveLength(countAtCap);
  });

  it('resets stageFilter and copiedId on slug, typed, or page changes, locks overlapping same-hit copies, skips empty quotes, and stays safe on unmount', async () => {
    vi.useFakeTimers();
    const firstCopy = createDeferred<void>();
    const unmountCopy = createDeferred<void>();
    let copyIdx = 0;
    const writeText = vi.fn((_text: string) => {
      copyIdx += 1;
      if (copyIdx === 1) return firstCopy.promise;
      if (copyIdx === 4) return unmountCopy.promise;
      return Promise.resolve();
    });
    stubClipboard(writeText);

    const hits = [
      hit({ segmentId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c', stage: 'published' }),
      hit({ segmentId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d', stage: 'draft', text: 'Bản nháp chiết khấu' }),
      hit({ segmentId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5e', stage: 'published', text: '   ' }),
    ];
    const result: MeetingSearchResult = { hits, hasMore: true, capped: false };
    const view = mount(<SearchResults slug="org-a" result={result} typed="chiết khấu" page={1} onPage={() => undefined} />);
    await view.render();

    // Empty-quote hit button is disabled and ignored even on synthetic click.
    const copyButtons = () => view.container.querySelectorAll('[data-testid="meeting-search-copy-quote"]');
    expect(copyButtons()[2]?.disabled).toBe(true);
    await act(async () => {
      clickNode(copyButtons()[2]);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(0);

    // Overlapping double-click on the SAME hit hits copyInFlightRef lock (1 clipboard write).
    await act(async () => {
      clickNode(copyButtons()[0]);
      clickNode(copyButtons()[0]);
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    await act(async () => {
      firstCopy.resolve();
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="meeting-search-copy-status"]')?.textContent).toBe(
      viMessages.meetings.contentSearch.copiedQuoteStatus,
    );

    // Filter to draft, then change page -> both stageFilter and copiedId reset.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-search-stage-draft"]'));
    });
    expect(view.container.querySelector('[data-testid="meeting-search-stage-draft"]')?.getAttribute('aria-pressed')).toBe('true');

    await view.render(<SearchResults slug="org-a" result={result} typed="chiết khấu" page={2} onPage={() => undefined} />);
    expect(view.container.querySelector('[data-testid="meeting-search-stage-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('[data-testid="meeting-search-copy-status"]')?.textContent).toBe('');

    // Copy again, filter to draft, then change typed -> both reset.
    await act(async () => {
      clickNode(copyButtons()[0]);
      await flushMicrotasks();
      clickNode(view.container.querySelector('[data-testid="meeting-search-stage-draft"]'));
    });
    expect(view.container.querySelector('[data-testid="meeting-search-copy-status"]')?.textContent).toBe(
      viMessages.meetings.contentSearch.copiedQuoteStatus,
    );
    await view.render(<SearchResults slug="org-a" result={result} typed="báo giá" page={2} onPage={() => undefined} />);
    expect(view.container.querySelector('[data-testid="meeting-search-stage-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('[data-testid="meeting-search-copy-status"]')?.textContent).toBe('');

    // Copy again, filter to draft, switch slug -> remounts cleanly with org-b links and cleared filter/copy state.
    await act(async () => {
      clickNode(copyButtons()[0]);
      await flushMicrotasks();
      clickNode(view.container.querySelector('[data-testid="meeting-search-stage-draft"]'));
    });
    await view.render(<SearchResults slug="org-b" result={result} typed="báo giá" page={2} onPage={() => undefined} />);
    expect(view.container.querySelector('[data-testid="meeting-search-stage-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('[data-testid="meeting-search-copy-status"]')?.textContent).toBe('');
    expect(view.container.querySelector('[data-testid="meeting-search-hit"]')?.getAttribute('href')).toContain('/org-b/meetings/');

    // Unmount while a copy is pending, then resolve -> zero state updates or timer errors after unmount.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await act(async () => {
        clickNode(copyButtons()[0]);
      });
      expect(writeText).toHaveBeenCalledTimes(4);
      await act(async () => {
        view.root.unmount();
      });
      await act(async () => {
        unmountCopy.resolve();
        await flushMicrotasks();
        vi.advanceTimersByTime(5000);
      });
      expect(errSpy).not.toHaveBeenCalled();
      expect(view.container.childNodes).toHaveLength(0);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('the messages', () => {
  it('has the same search keys in both languages', () => {
    expect(Object.keys(viMessages.meetings.contentSearch).sort()).toEqual(Object.keys(en.meetings.contentSearch).sort());
  });
});
