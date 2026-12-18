// SPDX-License-Identifier: AGPL-3.0-only
// Regression and mounted DOM tests for #9891: Social Calendar condensed week view (Tuần gọn / Week condensed).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cloneElement, createContext, createElement, isValidElement, useContext, useState, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '../src/i18n/locale.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { addDays, dayId, startOfDay, startOfWeek, type CalendarPost } from '../src/lib/social-calendar.ts';
import { createScopedDomHarness, type FakeDomNode } from './fake-dom.ts';

const harness = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  aiEnabled: true,
  onClientCall: null as ((path: string[], input: unknown) => Promise<unknown>) | null,
  onNavigate: vi.fn(),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://api.example.com',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'hoa-mai',
}));

vi.mock('../src/lib/auth.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/auth.ts')>();
  return {
    ...original,
    getConfig: () => ({
      authUrl: 'http://localhost:54321',
      authAnonKey: 'test-anon-key',
      aiEnabled: harness.aiEnabled,
    }),
  };
});

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/org-modules.ts')>()),
  installedModules: () => ['social', 'ads'],
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
  dismissToast: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to: _to,
    params: _params,
    search: _search,
    ...rest
  }: { children?: ReactNode; to?: string; params?: Record<string, string>; search?: unknown } & Record<string, unknown>) =>
    createElement('a', { href: '#post', ...rest }, children),
  useNavigate: () => harness.onNavigate,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  harness.queryClient = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (o?: { input?: { undated?: boolean } }) => {
            const queryKey = o?.input?.undated ? [...path, 'undated'] : path;
            return {
              queryKey,
              queryFn: () => {
                const cached = harness.queryClient.getQueryData(queryKey);
                if (cached !== undefined) return Promise.resolve(cached);
                const joined = path.join('.');
                if (joined === 'social.queues.openSlots') return Promise.resolve({ paused: false, slots: [] });
                if (joined === 'social.occasions.off') return Promise.resolve({ off: [] });
                return Promise.resolve([]);
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const clientProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      apply: (_t, _thisArg, argList: unknown[]) =>
        harness.onClientCall ? harness.onClientCall(path, argList[0]) : Promise.resolve({}),
      get: (_t, prop: string) => clientProxy([...path, prop]),
    });
  return {
    orpc: node([]),
    client: clientProxy([]),
    queryClient: harness.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    fetchFile: () => Promise.reject(new Error('not fetched')),
  };
});

vi.mock('@ludy/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({
    render,
    children,
    ...rest
  }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) =>
    isValidElement(render)
      ? cloneElement(render as ReactElement<Record<string, unknown>>, rest, children)
      : <span {...rest}>{children}</span>,
  TooltipContent: () => null,
}));

