// SPDX-License-Identifier: AGPL-3.0-only
// Component & integration tests for MeetingMinutesPdfExport & MinutesSheet Highlights Index (#12392):
// 1-click Export PDF button (>= 44px touch target, VI/EN labels), A4 preview modal with Highlights Index toggle,
// createPortal + usePrintInLight() print trigger & afterprint cleanup, standalone print-tab / HTML download fallback,
// AI-off rendering, draft gating, and MinutesSheet optional highlights index.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createContext, useContext, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  sectionsToText,
  type ActionItemView,
  type Highlight,
  type MeetingResults,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { buildMinutes } from '../src/lib/minutes.ts';
import {
  buildMeetingMinutesHighlightsIndex,
  type MeetingMinutesPrintMeetingInput,
  type MeetingMinutesPrintMember,
  type PrintTranscriptSegmentLike,
} from '../src/lib/meeting-minutes-print.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000012392';
const REC_ID = '11111111-1111-4111-8111-111111111111';
const LAN_ID = '22222222-2222-4222-8222-222222222222';

const state = vi.hoisted(() => ({
  openPrintableResult: true,
  openPrintableCalls: [] as Array<{ tabHtml: string; filename: string; downloadHtml?: string | undefined }>,
  printInLightCalls: 0,
  queryFetches: [] as string[],
  failHighlightList: false,
  meResponse: { userId: '22222222-2222-4222-8222-222222222222', email: 'anh@example.test', displayName: 'Nguyễn Minh Ánh', orgs: [] },
  highlightsResponse: [] as Highlight[],
}));

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string } }) => ({
            queryKey: opts?.input?.meetingId ? [...path, opts.input.meetingId] : path,
            queryFn: async () => {
              const key = path.join('.');
              state.queryFetches.push(key);
              if (key === 'me.get') {
                return state.meResponse;
              }
              if (key.includes('highlight.list') && state.failHighlightList) {
                throw new Error('highlight load failed');
              }
              return { meetingId: opts?.input?.meetingId ?? MEETING_ID, highlights: state.highlightsResponse, segments: [] };
            },
          });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QueryClient(),
    errorMessage: (e: unknown) => String(e),
  };
});

vi.mock('../src/lib/print.ts', () => ({
  usePrintInLight: () => {
    state.printInLightCalls += 1;
  },
}));

vi.mock('../src/lib/meeting-minutes-print.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-minutes-print.ts')>();
  return {
    ...actual,
    openPrintableMeetingMinutes: (tabHtml: string, filename: string, downloadHtml?: string) => {
      state.openPrintableCalls.push({ tabHtml, filename, downloadHtml });
      return state.openPrintableResult;
    },
  };
});

vi.mock('@ludy/ui/components/dialog', () => {
  const Ctx = createContext<{ open: boolean; onOpenChange?: ((next: boolean) => void) | undefined }>({ open: false });
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean | undefined;
      onOpenChange?: ((next: boolean) => void) | undefined;
      children?: ReactNode;
    }) => <Ctx.Provider value={{ open: Boolean(open), onOpenChange }}>{children}</Ctx.Provider>,
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string | undefined;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(Ctx);
      if (!ctx.open) return null;
      return <div role="dialog" {...rest}>{children}</div>;
    },
    DialogHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <div {...rest}>{children}</div>,
    DialogTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <h2 {...rest}>{children}</h2>,
    DialogDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <p {...rest}>{children}</p>,
  };
});

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean | undefined;
    disabled?: boolean | undefined;
    onCheckedChange?: ((checked: boolean) => void) | undefined;
    [k: string]: unknown;
  }) => (
    <button
      type="button"
      role="checkbox"
      aria-checked={Boolean(checked)}
      disabled={Boolean(disabled)}
      onClick={() => {
        if (!disabled) onCheckedChange?.(!checked);
      }}
      {...rest}
    />
  ),
}));

const { MeetingMinutesPdfExport } = await import('../src/components/meeting-minutes-pdf-export.tsx');
const { MinutesSheet } = await import('../src/routes/meeting-minutes.tsx');

