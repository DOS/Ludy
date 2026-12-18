// SPDX-License-Identifier: AGPL-3.0-only
// Component and mounted DOM tests for #9951: Social Calendar post thumbnails with toolbar toggle and auto-compact.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cloneElement, createContext, createElement, isValidElement, useContext, useState, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Locale } from '../src/i18n/locale.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { addDays, dayId, startOfDay, startOfWeek, type CalendarMedia, type CalendarPost } from '../src/lib/social-calendar.ts';
import { createScopedDomHarness, type FakeDomNode } from './fake-dom.ts';

const harness = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  aiEnabled: true,
  fetchSpy: vi.fn<(fileId: string) => Promise<Blob>>(),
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
  installedModules: () => ['social'],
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
  useNavigate: () => vi.fn(),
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
      apply: () => Promise.resolve({}),
      get: (_t, prop: string) => clientProxy([...path, prop]),
    });
  return {
    orpc: node([]),
    client: clientProxy([]),
    queryClient: harness.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    fetchFile: (fileId: string) => harness.fetchSpy(fileId),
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
    Popover: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      return isValidElement(render)
        ? cloneElement(render as ReactElement<Record<string, unknown>>, { ...rest, onClick }, children)
        : <button type="button" onClick={onClick} {...rest}>{children}</button>;
    },
    PopoverContent: ({ children }: { children?: ReactNode }) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div>{children}</div> : null;
    },
    PopoverTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children?: ReactNode }) => <div role="dialog">{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SocialCalendar } = await import('../src/components/social-calendar.tsx');
const { FileSource } = await import('../src/components/social-media-source.tsx');

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const names = new Map<string, string>([[uuid(1), 'Fanpage Hoa Mai']]);

const makeMedia = (
  n: number,
  opts: { mime?: string; altText?: string | null; durationMs?: number | null; filename?: string | null } = {},
): CalendarMedia => ({
  fileId: uuid(5000 + n),
  altText: opts.altText ?? null,
  mime: opts.mime ?? 'image/jpeg',
  sizeBytes: 24_000,
  durationMs: opts.durationMs ?? null,
  width: 1200,
  height: 675,
  filename: opts.filename ?? `media-${n}.jpg`,
});

const makePost = (
  n: number,
  body: string,
  at: Date,
  media: CalendarMedia[] = [],
  variantMedia: CalendarMedia[] = [],
  ownMedia = false,
) =>
  ({
    id: uuid(n),
    revision: 1,
    title: null,
    body,
    media,
    scheduledAt: at.toISOString(),
    labelIds: [],
    recurrence: null,
    recurrenceSourceId: null,
    assigneeUserId: null,
    dueAt: null,
    openComments: 0,
    origin: 'human',
    tainted: false,
    variants: [
      {
        id: uuid(1000 + n),
        connectionId: uuid(1),
        provider: 'facebook_page',
        status: 'scheduled',
        effectiveAt: at.toISOString(),
        queueSlotAt: null,
        queuePaused: false,
        error: null,
        ownMedia,
        media: variantMedia,
        effective: { body },
      },
    ],
  }) as unknown as CalendarPost;

function clickNode(node: FakeDomNode) {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
    },
  };
}

