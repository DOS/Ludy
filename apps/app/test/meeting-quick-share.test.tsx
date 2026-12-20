// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Unified Quick-Send Minutes Hub (#8747, #10614): deterministic plain-text formatter,
// fail-closed recorder/tainted/NaN unread gating, org/close resets, synchronous copy lock & rejection recovery,
// tab validation, and unique per-instance DOM IDs with accessible controls.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionItemView, MeetingResults } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { formatMinutesPlainText } from '../src/lib/minutes-copy.ts';
import type { CopyEnv } from '../src/lib/minutes-link.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const tabsHook = vi.hoisted(() => ({
  onValueChange: null as ((value: string) => void) | null,
}));
const copyHook = vi.hoisted(() => ({
  override: null as ((text: string, env: CopyEnv) => Promise<boolean>) | null,
}));
const followupHook = vi.hoisted(() => ({
  mountedMeetingIds: [] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => {
              const cached = client.current.getQueryData(path);
              if (cached !== undefined) return Promise.resolve(cached);
              return Promise.reject(new Error('not fetched'));
            },
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings'] }),
}));

vi.mock('../src/lib/minutes-link.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/minutes-link.ts')>();
  return {
    ...actual,
    copyText: (text: string, env: CopyEnv) =>
      copyHook.override ? copyHook.override(text, env) : actual.copyText(text, env),
  };
});