const MEMBERS: MeetingMinutesPrintMember[] = [
  { userId: REC_ID, displayName: 'Đặng Quốc Bảo', email: 'bao@example.test' },
  { userId: LAN_ID, displayName: 'Nguyễn Minh Ánh', email: 'anh@example.test' },
];

const MEETING: MeetingMinutesPrintMeetingInput = {
  id: MEETING_ID,
  title: 'Họp giao ban sản phẩm tuần 46',
  startedAt: '2026-11-14T07:00:00.000Z',
  createdAt: '2026-11-14T06:55:00.000Z',
  endedAt: '2026-11-14T08:00:00.000Z',
  lengthSeconds: 3600,
  place: 'Phòng họp tầng 3',
  visibility: 'attendees',
  recorderUserId: REC_ID,
  readers: [LAN_ID],
  summaryTemplate: 'briefing',
  minutesTemplate: null,
  isRecorder: true,
  language: 'vi',
};

const ACTION: ActionItemView = {
  id: 'act-1',
  stage: 'published',
  status: 'suggested',
  title: 'Hoàn thiện tài liệu bàn giao',
  who: 'Ánh',
  whoUserId: LAN_ID,
  when: 'thứ Sáu',
  whenDate: '2026-11-20',
  transcriptSeconds: 30,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: true,
  suggestion: null,
};

const PUBLISHED_RESULTS: MeetingResults = {
  meetingId: MEETING_ID,
  isRecorder: true,
  draft: null,
  published: {
    id: 'pub-1',
    feature: 'manual',
    stage: 'published',
    summary: sectionsToText('briefing', [{ key: 'progress', text: 'Đã hoàn tất kiểm thử biên bản tiếng Việt.' }]),
    decisions: ['Chốt lịch phát hành thứ Hai'],
    tainted: false,
  },
  items: [ACTION],
  transcriptDraft: 0,
  transcriptUnread: 0,
  transcriptUnreadKey: '',
};

const HIGHLIGHTS: Highlight[] = [
  { id: 'hl-1', startSeconds: 65, endSeconds: 80, mine: false, markedBy: 'Nguyễn Minh Ánh' },
];

const SEGMENTS: PrintTranscriptSegmentLike[] = [
  {
    id: 'seg-1',
    startSeconds: 65,
    endSeconds: 82,
    speakerLabel: 'Đặng Quốc Bảo',
    text: 'Chúng ta chốt lịch phát hành với khách hàng [đã ẩn].',
    stage: 'published',
  },
];

function clickNode(node: FakeDomNode | null): void {
  if (!node) throw new Error('Expected DOM node to click');
  const event = {
    type: 'click',
    target: node,
    currentTarget: node,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  };
  node.dispatchEvent(event);
}

const dom = createScopedDomHarness(() => {
  state.openPrintableCalls.length = 0;
  state.openPrintableResult = true;
  state.printInLightCalls = 0;
  state.queryFetches.length = 0;
  state.failHighlightList = false;
  state.highlightsResponse = [];
});

afterEach(async () => {
  await dom.teardownScopedDom();
  vi.useRealTimers();
});