describe('SocialCalendar post thumbnails (#9951)', () => {
  const dom = createScopedDomHarness();
  let memoryStore = createMemoryStorage();
  let createObjectUrlSpy: ReturnType<typeof vi.spyOn>;
  let revokeObjectUrlSpy: ReturnType<typeof vi.spyOn>;

  const futureMonday = startOfWeek(addDays(startOfDay(new Date()), 7));
  const atDay = (offset: number, hour: number, minute = 0) => {
    const d = addDays(futureMonday, offset);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute);
  };

  beforeEach(() => {
    harness.queryClient.clear();
    harness.aiEnabled = true;
    harness.fetchSpy.mockReset();
    harness.fetchSpy.mockImplementation(async (fileId) => new Blob([fileId], { type: 'image/jpeg' }));
    memoryStore = createMemoryStorage();
    vi.stubGlobal('localStorage', memoryStore.storage);
    let seq = 0;
    createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++seq}`);
    revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
    createObjectUrlSpy.mockRestore();
    revokeObjectUrlSpy.mockRestore();
    vi.unstubAllGlobals();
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
          <FileSource.Provider value={{ key: 'test-social-media', fetch: (id) => harness.fetchSpy(id) }}>
            <I18nProvider>{node}</I18nProvider>
          </FileSource.Provider>
        </QueryClientProvider>,
      );
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    return container;
  }

  it('renders wide 16:9 thumbnails with +N, video duration, PDF card (no fetch), and alt fallbacks for <= 3 posts in week-condensed and week views', async () => {
    const imgPost = makePost(1, 'Bộ sưu tập áo dài Tết', atDay(0, 9), [
      makeMedia(1, { altText: 'Áo dài đỏ thêu hoa' }),
      makeMedia(2, { altText: 'Ảnh phụ 2' }),
      makeMedia(3, { altText: 'Ảnh phụ 3' }),
    ]);
    const videoPost = makePost(2, 'Hậu trường quay phim', atDay(0, 11), [
      makeMedia(4, { mime: 'video/mp4', durationMs: 75_000, filename: 'hau-truong.mp4' }),
    ]);
    const pdfPost = makePost(3, 'Bảng giá tháng 12', atDay(0, 14), [
      makeMedia(5, { mime: 'application/pdf', filename: 'bang-gia-t12.pdf' }),
    ]);
    // Variant media override on Tuesday: variant's own image should win over post media.
    const overridePost = makePost(
      4,
      'Bài có ảnh riêng theo kênh',
      atDay(1, 10),
      [makeMedia(6, { altText: 'Ảnh gốc bài viết' })],
      [makeMedia(7, { altText: '', filename: '' })],
      true,
    );
    harness.queryClient.setQueryData(['social', 'posts', 'list'], [imgPost, videoPost, pdfPost, overridePost]);

    for (const view of ['week-condensed', 'week'] as const) {
      harness.fetchSpy.mockClear();
      const container = await mount(
        <SocialCalendar
          slug="hoa-mai"
          names={names}
          canDecide
          canWrite
          period={{ view, date: dayId(futureMonday) }}
          onPeriod={() => undefined}
        />,
        'vi',
      );

      const thumbs = container.querySelectorAll('[data-testid="calendar-chip-thumb"]');
      expect(thumbs, view).toHaveLength(4);
      for (const thumb of thumbs) {
        expect(thumb.getAttribute('data-density'), view).toBe('wide');
        expect(thumb.className, view).toContain('aspect-video');
      }

      // Multi-media +2 badge on the 3-image post.
      const countBadge = container.querySelector('[data-testid="calendar-thumb-count"]');
      expect(countBadge?.textContent, view).toContain('+2');

      // Video renders <video> and duration badge (1:15).
      const videos = container.querySelectorAll('video');
      expect(videos, view).toHaveLength(1);
      expect(videos[0]?.getAttribute('aria-label'), view).toBe('hau-truong.mp4');
      const videoBadge = container.querySelector('[data-testid="calendar-thumb-video-badge"]');
      expect(videoBadge?.textContent, view).toContain('1:15');

      // PDF renders a compact PDF card without fetching blob bytes.
      const pdfCard = container.querySelector('[data-testid="calendar-thumb-pdf"]');
      expect(pdfCard, view).not.toBeNull();
      expect(pdfCard?.getAttribute('role'), view).toBe('img');
      expect(pdfCard?.getAttribute('aria-label'), view).toBe('bang-gia-t12.pdf');

      // Image alt text uses altText when present, and falls back to caption when both altText and filename are empty.
      const imgs = container.querySelectorAll('img');
      expect(imgs.map((img) => img.getAttribute('alt')), view).toEqual([
        'Áo dài đỏ thêu hoa',
        'Bài có ảnh riêng theo kênh',
      ]);
      for (const img of imgs) {
        expect(img.getAttribute('loading'), view).toBe('lazy');
        expect(img.getAttribute('draggable'), view).toBe('false');
      }

      // First pass fetches only image/video lead items (1, 4, 7), skipping PDF (5), extra gallery items (2, 3), and
      // overridden post media (6); second pass reuses the infinite-stale cache with zero duplicate fetches.
      const fetchedIds = harness.fetchSpy.mock.calls.map((c) => c[0]);
      if (view === 'week-condensed') {
        expect(fetchedIds).toEqual([uuid(5001), uuid(5004), uuid(5007)]);
      } else {
        expect(fetchedIds).toEqual([]);
      }
      await dom.teardownScopedDom();
    }
  });

  it('auto-compacts days with >= 4 posts to horizontal square thumbnails while lighter days stay wide', async () => {
    const busyPosts = Array.from({ length: 4 }, (_, i) =>
      makePost(10 + i, `Bài bận ${i + 1}`, atDay(0, 8 + i), [
        makeMedia(20 + i, { altText: `Ảnh bận ${i + 1}` }),
        ...(i === 0 ? [makeMedia(99, { altText: 'Ảnh thêm' })] : []),
      ]),
    );
    const lightPost = makePost(30, 'Bài ngày vắng', atDay(2, 10), [
      makeMedia(30, { altText: 'Ảnh ngày vắng' }),
    ]);
    harness.queryClient.setQueryData(['social', 'posts', 'list'], [...busyPosts, lightPost]);

    const container = await mount(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        period={{ view: 'week-condensed', date: dayId(futureMonday) }}
        onPeriod={() => undefined}
      />,
      'vi',
    );

    const monCol = container.querySelector(`[data-day="${dayId(futureMonday)}"]`)!;
    const wedCol = container.querySelector(`[data-day="${dayId(addDays(futureMonday, 2))}"]`)!;
    const monThumbs = monCol.querySelectorAll('[data-testid="calendar-chip-thumb"]');
    const wedThumbs = wedCol.querySelectorAll('[data-testid="calendar-chip-thumb"]');

    expect(monThumbs).toHaveLength(4);
    for (const thumb of monThumbs) {
      expect(thumb.getAttribute('data-density')).toBe('compact');
      expect(thumb.className).toContain('size-10');
    }
    expect(monCol.querySelector('[data-testid="calendar-thumb-count"]')?.textContent).toContain('+1');

    expect(wedThumbs).toHaveLength(1);
    expect(wedThumbs[0]?.getAttribute('data-density')).toBe('wide');
    expect(wedThumbs[0]?.className).toContain('aspect-video');
  });

  it('toggles thumbnails OFF and back ON from the toolbar, persists preference, revokes object URLs, and skips media fetches when OFF', async () => {
    const mediaPost = makePost(40, 'Bài có ảnh', atDay(0, 9), [makeMedia(40, { altText: 'Ảnh chiến dịch' })]);
    const textOnlyPost = makePost(41, 'Bài chỉ có chữ', atDay(0, 11), []);
    harness.queryClient.setQueryData(['social', 'posts', 'list'], [mediaPost, textOnlyPost]);

    const container = await mount(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        period={{ view: 'week-condensed', date: dayId(futureMonday) }}
        onPeriod={() => undefined}
      />,
      'vi',
    );

    // Only the media post renders a thumbnail; text-only post has zero placeholder boxes.
    expect(container.querySelectorAll('[data-testid="calendar-chip"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid="calendar-chip-thumb"]')).toHaveLength(1);

    const toggle = container.querySelector('[data-testid="calendar-thumbnails-toggle"]')!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toContain('Ảnh xem trước');
    expect(toggle.className).toContain('pointer-coarse:min-h-11');
    expect(toggle.className).toContain('max-md:min-h-11');

    // Toggle OFF -> removes thumbnails, revokes object URL, and persists 'off'.
    await act(async () => {
      clickNode(toggle);
      await Promise.resolve();
    });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelectorAll('[data-testid="calendar-chip-thumb"]')).toHaveLength(0);
    expect(revokeObjectUrlSpy).toHaveBeenCalled();
    expect(memoryStore.map.get('ludy.social.calendar.thumbnails.hoa-mai')).toBe('off');

    // Remounting with persisted 'off' renders zero thumbnails and performs zero blob fetches.
    await dom.teardownScopedDom();
    harness.queryClient.clear();
    harness.queryClient.setQueryData(['social', 'posts', 'list'], [mediaPost, textOnlyPost]);
    harness.fetchSpy.mockClear();

    const remounted = await mount(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        period={{ view: 'week-condensed', date: dayId(futureMonday) }}
        onPeriod={() => undefined}
      />,
      'vi',
    );
    expect(remounted.querySelectorAll('[data-testid="calendar-chip-thumb"]')).toHaveLength(0);
    expect(harness.fetchSpy).not.toHaveBeenCalled();

    // Toggle back ON -> restores thumbnail and persists 'on'.
    const remountedToggle = remounted.querySelector('[data-testid="calendar-thumbnails-toggle"]')!;
    expect(remountedToggle.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      clickNode(remountedToggle);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(remountedToggle.getAttribute('aria-pressed')).toBe('true');
    expect(remounted.querySelectorAll('[data-testid="calendar-chip-thumb"]')).toHaveLength(1);
    expect(memoryStore.map.get('ludy.social.calendar.thumbnails.hoa-mai')).toBe('on');
    expect(harness.fetchSpy).toHaveBeenCalledWith(uuid(5040));
  });

  it('keeps month view text-only (toggle hidden, no thumbnails, no blob fetches) and stays clean with AI off', async () => {
    harness.aiEnabled = false;
    const mediaPost = makePost(50, 'Bài tháng có ảnh', atDay(0, 9), [makeMedia(50, { altText: 'Ảnh tháng' })]);
    harness.queryClient.setQueryData(['social', 'posts', 'list'], [mediaPost]);

    const container = await mount(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        period={{ view: 'month', date: dayId(futureMonday) }}
        onPeriod={() => undefined}
      />,
      'vi',
    );

    expect(container.querySelector('[data-testid="calendar-thumbnails-toggle"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="calendar-chip-thumb"]')).toHaveLength(0);
    expect(harness.fetchSpy).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Hỏi Uy');

    // English locale toggle labels stay accessible and prefix-consistent.
    setActiveLocale('en');
    const enHtml = renderToStaticMarkup(
      <QueryClientProvider client={harness.queryClient}>
        <I18nProvider>
          <SocialCalendar
            slug="hoa-mai"
            names={names}
            canDecide
            canWrite
            period={{ view: 'week-condensed', date: dayId(futureMonday) }}
            onPeriod={() => undefined}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(enHtml).toContain('data-testid="calendar-thumbnails-toggle"');
    expect(enHtml).toContain('>Thumbnails<');
    expect(enHtml).toContain('aria-label="Thumbnails: switch to compact text"');
  });

  it('defers media blob fetches until IntersectionObserver reports visibility and skips observers for PDFs', async () => {
    let observedCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();
    class FakeIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observedCallback = cb;
      }
      observe() {
        observeSpy();
      }
      disconnect() {
        disconnectSpy();
      }
    }
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);

    const mediaPost = makePost(60, 'Bài lazy load', atDay(0, 9), [makeMedia(60, { altText: 'Ảnh lazy' })]);
    const pdfPost = makePost(61, 'Tài liệu PDF', atDay(0, 11), [
      makeMedia(61, { mime: 'application/pdf', filename: 'tai-lieu.pdf' }),
    ]);
    harness.queryClient.setQueryData(['social', 'posts', 'list'], [mediaPost, pdfPost]);

    const container = await mount(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        period={{ view: 'week-condensed', date: dayId(futureMonday) }}
        onPeriod={() => undefined}
      />,
      'vi',
    );

    expect(container.querySelectorAll('[data-testid="calendar-chip-thumb"]')).toHaveLength(2);
    // Only the image card registers an observer; the PDF card skips IntersectionObserver entirely.
    expect(observeSpy).toHaveBeenCalledTimes(1);
    expect(harness.fetchSpy).not.toHaveBeenCalled();

    await act(async () => {
      observedCallback?.([{ isIntersecting: true }]);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(harness.fetchSpy).toHaveBeenCalledWith(uuid(5060));
    expect(disconnectSpy).toHaveBeenCalled();
  });
});