vi.mock('@ludy/ui/components/popover', () => {
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (v: boolean) => void;
      children?: ReactNode;
    }) => {
      const [internalOpen, setInternalOpen] = useState(false);
      const isOpen = open === undefined ? internalOpen : Boolean(open);
      const setOpen = (next: boolean) => {
        if (open === undefined) setInternalOpen(next);
        onOpenChange?.(next);
      };
      return <PopoverCtx.Provider value={{ open: isOpen, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        return cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({
      children,
      align: _align,
      side: _side,
      sideOffset: _sideOffset,
      container: _container,
      ...rest
    }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
      <div {...rest}>{children}</div>
    ),
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-mock-dialog="">{children}</div> : null),
  DialogContent: ({
    children,
    showCloseButton: _s,
    initialFocus: _i,
    closeLabel: _c,
    ...rest
  }: { children?: ReactNode; showCloseButton?: boolean; initialFocus?: unknown; closeLabel?: string } & Record<string, unknown>) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <h3 {...rest}>{children}</h3>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SocialCalendar } = await import('../src/components/social-calendar.tsx');

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const names = new Map<string, string>([
  [uuid(1), 'Fanpage Hoa Mai'],
  [uuid(2), 'IG Hoa Mai'],
  [uuid(3), 'Zalo Hoa Mai'],
  [uuid(4), 'TikTok Hoa Mai'],
]);

const makeVariant = (
  n: number,
  status: string,
  effectiveAt: string | null,
  connection = 1,
  provider = 'facebook_page',
) =>
  ({
    id: uuid(1000 + n),
    connectionId: uuid(connection),
    provider,
    status,
    effectiveAt,
    queueSlotAt: null,
    queuePaused: false,
    error: null,
    effective: { body: '' },
  }) as unknown as CalendarPost['variants'][number];

const makePost = (
  n: number,
  body: string,
  variants: CalendarPost['variants'],
  scheduledAt: string | null = null,
) =>
  ({
    id: uuid(n),
    revision: 2,
    title: null,
    body,
    scheduledAt,
    labelIds: [],
    recurrence: null,
    recurrenceSourceId: null,
    assigneeUserId: null,
    dueAt: null,
    openComments: 0,
    variants: variants.map((v) => ({ ...v, effective: { body } })),
  }) as unknown as CalendarPost;

const renderStatic = (node: ReactNode, locale: Locale = 'vi') => {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={harness.queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
};

const count = (html: string, needle: string) => html.split(needle).length - 1;

function clickNode(node: FakeDomNode) {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function makeDataTransfer() {
  const store = new Map<string, string>();
  return {
    effectAllowed: 'none',
    dropEffect: 'none',
    setData: (type: string, value: string) => store.set(type, value),
    getData: (type: string) => store.get(type) ?? '',
  };
}

describe('SocialCalendar condensed week view (#9891)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    harness.queryClient.clear();
    harness.aiEnabled = true;
    harness.onClientCall = null;
    harness.onNavigate.mockReset();
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  async function mount(node: ReactNode, locale: Locale = 'vi'): Promise<FakeDomNode> {
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    setActiveLocale(locale);
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={harness.queryClient}>
          <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    return container;
  }

  it('renders 7 condensed columns, timezone badge, today highlight, localized switcher, and zero hourly rows', () => {
    harness.queryClient.setQueryData(['social', 'posts', 'list'], []);
    const viHtml = renderStatic(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        period={{ view: 'week-condensed' }}
        onPeriod={() => undefined}
      />,
      'vi',
    );
    expect(viHtml).toContain('data-testid="calendar-week-condensed"');
    expect(count(viHtml, 'data-testid="condensed-day-column"')).toBe(7);
    expect(count(viHtml, 'data-today="true"')).toBe(1);
    expect(count(viHtml, 'data-hour=')).toBe(0);
    expect(viHtml).toContain('grid-cols-1 gap-px bg-border sm:grid-cols-7');
    expect(viHtml).toContain('>Tháng<');
    expect(viHtml).toContain('>Tuần<');
    expect(viHtml).toContain('>Tuần gọn<');
    const tzMatch = /data-testid="calendar-timezone-badge"[^>]*>.*?aria-hidden="true">(GMT[+-]\d{2}:\d{2})</.exec(viHtml);
    expect(tzMatch?.[1]).toMatch(/^GMT[+-]\d{2}:\d{2}$/);
    expect(viHtml).toContain(`Múi giờ ${tzMatch?.[1]}`);

    const enHtml = renderStatic(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        period={{ view: 'week-condensed' }}
        onPeriod={() => undefined}
      />,
      'en',
    );
    expect(enHtml).toContain('>Month<');
    expect(enHtml).toContain('>Week<');
    expect(enHtml).toContain('>Week condensed<');
    expect(enHtml).toContain(`Timezone ${tzMatch?.[1]}`);
  });

  it('places Vietnamese occasions directly under the date header above notes, Ads flights, and posts', () => {
    // 2027-02-06 is Tet 2027 (Saturday in week 2027-02-01..2027-02-07).
    const tetPost = makePost(10, 'Chúc mừng năm mới', [
      makeVariant(10, 'scheduled', new Date(2027, 1, 6, 9, 0).toISOString(), 1, 'facebook_page'),
      makeVariant(11, 'scheduled', new Date(2027, 1, 6, 9, 0).toISOString(), 2, 'instagram'),
      makeVariant(12, 'scheduled', new Date(2027, 1, 6, 9, 0).toISOString(), 3, 'zalo_oa'),
      makeVariant(13, 'scheduled', new Date(2027, 1, 6, 9, 0).toISOString(), 4, 'tiktok'),
    ]);
    harness.queryClient.setQueryData(['social', 'posts', 'list'], [tetPost]);
    harness.queryClient.setQueryData(['social', 'calendarNotes', 'list'], [
      { id: uuid(50), title: 'Nghỉ lễ Tết', startsOn: '2027-02-06', endsOn: '2027-02-06', color: 'amber', body: null },
    ]);
    harness.queryClient.setQueryData(['ads', 'flights'], [
      {
        draftId: uuid(60),
        launchId: null,
        state: 'draft',
        name: 'Chiến dịch Tết',
        objective: 'traffic',
        startOn: '2027-02-06',
        endOn: '2027-02-06',
        dailyBudget: '200000',
        currency: 'VND',
        origin: 'human',
        sourcePostId: null,
      },
    ]);

    const html = renderStatic(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        period={{ view: 'week-condensed', date: '2027-02-06' }}
        onPeriod={() => undefined}
      />,
      'vi',
    );
    const colStart = html.indexOf('data-day="2027-02-06"');
    const colEnd = html.indexOf('data-day="2027-02-07"');
    expect(colStart).toBeGreaterThan(-1);
    expect(colEnd).toBeGreaterThan(colStart);
    const satHtml = html.slice(colStart, colEnd);

    const occasionIdx = satHtml.indexOf('data-testid="occasion-chip"');
    const noteIdx = satHtml.indexOf('Nghỉ lễ Tết');
    const flightIdx = satHtml.indexOf('Chiến dịch Tết');
    const chipIdx = satHtml.indexOf('data-testid="calendar-chip"');
    expect(occasionIdx).toBeGreaterThan(-1);
    expect(noteIdx).toBeGreaterThan(occasionIdx);
    expect(flightIdx).toBeGreaterThan(noteIdx);
    expect(chipIdx).toBeGreaterThan(flightIdx);

    // Multi-channel chip shows up to 3 platform brand icons plus "+1" overflow.
    expect(satHtml).toContain('data-testid="chip-channel-icons"');
    expect(satHtml).toContain('data-platform="facebook_page"');
    expect(satHtml).toContain('data-platform="instagram"');
    expect(satHtml).toContain('data-platform="zalo_oa"');
    expect(satHtml).toContain('>+1<');
    // Touch target parity on phone screens.
    expect(satHtml).toContain('max-md:min-h-11');
    expect(satHtml).toContain('pointer-coarse:min-h-11');
  });

  it('interleaves open queue slots, posts, and recommended best times chronologically under a channel filter and handles +N overflow', () => {
    // Pick next week's Wednesday so the entire week is in the future.
    const futureBase = addDays(startOfDay(new Date()), 7);
    const nextWed = addDays(futureBase, (3 - futureBase.getDay() + 7) % 7);
    const wedId = dayId(nextWed);
    const pastWed = (weeksBack: number, hour: number) => {
      const d = addDays(startOfDay(new Date()), -7 * weeksBack);
      const wed = addDays(d, -((d.getDay() - 3 + 7) % 7));
      return new Date(wed.getFullYear(), wed.getMonth(), wed.getDate(), hour).toISOString();
    };
    const atWed = (hour: number) => new Date(nextWed.getFullYear(), nextWed.getMonth(), nextWed.getDate(), hour).toISOString();

    const p10 = makePost(20, 'Bài mười giờ', [makeVariant(20, 'scheduled', atWed(10), 1, 'facebook_page')]);
    const p15 = makePost(21, 'Bài chiều ba giờ', [makeVariant(21, 'scheduled', atWed(15), 1, 'facebook_page')]);
    harness.queryClient.setQueryData(['social', 'posts', 'list'], [p15, p10]);
    harness.queryClient.setQueryData(['social', 'queues', 'openSlots'], {
      paused: false,
      slots: [{ at: atWed(9), labelId: null, label: null }],
    });
    harness.queryClient.setQueryData(
      ['social', 'metrics', 'summary'],
      [
        { connectionId: uuid(1), publishedAt: pastWed(2, 11), metrics: { reactions: 50 } },
        { connectionId: uuid(1), publishedAt: pastWed(3, 11), metrics: { reactions: 50 } },
        { connectionId: uuid(1), publishedAt: pastWed(4, 11), metrics: { reactions: 50 } },
        { connectionId: uuid(1), publishedAt: pastWed(2, 16), metrics: { reactions: 5 } },
        { connectionId: uuid(1), publishedAt: pastWed(3, 17), metrics: { reactions: 5 } },
      ],
    );

    const html = renderStatic(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        filters={{ connectionId: uuid(1) }}
        period={{ view: 'week-condensed', date: wedId }}
        onPeriod={() => undefined}
      />,
      'vi',
    );
    const colStart = html.indexOf(`data-day="${wedId}"`);
    const thuId = dayId(addDays(nextWed, 1));
    const colEnd = html.indexOf(`data-day="${thuId}"`);
    const wedHtml = html.slice(colStart, colEnd);

    const slot09 = wedHtml.indexOf('data-testid="open-slot"');
    const post10 = wedHtml.indexOf('Bài mười giờ');
    const best11 = wedHtml.indexOf('data-testid="best-slot"');
    const post15 = wedHtml.indexOf('Bài chiều ba giờ');
    expect(slot09).toBeGreaterThan(-1);
    expect(post10).toBeGreaterThan(slot09);
    expect(best11).toBeGreaterThan(post10);
    expect(post15).toBeGreaterThan(best11);

    // Overflow "+N" appears past the 20-chip week limit.
    const many = Array.from({ length: 22 }, (_, i) =>
      makePost(300 + i, `Bài số ${i + 1}`, [
        makeVariant(300 + i, 'scheduled', new Date(nextWed.getFullYear(), nextWed.getMonth(), nextWed.getDate(), 6 + Math.floor(i / 2), (i % 2) * 20).toISOString(), 1, 'facebook_page'),
      ]),
    );
    harness.queryClient.setQueryData(['social', 'posts', 'list'], many);
    const overflowHtml = renderStatic(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        period={{ view: 'week-condensed', date: wedId }}
        onPeriod={() => undefined}
      />,
      'vi',
    );
    expect(count(overflowHtml, 'data-testid="calendar-more"')).toBe(1);
    expect(overflowHtml).toContain('+2');
  });

  it('supports drag-and-drop rescheduling between day columns without hourly grid rows, plus drop onto open slots', async () => {
    const futureMonday = startOfWeek(addDays(startOfDay(new Date()), 7));
    const tuesday = addDays(futureMonday, 1);
    const thursday = addDays(futureMonday, 3);
    const tuesday0930 = new Date(tuesday.getFullYear(), tuesday.getMonth(), tuesday.getDate(), 9, 30);
    const thursday0930 = new Date(thursday.getFullYear(), thursday.getMonth(), thursday.getDate(), 9, 30);
    const thursday1400 = new Date(thursday.getFullYear(), thursday.getMonth(), thursday.getDate(), 14, 0);

    const movable = makePost(40, 'Bài kéo thả', [makeVariant(40, 'scheduled', tuesday0930.toISOString(), 1, 'facebook_page')]);
    harness.queryClient.setQueryData(['social', 'posts', 'list'], [movable]);
    harness.queryClient.setQueryData(['social', 'queues', 'openSlots'], {
      paused: false,
      slots: [{ at: thursday1400.toISOString(), labelId: null, label: null }],
    });

    const calls: Array<{ path: string[]; input: unknown }> = [];
    harness.onClientCall = async (path, input) => {
      calls.push({ path, input });
      return {};
    };

    const container = await mount(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        filters={{ connectionId: uuid(1) }}
        period={{ view: 'week-condensed', date: dayId(futureMonday) }}
        onPeriod={() => undefined}
      />,
      'vi',
    );

    const chip = container.querySelector('[data-testid="calendar-chip"]')!;
    const thursdayCol = container.querySelector(`[data-day="${dayId(thursday)}"]`)!;
    expect(chip).not.toBeNull();
    expect(thursdayCol).not.toBeNull();

    const dt = makeDataTransfer();
    await act(async () => {
      chip.dispatchEvent({ type: 'dragstart', bubbles: true, cancelable: true, dataTransfer: dt });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Condensed week view never injects empty 24-hour drop rows during drag.
    expect(container.querySelectorAll('[data-hour]')).toHaveLength(0);

    await act(async () => {
      thursdayCol.dispatchEvent({ type: 'dragover', bubbles: true, cancelable: true, dataTransfer: dt });
      thursdayCol.dispatchEvent({ type: 'drop', bubbles: true, cancelable: true, dataTransfer: dt });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(calls.some((c) => c.path.join('.') === 'social.variants.reschedule')).toBe(true);
    const reschedule = calls.find((c) => c.path.join('.') === 'social.variants.reschedule');
    expect(reschedule?.input).toEqual({
      variantId: uuid(1040),
      at: thursday0930.toISOString(),
      expectedAt: tuesday0930.toISOString(),
    });

    // Drop onto an open queue slot schedules directly into that slot.
    const movedChip = container.querySelector('[data-testid="calendar-chip"]')!;
    const openSlot = container.querySelector('[data-testid="open-slot"]')!;
    expect(movedChip).not.toBeNull();
    expect(openSlot).not.toBeNull();
    const dtSlot = makeDataTransfer();
    await act(async () => {
      movedChip.dispatchEvent({ type: 'dragstart', bubbles: true, cancelable: true, dataTransfer: dtSlot });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      openSlot.dispatchEvent({ type: 'dragover', bubbles: true, cancelable: true, dataTransfer: dtSlot });
      openSlot.dispatchEvent({ type: 'drop', bubbles: true, cancelable: true, dataTransfer: dtSlot });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const schedule = calls.find((c) => c.path.join('.') === 'social.variants.schedule');
    expect(schedule?.input).toEqual({
      postId: uuid(40),
      variantIds: [uuid(1040)],
      queue: true,
      slotAt: thursday1400.toISOString(),
    });
  });

  it('preserves bulk selection mode and works cleanly with AI disabled without adding any coworker chat buttons', async () => {
    harness.aiEnabled = false;
    const futureMonday = startOfWeek(addDays(startOfDay(new Date()), 7));
    const draftAt = new Date(futureMonday.getFullYear(), futureMonday.getMonth(), futureMonday.getDate(), 10, 0).toISOString();
    const draftPost = makePost(70, 'Nháp chọn hàng loạt', [makeVariant(70, 'draft', draftAt, 1, 'facebook_page')], draftAt);
    harness.queryClient.setQueryData(['social', 'posts', 'list'], [draftPost]);

    let pickedIds: string[] = [];
    const container = await mount(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        period={{ view: 'week-condensed', date: dayId(futureMonday) }}
        onPeriod={() => undefined}
        bulk={(selectedPosts) => {
          pickedIds = selectedPosts.map((p) => p.id);
          return <div data-testid="bulk-bar-probe">{`selected:${selectedPosts.length}`}</div>;
        }}
      />,
      'vi',
    );

    expect(container.textContent).not.toContain('Hỏi Uy');
    expect(container.querySelector('[data-testid="calendar-week-condensed"]')).not.toBeNull();

    // Enter bulk selection mode and pick the condensed chip.
    const pickButton = container.querySelectorAll('button').find((b) => b.textContent.includes('Chọn bài'))!;
    expect(pickButton).not.toBeNull();
    await act(async () => {
      clickNode(pickButton);
      await Promise.resolve();
    });

    const selectableChip = container.querySelector('button[data-testid="calendar-chip"]')!;
    expect(selectableChip).not.toBeNull();
    expect(selectableChip.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      clickNode(selectableChip);
      await Promise.resolve();
    });
    expect(selectableChip.getAttribute('aria-pressed')).toBe('true');
    expect(pickedIds).toEqual([uuid(70)]);
  });
});