describe('MeetingMinutesPdfExport component (#12392)', () => {
  it('renders a 44px accessible Export PDF button in Vietnamese and English', () => {
    const qc = new QueryClient();
    const viHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MeetingMinutesPdfExport
            meeting={MEETING}
            results={PUBLISHED_RESULTS}
            orgName="Công ty TNHH Ánh Dương"
            members={MEMBERS}
            highlights={HIGHLIGHTS}
            transcriptSegments={SEGMENTS}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(viHtml).toContain('data-testid="meeting-minutes-export-pdf-btn"');
    expect(viHtml).toContain('Xuất PDF');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('type="button"');

    const enHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <MeetingMinutesPdfExport
            meeting={MEETING}
            results={PUBLISHED_RESULTS}
            orgName="Anh Duong Ltd"
            members={MEMBERS}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(enHtml).toContain('Export PDF');
    expect(enHtml).toContain('min-h-11');
  });

  it('opens A4 preview modal, toggles highlights index, prints via portal + afterprint cleanup, and handles print-tab / download fallback', async () => {
    vi.useFakeTimers();
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const onPrint = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const afterPrintListeners = new Set<() => void>();
    const scopedGlobal = globalThis as unknown as {
      addEventListener: (t: string, fn: (e: unknown) => void, opts?: unknown) => void;
      removeEventListener: (t: string, fn: (e: unknown) => void, opts?: unknown) => void;
    };
    const origAdd = scopedGlobal.addEventListener;
    const origRemove = scopedGlobal.removeEventListener;
    scopedGlobal.addEventListener = (type: string, fn: (e: unknown) => void, opts?: unknown) => {
      if (type === 'afterprint') afterPrintListeners.add(() => fn(undefined));
      origAdd(type, fn, opts);
    };
    scopedGlobal.removeEventListener = (type: string, fn: (e: unknown) => void, opts?: unknown) => {
      if (type === 'afterprint') afterPrintListeners.clear();
      origRemove(type, fn, opts);
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingMinutesPdfExport
              meeting={MEETING}
              results={PUBLISHED_RESULTS}
              orgName="Công ty TNHH Ánh Dương"
              members={MEMBERS}
              highlights={HIGHLIGHTS}
              transcriptSegments={SEGMENTS}
              onPrint={onPrint}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    expect(state.printInLightCalls).toBeGreaterThan(0);
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-modal"]')).toBeNull();

    // 1-click open preview modal.
    await act(async () => {
      clickNode(body.querySelector('[data-testid="meeting-minutes-export-pdf-btn"]'));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    const modal = body.querySelector('[data-testid="meeting-minutes-pdf-modal"]');
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain('BIÊN BẢN CUỘC HỌP');
    expect(modal?.textContent).toContain('Họp giao ban sản phẩm tuần 46');
    expect(modal?.textContent).toContain('Đặng Quốc Bảo');
    expect(modal?.textContent).toContain('Nguyễn Minh Ánh');
    expect(modal?.textContent).not.toContain('bao@example.test');
    expect(modal?.textContent).not.toContain('anh@example.test');
    expect(body.querySelector('[data-testid="minutes-pdf-highlights-index"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="minutes-pdf-highlights-index"]')?.textContent).toContain('[01:05 - 01:22]');

    // Toggle highlights index OFF -> section disappears.
    const toggle = body.querySelector('[data-testid="meeting-minutes-pdf-highlights-toggle"]');
    expect(toggle).not.toBeNull();
    await act(async () => {
      clickNode(toggle);
    });
    expect(body.querySelector('[data-testid="minutes-pdf-highlights-index"]')).toBeNull();

    // Primary Print / Save PDF mounts isolated portal under document.body and triggers print.
    // Custom onPrint cleans up printing state and unmounts the portal in finally (#12473).
    await act(async () => {
      clickNode(body.querySelector('[data-testid="meeting-minutes-pdf-print-btn"]'));
    });
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-portal"]')).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(40);
    });
    expect(onPrint).toHaveBeenCalledTimes(1);
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-portal"]')).toBeNull();
    expect(afterPrintListeners.size).toBe(0);

    // Secondary fallback: open print tab.
    state.openPrintableResult = true;
    await act(async () => {
      clickNode(body.querySelector('[data-testid="meeting-minutes-pdf-fallback-btn"]'));
    });
    expect(state.openPrintableCalls).toHaveLength(1);
    expect(state.openPrintableCalls[0]?.filename).toBe('bien-ban-cuoc-hop-2026-11-14-hop-giao-ban-san-pham-tuan-46.html');
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-fallback-status"]')?.textContent).toContain(
      'Đã mở tab in A4',
    );

    // Secondary fallback when popup blocked -> HTML download status.
    state.openPrintableResult = false;
    await act(async () => {
      clickNode(body.querySelector('[data-testid="meeting-minutes-pdf-fallback-btn"]'));
    });
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-fallback-status"]')?.textContent).toContain(
      'tệp HTML in A4 đã được tải xuống',
    );

    // Close button immediately cleans up any active print portal.
    await act(async () => {
      clickNode(body.querySelector('[data-testid="meeting-minutes-pdf-print-btn"]'));
    });
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-portal"]')).not.toBeNull();
    await act(async () => {
      clickNode(body.querySelector('[data-testid="meeting-minutes-pdf-close-btn"]'));
    });
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-modal"]')).toBeNull();
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-portal"]')).toBeNull();
  });

  it('gates audited highlight/transcript queries on unpublished meetings and shows error + retry when highlights fail', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const unpublishedResults: MeetingResults = {
      ...PUBLISHED_RESULTS,
      published: null,
      items: [],
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingMinutesPdfExport
              meeting={{ ...MEETING, isRecorder: false }}
              results={{ ...unpublishedResults, isRecorder: false }}
              orgName="Công ty TNHH Ánh Dương"
              members={MEMBERS}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      clickNode(body.querySelector('[data-testid="meeting-minutes-export-pdf-btn"]'));
    });
    expect(state.queryFetches).toEqual([]);
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-highlights-toggle"]')).toBeNull();
    expect(body.querySelector('[data-testid="minutes-pdf-gated-notice"]')).not.toBeNull();

    // Switch to published meeting with failing highlight.list -> shows error + retry, not false empty state.
    state.failHighlightList = true;
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingMinutesPdfExport
              meeting={MEETING}
              results={PUBLISHED_RESULTS}
              orgName="Công ty TNHH Ánh Dương"
              members={MEMBERS}
              transcriptSegments={SEGMENTS}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-highlights-error"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-highlights-empty"]')).toBeNull();

    state.failHighlightList = false;
    await act(async () => {
      clickNode(body.querySelector('[data-testid="meeting-minutes-pdf-highlights-retry"]'));
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-highlights-error"]')).toBeNull();

    // Draft-only transcript after publishing shows a dedicated notice instead of false empty message.
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingMinutesPdfExport
              meeting={MEETING}
              results={PUBLISHED_RESULTS}
              orgName="Công ty TNHH Ánh Dương"
              members={MEMBERS}
              highlights={HIGHLIGHTS}
              transcriptSegments={[{ ...SEGMENTS[0]!, stage: 'draft' }]}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-highlights-draft-notice"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="meeting-minutes-pdf-highlights-empty"]')).toBeNull();
  });

  it('fetches me.get on cold cache so a non-recorder own highlight attributes to their real display name instead of You/Member', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const ownHighlight: Highlight = { id: 'hl-own', startSeconds: 65, endSeconds: 80, mine: true, markedBy: null };

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingMinutesPdfExport
              meeting={{ ...MEETING, isRecorder: false }}
              results={{ ...PUBLISHED_RESULTS, isRecorder: false }}
              orgName="Công ty TNHH Ánh Dương"
              members={MEMBERS}
              highlights={[ownHighlight]}
              transcriptSegments={SEGMENTS}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Cold cache before opening modal: zero fetches yet.
    expect(state.queryFetches).toEqual([]);

    await act(async () => {
      clickNode(body.querySelector('[data-testid="meeting-minutes-export-pdf-btn"]'));
    });
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(state.queryFetches).toContain('me.get');
    const highlightRowText = body.querySelector('[data-testid="minutes-pdf-highlight-row"]')?.textContent ?? '';
    expect(highlightRowText).toContain('Nguyễn Minh Ánh');
    expect(highlightRowText).not.toContain('Thành viên');
    expect(highlightRowText).not.toContain('Bạn');
  });

  it('unmounts the print portal and cleans up afterprint listener even if custom onPrint throws, and cleans up window.print on afterprint (#12473)', async () => {
    vi.useFakeTimers();
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const { createRoot } = await import('react-dom/client');
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const afterPrintListeners = new Set<() => void>();
    const scopedGlobal = globalThis as unknown as {
      addEventListener: (t: string, fn: (e: unknown) => void, opts?: unknown) => void;
      removeEventListener: (t: string, fn: (e: unknown) => void, opts?: unknown) => void;
      print?: () => void;
    };
    const origAdd = scopedGlobal.addEventListener;
    const origRemove = scopedGlobal.removeEventListener;
    const origPrint = scopedGlobal.print;
    const windowPrint = vi.fn();
    scopedGlobal.print = windowPrint;
    scopedGlobal.addEventListener = (type: string, fn: (e: unknown) => void, opts?: unknown) => {
      if (type === 'afterprint') afterPrintListeners.add(() => fn(undefined));
      origAdd(type, fn, opts);
    };
    scopedGlobal.removeEventListener = (type: string, fn: (e: unknown) => void, opts?: unknown) => {
      if (type === 'afterprint') afterPrintListeners.clear();
      origRemove(type, fn, opts);
    };

    try {
      // Case 1: throwing custom onPrint still executes done() in finally and unmounts the portal.
      const throwingOnPrint = vi.fn(() => {
        throw new Error('custom print failed');
      });
      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingMinutesPdfExport
                meeting={MEETING}
                results={PUBLISHED_RESULTS}
                orgName="Công ty TNHH Ánh Dương"
                members={MEMBERS}
                highlights={HIGHLIGHTS}
                transcriptSegments={SEGMENTS}
                onPrint={throwingOnPrint}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      await act(async () => {
        clickNode(body.querySelector('[data-testid="meeting-minutes-export-pdf-btn"]'));
      });
      await act(async () => {
        clickNode(body.querySelector('[data-testid="meeting-minutes-pdf-print-btn"]'));
      });
      expect(body.querySelector('[data-testid="meeting-minutes-pdf-portal"]')).not.toBeNull();
      let caught: unknown = null;
      await act(async () => {
        try {
          vi.advanceTimersByTime(40);
        } catch (err) {
          caught = err;
        }
      });
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe('custom print failed');
      expect(throwingOnPrint).toHaveBeenCalledTimes(1);
      expect(body.querySelector('[data-testid="meeting-minutes-pdf-portal"]')).toBeNull();
      expect(afterPrintListeners.size).toBe(0);

      // Case 2: default window.print path keeps portal mounted until afterprint fires.
      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingMinutesPdfExport
                meeting={MEETING}
                results={PUBLISHED_RESULTS}
                orgName="Công ty TNHH Ánh Dương"
                members={MEMBERS}
                highlights={HIGHLIGHTS}
                transcriptSegments={SEGMENTS}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        clickNode(body.querySelector('[data-testid="meeting-minutes-pdf-print-btn"]'));
      });
      await act(async () => {
        vi.advanceTimersByTime(40);
      });
      expect(windowPrint).toHaveBeenCalledTimes(1);
      expect(body.querySelector('[data-testid="meeting-minutes-pdf-portal"]')).not.toBeNull();

      await act(async () => {
        for (const fn of Array.from(afterPrintListeners)) fn();
      });
      expect(body.querySelector('[data-testid="meeting-minutes-pdf-portal"]')).toBeNull();
    } finally {
      scopedGlobal.addEventListener = origAdd;
      scopedGlobal.removeEventListener = origRemove;
      if (origPrint === undefined) {
        delete scopedGlobal.print;
      } else {
        scopedGlobal.print = origPrint;
      }
    }
  });

  it('renders optional Highlights Index section cleanly inside MinutesSheet when supplied', () => {
    const model = buildMinutes(MEETING, PUBLISHED_RESULTS, (uid) =>
      uid === REC_ID ? 'Đặng Quốc Bảo' : 'Nguyễn Minh Ánh',
    );
    const highlightsIndex = buildMeetingMinutesHighlightsIndex(HIGHLIGHTS, SEGMENTS, 'vi');
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <MinutesSheet
          model={model}
          company="Công ty TNHH Ánh Dương"
          title={MEETING.title}
          place={MEETING.place ?? ''}
          template={MEETING.summaryTemplate}
          highlightsIndex={highlightsIndex}
        />
      </IntlProvider>,
    );
    expect(html).toContain('data-testid="minutes-highlights-index"');
    expect(html).toContain('IV. MỤC LỤC ĐOẠN NỔI BẬT');
    expect(html).toContain('[01:05 - 01:22]');
    expect(html).toContain('[đã ẩn]');
  });
});
