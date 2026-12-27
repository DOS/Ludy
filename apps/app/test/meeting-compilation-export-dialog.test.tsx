// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for <MeetingCompilationExportDialog /> (#12819, ADR-0047):
// strictly lazy on-demand fetch (0 RPCs before open), cap=20 + concurrency=3, AbortController cleanup on
// close/unmount/slug switch, opt-in recorder-only markers defaulting OFF (never calls notesGet until checked),
// read-only minutesLink.list (never calls create), 4 export actions, 44px PHONE_TARGET, ARIA semantics, AI-off.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createContext, useContext, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HIGHLIGHT_REEL_LIMIT_MAX,
  type HighlightReel,
  type MeetingOfTarget,
  type MeetingResults,
  type MinutesLinkItems,
  type Notes,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '01900000-0000-7000-8000-000000012811';
const MEETING_2 = '01900000-0000-7000-8000-000000012812';
const PARTY_1 = '01900000-0000-7000-8000-000000012891';
const USER_1 = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-25T05:00:00.000Z');

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  rpcCalls: [] as Array<{ route: string; input: unknown; aborted: boolean }>,
  signals: [] as AbortSignal[],
  maxConcurrentResultsGet: 0,
  inFlightResultsGet: 0,
  resultsDelayMs: 0,
  resultsImpl: null as null | ((meetingId: string, signal?: AbortSignal) => Promise<MeetingResults>),
  byTargetImpl: null as null | (() => Promise<MeetingOfTarget[]>),
  notesImpl: null as null | ((meetingId: string) => Promise<Notes>),
  minutesLinkImpl: null as null | ((meetingId: string) => Promise<MinutesLinkItems>),
  reelImpl: null as null | (() => Promise<HighlightReel>),
  openPrintCalls: [] as Array<{ tabHtml: string; filename: string; downloadHtml?: string | undefined }>,
  openPrintResult: true,
  downloadMdCalls: [] as Array<{ markdown: string; filename: string }>,
  copyCalls: [] as string[],
  copyResult: true,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const input = opts?.input;
            return {
              queryKey: [...path, input],
              queryFn: async (ctx?: { signal?: AbortSignal }) => {
                const signal = ctx?.signal;
                if (signal) state.signals.push(signal);
                const record = { route, input, aborted: Boolean(signal?.aborted) };
                state.rpcCalls.push(record);
                if (signal) {
                  signal.addEventListener('abort', () => {
                    record.aborted = true;
                  });
                }

                if (route === 'org.get') {
                  return {
                    orgId: 'org-acme',
                    slug: 'acme',
                    name: 'Công ty Minh Khang',
                    role: 'member',
                    members: [{ userId: USER_1, displayName: 'Nguyễn Minh An', email: 'an@acme.test', role: 'member' }],
                  };
                }
                if (route === 'meetings.links.byTarget') {
                  if (state.byTargetImpl) return await state.byTargetImpl();
                  return [];
                }
                if (route === 'meetings.results.get') {
                  const meetingId = (input as { meetingId: string }).meetingId;
                  state.inFlightResultsGet += 1;
                  state.maxConcurrentResultsGet = Math.max(state.maxConcurrentResultsGet, state.inFlightResultsGet);
                  try {
                    if (state.resultsDelayMs > 0) {
                      await new Promise((resolve) => setTimeout(resolve, state.resultsDelayMs));
                    }
                    if (state.resultsImpl) return await state.resultsImpl(meetingId, signal);
                    return {
                      meetingId,
                      isRecorder: meetingId === MEETING_1,
                      draft: null,
                      published: {
                        id: `pub-${meetingId}`,
                        feature: 'manual',
                        stage: 'published',
                        summary: `Tóm tắt đã chia sẻ cho ${meetingId.slice(-2)}.`,
                        decisions: [`Chốt phương án cho cuộc họp ${meetingId.slice(-2)}`],
                        tainted: false,
                      },
                      items: [
                        {
                          id: `act-${meetingId}`,
                          stage: 'published',
                          status: 'accepted',
                          title: `Hoàn tất báo giá ${meetingId.slice(-2)}`,
                          who: 'An',
                          whoUserId: USER_1,
                          when: 'thứ Sáu',
                          whenDate: '2026-12-28',
                          transcriptSeconds: 20,
                          flags: [],
                          tainted: false,
                          taskId: meetingId === MEETING_2 ? 'task-done-2' : null,
                          positions: [],
                          clean: true,
                          suggestion: null,
                        },
                      ],
                      transcriptDraft: 0,
                      transcriptUnread: 0,
                      transcriptUnreadKey: '',
                    } satisfies MeetingResults;
                  } finally {
                    state.inFlightResultsGet -= 1;
                  }
                }
                if (route === 'tasks.get') {
                  const taskId = (input as { id: string }).id;
                  return {
                    task: {
                      id: taskId,
                      title: 'Hoàn tất báo giá 12',
                      kind: 'manual',
                      status: taskId === 'task-done-2' ? 'done' : 'in_progress',
                      assigneePositionId: null,
                      parentTaskId: null,
                      source: 'meetings',
                      sourceRef: null,
                      requestDepth: 0,
                    },
                    comments: [],
                    proposal: null,
                  };
                }
                if (route === 'meetings.highlight.listReel') {
                  const reelInput = input as { limit?: number } | undefined;
                  if (typeof reelInput?.limit === 'number' && reelInput.limit > HIGHLIGHT_REEL_LIMIT_MAX) {
                    throw new Error(`limit ${reelInput.limit} exceeds HIGHLIGHT_REEL_LIMIT_MAX (${HIGHLIGHT_REEL_LIMIT_MAX})`);
                  }
                  if (state.reelImpl) return await state.reelImpl();
                  return {
                    items: [
                      {
                        highlightId: 'hl-1',
                        meetingId: MEETING_1,
                        meetingTitle: 'Họp khởi động',
                        meetingStartedAt: '2026-12-23T02:00:00.000Z',
                        startSeconds: 65,
                        endSeconds: 80,
                        clipEndSeconds: 85,
                        quote: 'Khách hàng xác nhận ngân sách quý 1.',
                        speakerLabel: 'Nguyễn Minh An',
                        captionSegments: [],
                        mine: false,
                        markedBy: 'Nguyễn Minh An',
                        hasAudio: true,
                        hasVideo: false,
                        durationSeconds: 15,
                      },
                    ],
                    truncated: false,
                  } satisfies HighlightReel;
                }
                if (route === 'meetings.results.notesGet') {
                  const meetingId = (input as { meetingId: string }).meetingId;
                  if (state.notesImpl) return await state.notesImpl(meetingId);
                  return {
                    meetingId,
                    body: '[01:20] [Báo giá] Chốt chiết khấu 5%\n[02:10] [Theo dõi] Gửi hợp đồng mẫu',
                    updatedAt: '2026-12-23T03:00:00.000Z',
                  } satisfies Notes;
                }
                if (route === 'meetings.minutesLink.list') {
                  const meetingId = (input as { meetingId: string }).meetingId;
                  if (state.minutesLinkImpl) return await state.minutesLinkImpl(meetingId);
                  return {
                    enabled: true,
                    items: [
                      {
                        id: 'ml-1',
                        state: 'live',
                        createdAt: '2026-12-23T03:10:00.000Z',
                        expiresAt: '2027-01-23T03:10:00.000Z',
                        revokedAt: null,
                        views: 2,
                        firstViewedAt: '2026-12-23T04:00:00.000Z',
                      },
                    ],
                  } satisfies MinutesLinkItems;
                }
                return [];
              },
            };
          };
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/meeting-compilation-export.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-compilation-export.ts')>();
  return {
    ...actual,
    openCompilationPrintWindow: (tabHtml: string, filename: string, downloadHtml?: string) => {
      state.openPrintCalls.push({ tabHtml, filename, downloadHtml });
      return state.openPrintResult;
    },
    downloadCompilationMarkdown: (markdown: string, filename: string) => {
      state.downloadMdCalls.push({ markdown, filename });
    },
    copyCompilationText: async (text: string) => {
      state.copyCalls.push(text);
      return state.copyResult;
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
      closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string | undefined;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(Ctx);
      if (!ctx.open) return null;
      return (
        <div role="dialog" aria-label={closeLabel} {...rest}>
          <button
            type="button"
            data-testid="mock-dialog-close"
            aria-label={closeLabel}
            onClick={() => ctx.onOpenChange?.(false)}
          >
            Close
          </button>
          {children}
        </div>
      );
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingCompilationExportDialog } = await import('../src/components/meeting-compilation-export-dialog.tsx');

const domHarness = createScopedDomHarness(() => {
  state.rpcCalls.length = 0;
  state.signals.length = 0;
  state.maxConcurrentResultsGet = 0;
  state.inFlightResultsGet = 0;
  state.resultsDelayMs = 0;
  state.resultsImpl = null;
  state.byTargetImpl = null;
  state.notesImpl = null;
  state.minutesLinkImpl = null;
  state.reelImpl = null;
  state.openPrintCalls.length = 0;
  state.openPrintResult = true;
  state.downloadMdCalls.length = 0;
  state.copyCalls.length = 0;
  state.copyResult = true;
  setCurrentOrg('acme');
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
}

async function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<{ container: FakeDomNode; root: Root }> {
  const body = domHarness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </QueryClientProvider>,
    );
  });
  await flush();
  return { container, root };
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