vi.mock('../src/components/meeting-followup.tsx', async () => {
  const { createElement: h, useEffect } = await import('react');
  return {
    FollowupBody: ({
      meetingId,
      idPrefix = '',
      onSent,
    }: {
      meetingId: string;
      idPrefix?: string | undefined;
      onSent: (queued: number) => void;
    }) => {
      useEffect(() => {
        followupHook.mountedMeetingIds.push(meetingId);
      }, [meetingId]);
      return h(
        'div',
        { 'data-testid': 'mock-followup-body', 'data-meeting-id': meetingId, 'data-id-prefix': idPrefix },
        h('label', { htmlFor: `${idPrefix}followup-subject` }, 'Subject'),
        h('input', { id: `${idPrefix}followup-subject`, readOnly: true, value: '' }),
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'mock-followup-send',
            onClick: () => onSent(2),
          },
          'Send followup',
        ),
      );
    },
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => <a {...rest}>{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'cong-ty' }),
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-slot': 'sheet' }, children) : null,
    SheetContent: ({
      children,
      closeLabel,
      side = 'right',
      ...rest
    }: {
      children?: ReactNode;
      closeLabel: string;
      side?: string;
      [k: string]: unknown;
    }) => h('section', { role: 'dialog', 'data-slot': 'sheet-content', 'data-side': side, 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('header', { 'data-slot': 'sheet-header', className }, children),
    SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('h2', { 'data-slot': 'sheet-title', className }, children),
    SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('p', { 'data-slot': 'sheet-description', className }, children),
    SheetBody: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('div', { 'data-slot': 'sheet-body', className }, children),
    SheetFooter: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('footer', { 'data-slot': 'sheet-footer', className }, children),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((v: string) => void) | undefined }>({ value: '' });
  return {
    Tabs: ({
      value,
      onValueChange,
      children,
      className,
    }: {
      value?: string;
      onValueChange?: (v: string) => void;
      children?: ReactNode;
      className?: string;
    }) => {
      tabsHook.onValueChange = onValueChange ?? null;
      return h(
        TabsCtx.Provider,
        { value: { value: value ?? '', onValueChange } },
        h('div', { 'data-slot': 'tabs', className }, children),
      );
    },
    TabsList: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', { role: 'tablist', 'data-slot': 'tabs-list', ...rest }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      const active = ctx.value === value;
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': active,
          'data-slot': 'tabs-trigger',
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
    TabsContent: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      const active = ctx.value === value;
      return active ? h('div', { role: 'tabpanel', 'data-slot': 'tabs-content', ...rest }, children) : null;
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { canQuickShareMinutes, MeetingQuickShareSheet, MeetingQuickShareTrigger, minutesCopyItems } = await import(
  '../src/components/meeting-quick-share.tsx'
);

const sampleItem = (over: Partial<ActionItemView> = {}): ActionItemView => ({
  id: 'item-1',
  stage: 'published',
  status: 'accepted',
  title: 'Gửi báo giá bản mới',
  who: 'Lan',
  whoUserId: null,
  when: 'Thứ Sáu',
  whenDate: '2026-12-18',
  transcriptSeconds: 120,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: true,
  suggestion: null,
  ...over,
});

const sampleResult = (
  stage: 'draft' | 'published',
  summary: string,
  decisions: string[] = ['Chốt gói pilot 3 tháng'],
  tainted = false,
): NonNullable<MeetingResults['published']> => ({
  id: `res-${stage}`,
  feature: 'manual',
  stage,
  summary,
  decisions,
  tainted,
});

const sampleResults = (over: Partial<MeetingResults> = {}): MeetingResults => ({
  meetingId: 'mtg-1',
  isRecorder: true,
  published: sampleResult('published', 'Đã thống nhất phạm vi triển khai quý 1.'),
  draft: null,
  items: [sampleItem()],
  transcriptDraft: 0,
  transcriptUnread: 0,
  transcriptUnreadKey: '',
  ...over,
});

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const clickNode = (node: FakeDomNode | null | undefined): void => {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
};

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('formatMinutesPlainText (#8747)', () => {
  it('formats Vietnamese published minutes deterministically with owner and dd/mm/yyyy due date', () => {
    const text = formatMinutesPlainText({
      title: 'Họp triển khai khách hàng A',
      language: 'vi',
      published: true,
      summary: 'Thống nhất lịch bàn giao.',
      decisions: ['Chốt ngày go-live 20/12', 'Dùng gói chuẩn'],
      items: [
        { title: 'Gửi hợp đồng', who: 'Lan', whenDate: '2026-12-18' },
        { title: 'Chuẩn bị dữ liệu mẫu', when: 'Tuần sau' },
      ],
    });
    expect(text).toContain('Họp triển khai khách hàng A');
    expect(text).not.toContain('(Bản nháp)');
    expect(text).toContain('Tóm tắt:\nThống nhất lịch bàn giao.');
    expect(text).toContain('Quyết định:\n1. Chốt ngày go-live 20/12\n2. Dùng gói chuẩn');
    expect(text).toContain('Việc cần làm:\n1. Gửi hợp đồng (Lan · Hạn: 18/12/2026)\n2. Chuẩn bị dữ liệu mẫu (Hạn: Tuần sau)');
  });

  it('formats English draft minutes with (Draft) tag and omits empty sections', () => {
    const text = formatMinutesPlainText({
      title: 'Weekly sync',
      language: 'en',
      published: false,
      summary: 'Reviewed Q1 roadmap.',
      decisions: ['  '],
      items: [{ title: 'Share deck', who: 'Minh', whenDate: '2026-12-20' }],
    });
    expect(text).toContain('Weekly sync (Draft)');
    expect(text).toContain('Summary:\nReviewed Q1 roadmap.');
    expect(text).not.toContain('Decisions:');
    expect(text).toContain('Action items:\n1. Share deck (Minh · Due: 2026-12-20)');
  });
});

describe('canQuickShareMinutes gating (#8747, #10614)', () => {
  it('allows only the recorder when published results or a reviewed draft exist', () => {
    const published = sampleResults();
    expect(
      canQuickShareMinutes({
        isRecorder: true,
        published: published.published,
        draft: published.draft,
        items: published.items,
        transcriptUnread: 0,
      }),
    ).toBe(true);
    expect(
      canQuickShareMinutes({
        isRecorder: false,
        published: published.published,
        draft: published.draft,
        items: published.items,
        transcriptUnread: 0,
      }),
    ).toBe(false);

    // Unread AI draft is blocked until reviewed.
    expect(
      canQuickShareMinutes({
        isRecorder: true,
        published: null,
        draft: sampleResult('draft', 'Vy draft', [], true),
        items: [],
        transcriptUnread: 0,
      }),
    ).toBe(false);

    // Reviewed/manual draft is allowed for the recorder.
    expect(
      canQuickShareMinutes({
        isRecorder: true,
        published: null,
        draft: sampleResult('draft', 'Manual draft', [], false),
        items: [],
        transcriptUnread: 0,
      }),
    ).toBe(true);
  });

  it('fails closed on NaN, negative, or non-finite transcriptUnread for draft-only results (#10614)', () => {
    const cleanDraft = sampleResult('draft', 'Manual draft', [], false);
    for (const badUnread of [Number.NaN, -1, -0.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2]) {
      expect(
        canQuickShareMinutes({
          isRecorder: true,
          published: null,
          draft: cleanDraft,
          items: [],
          transcriptUnread: badUnread,
        }),
        `transcriptUnread=${String(badUnread)}`,
      ).toBe(false);
    }

    // Explicitly omitting transcriptUnread or setting 0 still allows a reviewed draft.
    expect(
      canQuickShareMinutes({
        isRecorder: true,
        published: null,
        draft: cleanDraft,
        items: [],
        transcriptUnread: undefined,
      }),
    ).toBe(true);

    // Published results remain shareable even when transcriptUnread is non-zero or NaN.
    expect(
      canQuickShareMinutes({
        isRecorder: true,
        published: sampleResult('published', 'Published summary'),
        draft: cleanDraft,
        items: [],
        transcriptUnread: Number.NaN,
      }),
    ).toBe(true);
  });

  it('guards malformed non-array items defensively without throwing (#10614)', () => {
    expect(
      canQuickShareMinutes({
        isRecorder: true,
        published: null,
        draft: sampleResult('draft', 'Manual draft', [], false),
        items: undefined as unknown as ActionItemView[],
        transcriptUnread: 0,
      }),
    ).toBe(true);
    expect(
      canQuickShareMinutes({
        isRecorder: true,
        published: null,
        draft: null,
        items: null as unknown as ActionItemView[],
        transcriptUnread: 0,
      }),
    ).toBe(false);
    expect(minutesCopyItems(undefined as unknown as ActionItemView[], [])).toEqual([]);
  });
});

describe('MeetingQuickShareTrigger & Sheet (#8747, #10614)', () => {
  it('renders trigger button for recorder and hides it for non-recorders', () => {
    const recorderHtml = renderWithIntl(
      <MeetingQuickShareTrigger
        meetingId="mtg-1"
        slug="cong-ty"
        title="Họp tuần"
        language="vi"
        isRecorder
        results={sampleResults()}
      />,
    );
    expect(recorderHtml).toContain('data-testid="meeting-quick-share-trigger"');
    expect(recorderHtml).toContain('Gửi biên bản');

    const viewerHtml = renderWithIntl(
      <MeetingQuickShareTrigger
        meetingId="mtg-1"
        slug="cong-ty"
        title="Họp tuần"
        language="vi"
        isRecorder={false}
        results={sampleResults()}
      />,
    );
    expect(viewerHtml).toBe('');
  });

  it('renders unpublished link notice on the Link tab when minutes are still in draft', () => {
    const draftOnly = sampleResults({
      published: null,
      draft: sampleResult('draft', 'Bản nháp', [], false),
      items: [],
    });
    const html = renderWithIntl(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="cong-ty"
        title="Họp tuần"
        language="vi"
        results={draftOnly}
        initialTab="link"
      />,
    );
    expect(html).toContain('Cần xuất bản biên bản trước');
  });

  it('renders deterministic Copy-as-Text preview with owners, due dates, unique useId-prefixed IDs, and accessible controls', () => {
    const html = renderWithIntl(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="cong-ty"
        title="Họp tuần"
        language="vi"
        results={sampleResults()}
        initialTab="zalo"
      />,
    );
    const textareaIdMatch = /<textarea[^>]*id="(quick-share-[^"]+-copy-preview)"[^>]*data-testid="quick-share-copy-preview"/.exec(html);
    expect(textareaIdMatch?.[1]).toBeTruthy();
    expect(html).toContain(`for="${textareaIdMatch![1]}"`);
    expect(html).toContain('Đã thống nhất phạm vi triển khai quý 1.');
    expect(html).toContain('Lan · Hạn: 18/12/2026');
    expect(html).toContain('Sao chép biên bản');

    const copyBtnTag = /<button[^>]*data-testid="quick-share-copy-btn"[^>]*>/.exec(html)?.[0] ?? '';
    expect(copyBtnTag).toContain('aria-busy="false"');
    expect(copyBtnTag).toContain('min-h-11 sm:min-h-0');
    const conciseBtnTag = /<button[^>]*data-testid="quick-share-copy-format-concise"[^>]*>/.exec(html)?.[0] ?? '';
    expect(conciseBtnTag).toContain('min-h-11 sm:min-h-0');
    const fullBtnTag = /<button[^>]*data-testid="quick-share-copy-format-full"[^>]*>/.exec(html)?.[0] ?? '';
    expect(fullBtnTag).toContain('min-h-11 sm:min-h-0');

    const ids = [...html.matchAll(/\s+id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('produces zero duplicate DOM IDs when two MeetingQuickShareSheet instances render on the same page (#10614)', () => {
    const zaloPairHtml = renderWithIntl(
      <>
        <MeetingQuickShareSheet
          open
          onOpenChange={() => undefined}
          meetingId="mtg-1"
          slug="cong-ty"
          title="Họp tuần"
          language="vi"
          results={sampleResults()}
          initialTab="zalo"
        />
        <MeetingQuickShareSheet
          open
          onOpenChange={() => undefined}
          meetingId="mtg-1"
          slug="cong-ty"
          title="Họp tuần"
          language="vi"
          results={sampleResults()}
          initialTab="zalo"
        />
      </>,
    );
    const zaloIds = [...zaloPairHtml.matchAll(/\s+id="([^"]+)"/g)].map((m) => m[1]);
    expect(zaloIds.length).toBeGreaterThanOrEqual(2);
    expect(new Set(zaloIds).size).toBe(zaloIds.length);
    const previewIds = [...zaloPairHtml.matchAll(/\s+id="(quick-share-[^"]+-copy-preview)"/g)].map((m) => m[1]);
    expect(previewIds).toHaveLength(2);
    expect(previewIds[0]).not.toBe(previewIds[1]);

    const emailPairHtml = renderWithIntl(
      <>
        <MeetingQuickShareSheet
          open
          onOpenChange={() => undefined}
          meetingId="mtg-1"
          slug="cong-ty"
          title="Họp tuần"
          language="vi"
          results={sampleResults()}
          initialTab="email"
        />
        <MeetingQuickShareSheet
          open
          onOpenChange={() => undefined}
          meetingId="mtg-1"
          slug="cong-ty"
          title="Họp tuần"
          language="vi"
          results={sampleResults()}
          initialTab="email"
        />
      </>,
    );
    const emailIds = [...emailPairHtml.matchAll(/\s+id="([^"]+)"/g)].map((m) => m[1]);
    expect(emailIds).toHaveLength(2);
    expect(new Set(emailIds).size).toBe(2);
  });

  it('handles malformed non-array results.items safely when rendering MeetingQuickShareSheet (#10614)', () => {
    const malformed = {
      ...sampleResults(),
      items: undefined as unknown as ActionItemView[],
    };
    const html = renderWithIntl(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="cong-ty"
        title="Họp tuần"
        language="vi"
        results={malformed}
        initialTab="zalo"
      />,
    );
    expect(html).toContain('Đã thống nhất phạm vi triển khai quý 1.');
  });
});

// #8815: an item assigned to an org member is copied with the member's name as the org knows it, and the free-text `who` of the minutes only when there is no member to name.
describe('the owner named in the copied text (#8815)', () => {
  const USER_LAN = '11111111-1111-4111-8111-111111111111';
  const USER_NAM = '22222222-2222-4222-8222-222222222222';
  const members = [
    { userId: USER_LAN, displayName: 'Nguyễn Thị Lan', email: 'lan@example.test' },
    { userId: USER_NAM, displayName: null, email: 'nam@example.test' },
  ];

  it('names the assigned member from the org members, the email when the member has no name, and the free text when the member is unknown or there is none', () => {
    const copy = minutesCopyItems(
      [
        sampleItem({ id: 'a', who: 'chị Lan', whoUserId: USER_LAN }),
        sampleItem({ id: 'b', who: 'Nam', whoUserId: USER_NAM }),
        // A member who left the org: the words of the minutes stay.
        sampleItem({ id: 'c', who: 'Hoa', whoUserId: '33333333-3333-4333-8333-333333333333' }),
        // No member assigned: the words of the minutes.
        sampleItem({ id: 'd', who: 'Minh', whoUserId: null }),
      ],
      members,
    );
    expect(copy.map((i) => i.who)).toEqual(['Nguyễn Thị Lan', 'nam@example.test', 'Hoa', 'Minh']);
    // Without the members (not loaded yet) everything falls back to the words of the minutes.
    expect(minutesCopyItems([sampleItem({ who: 'chị Lan', whoUserId: USER_LAN })], []).map((i) => i.who)).toEqual(['chị Lan']);
  });

  it("writes the member's name into the Copy-as-Text preview once the org members are read", () => {
    client.current.setQueryData(['org', 'get'], { role: 'owner', members });
    const html = renderWithIntl(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="cong-ty"
        title="Họp tuần"
        language="vi"
        results={sampleResults({ items: [sampleItem({ who: 'chị Lan', whoUserId: USER_LAN })] })}
        initialTab="zalo"
      />,
    );
    expect(html).toContain('Nguyễn Thị Lan · Hạn: 18/12/2026');
    expect(html).not.toContain('chị Lan · Hạn');
    client.current.clear();
  });
});

describe('MeetingQuickShare mounted DOM hardening (#10614)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.current.clear();
    copyHook.override = null;
    tabsHook.onValueChange = null;
    followupHook.mountedMeetingIds.length = 0;
  });

  beforeEach(() => {
    client.current.clear();
    copyHook.override = null;
    tabsHook.onValueChange = null;
    followupHook.mountedMeetingIds.length = 0;
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    copyHook.override = null;
    tabsHook.onValueChange = null;
    followupHook.mountedMeetingIds.length = 0;
    await domHarness.teardownScopedDom();
  });

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi', useStrictMode = true) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          const wrapped = (
            <QueryClientProvider client={client.current}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>
          );
          root.render(useStrictMode ? <StrictMode>{wrapped}</StrictMode> : wrapped);
          await flushMicrotasks();
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
          await flushMicrotasks();
        });
        domHarness.setMountedRoot(null);
      },
    };
  }

  it('closes MeetingQuickShareTrigger and remounts sheet state cleanly when org slug changes', async () => {
    copyHook.override = vi.fn(async () => true);

    const view = mount(
      <MeetingQuickShareTrigger
        meetingId="mtg-1"
        slug="org-a"
        title="Họp tuần"
        language="vi"
        isRecorder
        results={sampleResults()}
      />,
    );
    await view.render();

    // Open sheet, send email, switch to Zalo concise mode, and copy.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-quick-share-trigger"]'));
    });
    expect(view.container.querySelector('[data-testid="meeting-quick-share-sheet"]')).not.toBeNull();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="mock-followup-send"]'));
    });
    expect(view.container.querySelector('[data-testid="quick-share-email-done"]')).not.toBeNull();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-tab-zalo"]'));
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-copy-format-concise"]'));
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-copy-btn"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe(
      viMessages.meetings.quickShare.copiedRecap,
    );

    // Switching org slug closes the trigger's sheet synchronously without mounting FollowupBody for the new org.
    followupHook.mountedMeetingIds.length = 0;
    await view.render(
      <MeetingQuickShareTrigger
        meetingId="mtg-1"
        slug="org-b"
        title="Họp tuần"
        language="vi"
        isRecorder
        results={sampleResults()}
      />,
    );
    expect(view.container.querySelector('[data-testid="meeting-quick-share-sheet"]')).toBeNull();
    expect(followupHook.mountedMeetingIds).toEqual([]);

    // Switching back to the original org stays closed (never auto-reopens).
    await view.render(
      <MeetingQuickShareTrigger
        meetingId="mtg-1"
        slug="org-a"
        title="Họp tuần"
        language="vi"
        isRecorder
        results={sampleResults()}
      />,
    );
    expect(view.container.querySelector('[data-testid="meeting-quick-share-sheet"]')).toBeNull();
    expect(followupHook.mountedMeetingIds).toEqual([]);

    // Reopening starts fresh on email tab with no prior org's queued banner or copy state.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="meeting-quick-share-trigger"]'));
    });
    expect(view.container.querySelector('[data-testid="quick-share-panel-email"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="quick-share-email-done"]')).toBeNull();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-tab-zalo"]'));
    });
    expect(view.container.querySelector('[data-testid="quick-share-copy-format-full"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe('');
  });

  it('resets sheet state and cancels pending copy timers when slug changes directly on MeetingQuickShareSheet', async () => {
    vi.useFakeTimers();
    copyHook.override = vi.fn(async () => true);

    const view = mount(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-a"
        title="Họp tuần"
        language="vi"
        results={sampleResults()}
        initialTab="email"
      />,
    );
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="mock-followup-send"]'));
    });
    expect(view.container.querySelector('[data-testid="quick-share-email-done"]')).not.toBeNull();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-tab-zalo"]'));
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-copy-format-concise"]'));
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-copy-btn"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe(
      viMessages.meetings.quickShare.copiedRecap,
    );

    // Change slug while sheet remains open -> synchronously remounts inner state, clearing emailQueued, copyMode, copyState, and pending timer.
    await view.render(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-b"
        title="Họp tuần"
        language="vi"
        results={sampleResults()}
        initialTab="email"
      />,
    );
    expect(view.container.querySelector('[data-testid="quick-share-panel-email"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="quick-share-email-done"]')).toBeNull();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-tab-zalo"]'));
    });
    expect(view.container.querySelector('[data-testid="quick-share-copy-format-full"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe('');

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe('');
  });

  it('mounts FollowupBody only once on direct slug switch after sendRevision > 0 (no stale double-mount)', async () => {
    const view = mount(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-a"
        title="Họp tuần"
        language="vi"
        results={sampleResults()}
        initialTab="email"
      />,
      'vi',
      false,
    );
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="mock-followup-send"]'));
    });
    expect(view.container.querySelector('[data-testid="quick-share-email-done"]')).not.toBeNull();
    followupHook.mountedMeetingIds.length = 0;

    await view.render(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-b"
        title="Họp tuần"
        language="vi"
        results={sampleResults()}
        initialTab="email"
      />,
    );
    expect(followupHook.mountedMeetingIds).toEqual(['mtg-1']);
    expect(view.container.querySelector('[data-testid="quick-share-panel-email"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="quick-share-email-done"]')).toBeNull();
  });

  it('clears emailQueued, copyState, and pending copy timer on external open -> false transition', async () => {
    vi.useFakeTimers();
    copyHook.override = vi.fn(async () => true);

    const view = mount(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-a"
        title="Họp tuần"
        language="vi"
        results={sampleResults()}
        initialTab="email"
      />,
    );
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="mock-followup-send"]'));
    });
    expect(view.container.querySelector('[data-testid="quick-share-email-done"]')).not.toBeNull();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-tab-zalo"]'));
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-copy-btn"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe(
      viMessages.meetings.quickShare.copied,
    );

    // Close externally via prop change (never firing onOpenChange).
    await view.render(
      <MeetingQuickShareSheet
        open={false}
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-a"
        title="Họp tuần"
        language="vi"
        results={sampleResults()}
        initialTab="email"
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });

    // Reopen externally: both copyState and emailQueued were cleared.
    await view.render(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-a"
        title="Họp tuần"
        language="vi"
        results={sampleResults()}
        initialTab="email"
      />,
    );
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe('');

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-tab-email"]'));
    });
    expect(view.container.querySelector('[data-testid="quick-share-email-done"]')).toBeNull();
  });

  it('serializes rapid copy clicks with synchronous copyingRef lock, exposes aria-busy, and recovers from rejected copyText calls', async () => {
    const firstCopy = createDeferred<boolean>();
    const copySpy = vi.fn<(_text: string, _env: CopyEnv) => Promise<boolean>>().mockImplementationOnce(() => firstCopy.promise);
    copyHook.override = copySpy;

    const view = mount(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-a"
        title="Họp tuần"
        language="vi"
        results={sampleResults()}
        initialTab="zalo"
      />,
    );
    await view.render();

    const copyBtn = () => view.container.querySelector('[data-testid="quick-share-copy-btn"]')!;
    expect(copyBtn().getAttribute('aria-busy')).toBe('false');

    // Rapid double-click in same tick hits synchronous copyingRef lock before re-render.
    await act(async () => {
      clickNode(copyBtn());
      clickNode(copyBtn());
    });
    expect(copySpy).toHaveBeenCalledTimes(1);
    expect(copyBtn().getAttribute('aria-busy')).toBe('true');

    // Third click while still pending after re-render is also blocked.
    await act(async () => {
      clickNode(copyBtn());
    });
    expect(copySpy).toHaveBeenCalledTimes(1);

    // Resolve first copy -> aria-busy clears and copied status renders.
    await act(async () => {
      firstCopy.resolve(true);
      await flushMicrotasks();
    });
    expect(copyBtn().getAttribute('aria-busy')).toBe('false');
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe(
      viMessages.meetings.quickShare.copied,
    );

    // Unexpected rejection from copyText is caught safely, selects preview, and releases lock for retry.
    const preview = view.container.querySelector('[data-testid="quick-share-copy-preview"]') as FakeDomNode & {
      select?: ReturnType<typeof vi.fn>;
    };
    const selectSpy = vi.fn();
    preview.select = selectSpy;

    copySpy.mockImplementationOnce(() => Promise.reject(new Error('unexpected clipboard failure')));
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(copySpy).toHaveBeenCalledTimes(2);
    expect(copyBtn().getAttribute('aria-busy')).toBe('false');
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe(
      viMessages.meetings.quickShare.copyFailed,
    );
    expect(selectSpy).toHaveBeenCalledTimes(1);

    // Next click works because copyingRef was released in finally.
    copySpy.mockImplementationOnce(async () => true);
    await act(async () => {
      clickNode(copyBtn());
      await flushMicrotasks();
    });
    expect(copySpy).toHaveBeenCalledTimes(3);
    expect(copyBtn().getAttribute('aria-busy')).toBe('false');
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe(
      viMessages.meetings.quickShare.copied,
    );
  });

  it('ignores invalid Tabs onValueChange values and resets stale copyState on tab switch or live plainText change', async () => {
    copyHook.override = vi.fn(async () => true);

    const view = mount(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-a"
        title="Họp tuần 1"
        language="vi"
        results={sampleResults()}
        initialTab="zalo"
      />,
    );
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-copy-btn"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe(
      viMessages.meetings.quickShare.copied,
    );

    // Invalid tab values are ignored; active panel and copy status remain untouched.
    await act(async () => {
      tabsHook.onValueChange?.('unknown-tab');
      tabsHook.onValueChange?.('__proto__');
    });
    expect(view.container.querySelector('[data-testid="quick-share-panel-zalo"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe(
      viMessages.meetings.quickShare.copied,
    );

    // Updating plainText while sheet stays open clears stale copy feedback.
    await view.render(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-a"
        title="Họp tuần 2"
        language="vi"
        results={sampleResults()}
        initialTab="zalo"
      />,
    );
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe('');

    // Copy again, then switch to another valid tab and back -> stale copy feedback is cleared.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-copy-btn"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe(
      viMessages.meetings.quickShare.copied,
    );

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-tab-link"]'));
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-tab-zalo"]'));
    });
    expect(view.container.querySelector('[data-testid="quick-share-copy-status"]')?.textContent).toBe('');
  });

  it('treats NaN and negative transcriptUnread as tainted in both full and concise modes and disables copy', async () => {
    const draftNaN = sampleResults({
      published: null,
      draft: sampleResult('draft', 'Bản nháp chưa đọc hết', ['Quyết định nháp'], false),
      items: [],
      transcriptUnread: Number.NaN,
    });

    const view = mount(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-a"
        title="Họp nháp"
        language="vi"
        results={draftNaN}
        initialTab="zalo"
      />,
    );
    await view.render();

    // Full mode fails closed on NaN transcriptUnread.
    expect(view.container.querySelector('[data-testid="quick-share-copy-preview"]')?.value).toBe('');
    expect(view.container.querySelector('[data-testid="quick-share-copy-btn"]')?.disabled).toBe(true);

    // Concise mode also fails closed and renders the empty-recap hint.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="quick-share-copy-format-concise"]'));
    });
    expect(view.container.querySelector('[data-testid="quick-share-copy-preview"]')?.value).toBe('');
    expect(view.container.querySelector('[data-testid="quick-share-copy-concise-empty"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="quick-share-copy-btn"]')?.disabled).toBe(true);

    // Negative transcriptUnread also fails closed in both modes.
    await view.render(
      <MeetingQuickShareSheet
        open
        onOpenChange={() => undefined}
        meetingId="mtg-1"
        slug="org-a"
        title="Họp nháp"
        language="vi"
        results={{ ...draftNaN, transcriptUnread: -3 }}
        initialTab="zalo"
      />,
    );
    expect(view.container.querySelector('[data-testid="quick-share-copy-preview"]')?.value).toBe('');
    expect(view.container.querySelector('[data-testid="quick-share-copy-concise-empty"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="quick-share-copy-btn"]')?.disabled).toBe(true);
  });

  it('assigns unique DOM IDs across two simultaneously mounted MeetingQuickShareSheet instances', async () => {
    const view = mount(
      <>
        <MeetingQuickShareSheet
          open
          onOpenChange={() => undefined}
          meetingId="mtg-1"
          slug="org-a"
          title="Họp tuần"
          language="vi"
          results={sampleResults()}
          initialTab="zalo"
        />
        <MeetingQuickShareSheet
          open
          onOpenChange={() => undefined}
          meetingId="mtg-1"
          slug="org-a"
          title="Họp tuần"
          language="vi"
          results={sampleResults()}
          initialTab="zalo"
        />
      </>,
    );
    await view.render();

    const previews = view.container.querySelectorAll('[data-testid="quick-share-copy-preview"]');
    expect(previews).toHaveLength(2);
    const id0 = previews[0]?.getAttribute('id') ?? '';
    const id1 = previews[1]?.getAttribute('id') ?? '';
    expect(id0).toMatch(/^quick-share-.+-copy-preview$/);
    expect(id1).toMatch(/^quick-share-.+-copy-preview$/);
    expect(id0).not.toBe(id1);

    const allWithId = view.container.querySelectorAll('[id]');
    const ids = allWithId.map((node) => node.getAttribute('id')).filter((v): v is string => Boolean(v));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