async function selectValue(node: FakeDomNode | null, nextValue: string): Promise<void> {
  if (!node) throw new Error('Expected select node');
  await act(async () => {
    valueSetter.call(node, nextValue);
    for (const opt of node.querySelectorAll('option')) {
      opt.selected = opt.value === nextValue;
    }
    node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
  });
  await flush();
}

async function click(node: FakeDomNode | null): Promise<void> {
  if (!node) throw new Error('Expected DOM node to click');
  await act(async () => {
    node.dispatchEvent({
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
    });
  });
  await flush();
}

beforeEach(() => {
  state.queryClient.clear();
  setCurrentOrg('acme');
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

describe('<MeetingCompilationExportDialog /> (#12819)', () => {
  it('fires ZERO RPCs on initial mount (strict ADR-0047 lazy load), renders 44px touch target, and loads lazily on click', async () => {
    const { container } = await mount(
      <MeetingCompilationExportDialog
        slug="acme"
        orgId="org-acme"
        orgName="Công ty Minh Khang"
        orgRole="member"
        orgMembers={[{ userId: USER_1, displayName: 'Nguyễn Minh An', email: 'an@acme.test' }]}
        scope={{ kind: 'party', targetId: PARTY_1, targetName: 'Khách hàng Đại Phát' }}
        meetings={[
          { id: MEETING_1, title: 'Họp khởi động', startedAt: '2026-12-23T02:00:00.000Z' },
          { id: MEETING_2, title: 'Họp chốt giá', startedAt: '2026-12-24T02:00:00.000Z' },
        ]}
        now={NOW}
      />,
    );

    const trigger = container.querySelector('[data-testid="meeting-compilation-export-trigger"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('class') ?? '').toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="meeting-compilation-export-dialog"]')).toBeNull();
    // Strictly ZERO RPCs before user opens dialog!
    expect(state.rpcCalls).toHaveLength(0);

    await click(trigger);

    const dialog = container.querySelector('[data-testid="meeting-compilation-export-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('class') ?? '').toContain('sm:max-w-[52rem]');
    expect(container.querySelector('[data-testid="compilation-kpi-meetings"]')?.textContent).toBe('2');
    expect(container.querySelector('[data-testid="compilation-kpi-decisions"]')?.textContent).toBe('2');
    expect(container.querySelector('[data-testid="compilation-kpi-open"]')?.textContent).toBe('1');
    expect(container.querySelector('[data-testid="compilation-kpi-completed"]')?.textContent).toBe('1');
    expect(container.querySelector('[data-testid="compilation-kpi-highlights"]')?.textContent).toBe('1');
    expect(container.querySelector('[data-testid="compilation-ai-off-note"]')?.textContent).toContain('tắt AI');

    // Never calls notesGet or minutesLink.list or minutesLink.create by default!
    const routes = state.rpcCalls.map((c) => c.route);
    expect(routes).toContain('meetings.results.get');
    expect(routes).toContain('meetings.highlight.listReel');
    expect(routes).not.toContain('meetings.results.notesGet');
    expect(routes).not.toContain('meetings.minutesLink.list');
    expect(routes).not.toContain('meetings.minutesLink.create');

    // Zero coworker chat drawers or "Hỏi <name>" buttons
    expect(container.textContent).not.toMatch(/Hỏi (Vy|Ly|Uy|Dy|My|Ty)/);
  });

  it('caps at 20 meetings with bounded concurrency <= 3 and displays truncation notice', async () => {
    state.resultsDelayMs = 5;
    const twentyFour = Array.from({ length: 24 }, (_, i) => ({
      id: `01900000-0000-7000-8000-0000000130${String(i).padStart(2, '0')}`,
      title: `Cuộc họp #${i + 1}`,
      startedAt: new Date(Date.UTC(2026, 11, 1 + i, 2, 0, 0)).toISOString(),
    }));

    const { container } = await mount(
      <MeetingCompilationExportDialog
        slug="acme"
        orgId="org-acme"
        orgName="Công ty Minh Khang"
        orgRole="member"
        scope={{ kind: 'hub' }}
        meetings={twentyFour}
        now={NOW}
      />,
    );

    await click(container.querySelector('[data-testid="meeting-compilation-export-trigger"]'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
    });

    const resultsGetCalls = state.rpcCalls.filter((c) => c.route === 'meetings.results.get');
    expect(resultsGetCalls).toHaveLength(20);
    expect(state.maxConcurrentResultsGet).toBeLessThanOrEqual(3);
    expect(container.querySelector('[data-testid="compilation-truncation-notice"]')?.textContent).toContain('20/24');
  });

  it('fetches recorder-only notesGet strictly on opt-in checkbox and never leaks into Clean Share Pack by default', async () => {
    const { container } = await mount(
      <MeetingCompilationExportDialog
        slug="acme"
        orgId="org-acme"
        orgName="Công ty Minh Khang"
        orgRole="member"
        orgMembers={[{ userId: USER_1, displayName: 'Nguyễn Minh An', email: 'an@acme.test' }]}
        scope={{ kind: 'party', targetId: PARTY_1, targetName: 'Khách hàng A' }}
        meetings={[
          { id: MEETING_1, title: 'Họp 1 (recorder)', startedAt: '2026-12-23T02:00:00.000Z' },
          { id: MEETING_2, title: 'Họp 2 (other)', startedAt: '2026-12-24T02:00:00.000Z' },
        ]}
        now={NOW}
      />,
    );

    await click(container.querySelector('[data-testid="meeting-compilation-export-trigger"]'));
    const markersToggle = container.querySelector('[data-testid="compilation-opt-private-markers"]');
    expect(markersToggle?.getAttribute('aria-checked')).toBe('false');
    expect(state.rpcCalls.filter((c) => c.route === 'meetings.results.notesGet')).toHaveLength(0);

    // Opt in: fetches notesGet ONLY for MEETING_1 (where isRecorder === true), NEVER for MEETING_2!
    await click(markersToggle);
    const notesCalls = state.rpcCalls.filter((c) => c.route === 'meetings.results.notesGet');
    expect(notesCalls).toHaveLength(1);
    expect(notesCalls[0]?.input).toEqual({ meetingId: MEETING_1 });

    // Opt in to read-only minutesLink.list (never create)
    await click(container.querySelector('[data-testid="compilation-opt-minutes-links"]'));
    const linkListCalls = state.rpcCalls.filter((c) => c.route === 'meetings.minutesLink.list');
    expect(linkListCalls).toHaveLength(1);
    expect(state.rpcCalls.some((c) => c.route === 'meetings.minutesLink.create')).toBe(false);

    // Export 1: PDF print tab
    await click(container.querySelector('[data-testid="compilation-action-pdf"]'));
    expect(state.openPrintCalls).toHaveLength(1);
    expect(state.openPrintCalls[0]?.tabHtml).toContain('Chốt chiết khấu 5%');
    expect(container.querySelector('[data-testid="compilation-status-notice"]')?.textContent).toContain('tab in A4');

    // Export 1b: popup blocked fallback notice
    state.openPrintResult = false;
    await click(container.querySelector('[data-testid="compilation-action-pdf"]'));
    expect(container.querySelector('[data-testid="compilation-status-notice"]')?.textContent).toContain('tệp HTML');

    // Export 2: Download Markdown
    await click(container.querySelector('[data-testid="compilation-action-md-download"]'));
    expect(state.downloadMdCalls).toHaveLength(1);
    expect(state.downloadMdCalls[0]?.markdown).toContain('Chốt chiết khấu 5%');
    expect(state.downloadMdCalls[0]?.filename).toMatch(/\.md$/);

    // Export 3: Copy Markdown
    await click(container.querySelector('[data-testid="compilation-action-md-copy"]'));
    expect(state.copyCalls[0]).toContain('Chốt chiết khấu 5%');

    // Export 4: Copy Clean Share Pack -> strips private notes/markers by default!
    await click(container.querySelector('[data-testid="compilation-action-clean-share"]'));
    const cleanShareText = state.copyCalls[1] ?? '';
    expect(cleanShareText).not.toContain('Chốt chiết khấu 5%');
    expect(cleanShareText).toContain('Đã có liên kết biên bản công khai');
  });

  it('aborts in-flight requests cleanly on dialog close and resets on org/slug switch', async () => {
    let releaseFirst!: () => void;
    state.resultsImpl = (meetingId, signal) =>
      new Promise<MeetingResults>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        releaseFirst = () =>
          resolve({
            meetingId,
            isRecorder: true,
            draft: null,
            published: null,
            items: [],
            transcriptDraft: 0,
            transcriptUnread: 0,
            transcriptUnreadKey: '',
          });
      });

    const { container, root } = await mount(
      <MeetingCompilationExportDialog
        slug="acme"
        orgId="org-acme"
        orgName="Acme"
        orgRole="member"
        scope={{ kind: 'party', targetId: PARTY_1 }}
        meetings={[{ id: MEETING_1, title: 'Họp 1', startedAt: '2026-12-23T02:00:00.000Z' }]}
        now={NOW}
      />,
    );

    await click(container.querySelector('[data-testid="meeting-compilation-export-trigger"]'));
    expect(state.signals.length).toBeGreaterThan(0);

    // Close dialog while request is in flight -> AbortController aborts!
    await click(container.querySelector('[data-testid="mock-dialog-close"]'));
    expect(state.signals.some((s) => s.aborted)).toBe(true);
    releaseFirst?.();

    // Re-open, then switch slug -> dialog closes & state fences cleanly
    state.resultsImpl = null;
    await click(container.querySelector('[data-testid="meeting-compilation-export-trigger"]'));
    expect(container.querySelector('[data-testid="meeting-compilation-export-dialog"]')).not.toBeNull();

    setCurrentOrg('beta');
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingCompilationExportDialog
              slug="beta"
              orgId="org-beta"
              orgName="Beta"
              orgRole="member"
              scope={{ kind: 'party', targetId: PARTY_1 }}
              meetings={[{ id: MEETING_1, title: 'Họp 1', startedAt: '2026-12-23T02:00:00.000Z' }]}
              now={NOW}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(container.querySelector('[data-testid="meeting-compilation-export-dialog"]')).toBeNull();
  });

  it('displays highlights truncation notice when reel.truncated is true and clears stale data + disables export buttons when reload fails', async () => {
    state.reelImpl = async () => ({
      items: [
        {
          highlightId: 'hl-cap-1',
          meetingId: MEETING_1,
          meetingTitle: 'Họp khởi động',
          meetingStartedAt: '2026-12-23T02:00:00.000Z',
          startSeconds: 65,
          endSeconds: 80,
          clipEndSeconds: 85,
          quote: 'Xác nhận mốc bàn giao giai đoạn 1.',
          speakerLabel: 'Nguyễn Minh An',
          captionSegments: [],
          mine: false,
          markedBy: 'Nguyễn Minh An',
          hasAudio: true,
          hasVideo: false,
          durationSeconds: 15,
        },
      ],
      truncated: true,
    });
    let callCount = 0;
    state.byTargetImpl = async () => {
      callCount += 1;
      if (callCount === 1) {
        return [
          {
            linkId: '01900000-0000-7000-8000-000000012851',
            meetingId: MEETING_1,
            title: 'Họp khởi động',
            startedAt: '2026-12-23T02:00:00.000Z',
            status: 'ready',
            visibility: 'org',
            recorderUserId: USER_1,
          },
        ];
      }
      throw new Error('Network failure on reload');
    };

    const { container } = await mount(
      <MeetingCompilationExportDialog
        slug="acme"
        orgId="org-acme"
        orgName="Công ty Minh Khang"
        orgRole="member"
        scope={{ kind: 'party', targetId: PARTY_1, targetName: 'Khách hàng Đại Phát' }}
        now={NOW}
      />,
    );

    await click(container.querySelector('[data-testid="meeting-compilation-export-trigger"]'));
    expect(container.querySelector('[data-testid="compilation-highlights-truncated-notice"]')?.textContent).toContain(
      'đoạn nổi bật đầu tiên',
    );
    expect(container.querySelector('[data-testid="compilation-action-pdf"]')?.disabled).toBe(false);

    // Change dateRange -> triggers reload which fails -> stale data cleared and all 4 export actions disabled!
    const select = container.querySelector('[data-testid="compilation-date-range-select"]');
    expect(select).not.toBeNull();
    await selectValue(select, '7d');

    expect(container.querySelector('[data-testid="compilation-fatal-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="compilation-kpis"]')).toBeNull();
    expect(container.querySelector('[data-testid="compilation-action-pdf"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="compilation-action-md-download"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="compilation-action-md-copy"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="compilation-action-clean-share"]')?.disabled).toBe(true);
  });

  it('fails closed (runs ZERO RPCs) when active org context is null/pending', async () => {
    setCurrentOrg(null);
    const { container } = await mount(
      <MeetingCompilationExportDialog
        slug="acme"
        orgId="org-acme"
        orgName="Acme"
        orgRole="member"
        scope={{ kind: 'party', targetId: PARTY_1 }}
        meetings={[{ id: MEETING_1, title: 'Họp 1', startedAt: '2026-12-23T02:00:00.000Z' }]}
        now={NOW}
      />,
    );

    await click(container.querySelector('[data-testid="meeting-compilation-export-trigger"]'));
    expect(state.rpcCalls).toHaveLength(0);
  });
});
