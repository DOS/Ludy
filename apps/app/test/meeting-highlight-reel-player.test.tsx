// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for MeetingHighlightReelPlayer, MeetingReelPage, LinkedMeetings reel entry,
// and ProjectMeetingsCard reel entry (#12393): verifies per-meeting video ticket minting + disposal on switch/unmount,
// audio blob URL creation + revocation on switch/unmount, raw timeupdate bounded auto-advance (ON/OFF),
// Prev/Next/playlist switching, speed control, synced captions, expired-media text-only fallback,
// internal-only copy link with zero forbidden params, viewer denial before RPC, and preserved project empty-state test IDs.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HighlightReel, HighlightReelItem, MeetingOfTarget, ProjectMeeting } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';
import { parseMeetingReelSearch, reelSearchToRpcInput, REEL_FORBIDDEN_PARAMS } from '../src/lib/meeting-reel.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '01900000-0000-7000-8000-000000000101';
const MEETING_2 = '01900000-0000-7000-8000-000000000102';
const MEETING_3 = '01900000-0000-7000-8000-000000000103';
const HL_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const HL_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const HL_3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
const DEAL_1 = '01900000-0000-7000-8000-000000000001';
const PROJECT_1 = '01900000-0000-7000-8000-000000000021';
const USER_1 = '01900000-0000-7000-8000-000000000901';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  params: { slug: 'acme' } as Record<string, unknown>,
  search: {} as Record<string, unknown>,
  navigateCalls: [] as Array<Record<string, unknown>>,
  orgRole: 'member' as 'owner' | 'admin' | 'member' | 'viewer',
  reelCalls: [] as unknown[],
  reelData: { items: [], truncated: false } as HighlightReel,
  reelError: null as Error | null,
  byTargetRows: [] as MeetingOfTarget[],
  projectRows: [] as ProjectMeeting[],
  videoTickets: [] as string[],
  audioFetches: [] as string[],
  blobCounter: 0,
  createdObjectUrls: [] as string[],
  revokedObjectUrls: [] as string[],
  copiedTexts: [] as string[],
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:3000',
  apiUrl: (path: string, origin = 'http://localhost:3000') => `${origin}${path}`,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const queryKey = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey,
              queryFn: async () => {
                if (route === 'org.get') {
                  return { orgId: 'org-acme', slug: 'acme', role: state.orgRole };
                }
                if (route === 'meetings.highlight.listReel') {
                  state.reelCalls.push(opts?.input);
                  if (state.reelError) throw state.reelError;
                  return state.reelData;
                }
                if (route === 'meetings.links.byTarget') {
                  return state.byTargetRows;
                }
                if (route === 'meetings.links.projectCard') {
                  return state.projectRows;
                }
                if (route === 'meetings.list') {
                  return [];
                }
                if (route === 'me.get') {
                  return { userId: USER_1 };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      meetings: {
        links: { add: vi.fn(async () => ({ id: 'link-1' })) },
      },
    },
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    apiFetch: vi.fn(async (url: string) => {
      state.audioFetches.push(url);
      return { blob: async () => new Blob(['audio-data'], { type: 'audio/webm' }) };
    }),
    fetchVideoTicket: vi.fn(async (meetingId: string) => {
      const ticket = `ticket-${meetingId.slice(-3)}-${state.videoTickets.length + 1}`;
      state.videoTickets.push(ticket);
      return { ticket, expiresInSeconds: 300 };
    }),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'meetings', 'projects'] }),
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `d:${v.slice(0, 10)}`,
    dateTime: (v: string) => `dt:${v.slice(0, 16)}`,
    time: (v: string) => `t:${v.slice(11, 16)}`,
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    aiAmount: (v: string) => `$${v}`,
    money: (amount: string, currency = 'VND') => `${amount} ${currency}`,
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => state.params,
    useSearch: () => state.search,
    useNavigate: () => (opts: Record<string, unknown>) => {
      state.navigateCalls.push(opts);
      return Promise.resolve();
    },
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, unknown>;
    } & Record<string, unknown>) => {
      const resolved = to
        .replace('$slug', params?.slug ?? '')
        .replace('$id', params?.id ?? '');
      const qs =
        search && Object.keys(search).length > 0
          ? `?${new URLSearchParams(
              Object.entries(search)
                .filter(([, v]) => v !== undefined && v !== null)
                .map(([k, v]) => [k, String(v)]),
            ).toString()}`
          : '';
      return createElement('a', { href: `${resolved}${qs}`, ...rest }, children);
    },
  };
});

vi.mock('../src/components/meeting-ask-customer.tsx', () => ({
  MeetingAskCustomer: () => null,
}));

vi.mock('../src/components/meeting-project-status.tsx', () => ({
  MeetingProjectStatus: () => null,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingHighlightReelPlayer } = await import('../src/components/meeting-highlight-reel-player.tsx');
const { MeetingReelPage } = await import('../src/routes/meeting-reel.tsx');
const { LinkedMeetings } = await import('../src/components/linked-meetings.tsx');
const { ProjectMeetingsCard } = await import('../src/components/project-meetings-card.tsx');

const makeReelItem = (over: Partial<HighlightReelItem> & { highlightId: string; meetingId: string }): HighlightReelItem => ({
  highlightId: over.highlightId,
  meetingId: over.meetingId,
  meetingTitle: over.meetingTitle ?? 'Hop khach hang',
  meetingStartedAt: over.meetingStartedAt ?? '2026-12-10T02:00:00.000Z',
  startSeconds: over.startSeconds ?? 10,
  endSeconds: over.endSeconds ?? 20,
  clipEndSeconds: over.clipEndSeconds ?? 25,
  quote: over.quote ?? 'Chot dieu khoan bao gia.',
  speakerLabel: over.speakerLabel === undefined ? 'Chi Lan' : over.speakerLabel,
  captionSegments: over.captionSegments ?? [
    { startSeconds: 10, endSeconds: 18, speakerLabel: 'Chi Lan', text: 'Doan phu de 1.' },
    { startSeconds: 18, endSeconds: 25, speakerLabel: 'Anh Minh', text: 'Doan phu de 2.' },
  ],
  mine: over.mine ?? false,
  markedBy: over.markedBy === undefined ? 'Anh Minh' : over.markedBy,
  hasAudio: over.hasAudio ?? true,
  hasVideo: over.hasVideo ?? false,
  durationSeconds: over.durationSeconds === undefined ? 300 : over.durationSeconds,
});

function attachFakeMedia(node: FakeDomNode) {
  const playCalls: number[] = [];
  const pauseCalls: number[] = [];
  const media = node as unknown as FakeDomNode & {
    paused: boolean;
    ended: boolean;
    readyState: number;
    duration: number;
    currentTime: number;
    playbackRate: number;
    play: () => Promise<void>;
    pause: () => void;
  };
  media.paused = true;
  media.ended = false;
  media.readyState = 4;
  media.duration = 300;
  media.currentTime = 0;
  media.playbackRate = 1;
  media.play = async () => {
    playCalls.push(media.currentTime);
    media.paused = false;
    node.dispatchEvent({ type: 'play' });
  };
  media.pause = () => {
    pauseCalls.push(media.currentTime);
    media.paused = true;
    node.dispatchEvent({ type: 'pause' });
  };
  return { media, playCalls, pauseCalls };
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, target: node, currentTarget: node });
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('MeetingHighlightReelPlayer & reel entry points (#12393)', () => {
  const harness = createScopedDomHarness();
  let body: FakeDomNode;
  let origCreateObjectURL: typeof URL.createObjectURL | undefined;
  let origRevokeObjectURL: typeof URL.revokeObjectURL | undefined;
  let origNavigatorDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    body = harness.installScopedDom();
    state.queryClient.clear();
    state.params = { slug: 'acme' };
    state.search = {};
    state.navigateCalls = [];
    state.orgRole = 'member';
    state.reelCalls = [];
    state.reelData = { items: [], truncated: false };
    state.reelError = null;
    state.byTargetRows = [];
    state.projectRows = [];
    state.videoTickets = [];
    state.audioFetches = [];
    state.blobCounter = 0;
    state.createdObjectUrls = [];
    state.revokedObjectUrls = [];
    state.copiedTexts = [];
    setCurrentOrg('acme');
    setOrgModules(['kernel', 'crm', 'meetings', 'projects']);

    origCreateObjectURL = URL.createObjectURL;
    origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      state.blobCounter += 1;
      const url = `blob:reel-audio-${state.blobCounter}`;
      state.createdObjectUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      state.revokedObjectUrls.push(url);
    });

    origNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: vi.fn(async (text: string) => {
            state.copiedTexts.push(text);
          }),
        },
      },
    });
  });

  afterEach(async () => {
    if (origCreateObjectURL) URL.createObjectURL = origCreateObjectURL;
    if (origRevokeObjectURL) URL.revokeObjectURL = origRevokeObjectURL;
    if (origNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', origNavigatorDescriptor);
    }
    await harness.teardownScopedDom();
  });

  function mount(element: ReactNode) {
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    act(() => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            {element}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return {
      container,
      unmount: () => {
        act(() => {
          root.unmount();
        });
        harness.setMountedRoot(null);
      },
    };
  }

  it('plays video -> audio -> text-only clips sequentially, enforces bounded auto-advance, revokes blobs, and copies internal link without forbidden params', async () => {
    const items: HighlightReelItem[] = [
      makeReelItem({
        highlightId: HL_1,
        meetingId: MEETING_1,
        meetingTitle: 'Hop Video 1',
        startSeconds: 10,
        endSeconds: 20,
        clipEndSeconds: 25,
        hasVideo: true,
        hasAudio: true,
      }),
      makeReelItem({
        highlightId: HL_2,
        meetingId: MEETING_2,
        meetingTitle: 'Hop Audio 2',
        startSeconds: 30,
        endSeconds: 40,
        clipEndSeconds: 45,
        hasVideo: false,
        hasAudio: true,
        captionSegments: [
          { startSeconds: 30, endSeconds: 38, speakerLabel: 'Chi Lan', text: 'Audio dong 1.' },
          { startSeconds: 38, endSeconds: 45, speakerLabel: 'Anh Minh', text: 'Audio dong 2.' },
        ],
      }),
      makeReelItem({
        highlightId: HL_3,
        meetingId: MEETING_3,
        meetingTitle: 'Hop Text Only 3',
        startSeconds: 5,
        endSeconds: 15,
        clipEndSeconds: 20,
        hasVideo: false,
        hasAudio: false,
        quote: 'Chi con van ban trich dan.',
        captionSegments: [],
      }),
    ];

    const mounted = mount(
      <MeetingHighlightReelPlayer
        slug="acme"
        items={items}
        truncated
        origin="https://app.ludy.vn"
        search={{ targetKind: 'deal', targetId: DEAL_1, mine: true }}
      />,
    );
    await flushMicrotasks();

    // Clip 1: Video ticket minted; counter is 1 / 3; truncated notice visible.
    expect(findByTestId(mounted.container, 'reel-clip-counter')?.textContent).toBe('1 / 3');
    expect(findByTestId(mounted.container, 'reel-truncated-notice')).not.toBeNull();
    expect(state.videoTickets).toHaveLength(1);
    const videoEl = findByTestId(mounted.container, 'reel-video-el');
    expect(videoEl).not.toBeNull();
    const fakeVideo = attachFakeMedia(videoEl!);

    // Synced caption updates during playback and hitting clipEndSeconds triggers bounded stop + auto-advance to Clip 2.
    act(() => {
      fakeVideo.media.currentTime = 19;
      videoEl!.dispatchEvent({ type: 'timeupdate' });
    });
    expect(findByTestId(mounted.container, 'reel-caption-strip')?.textContent).toContain('Doan phu de 2.');

    act(() => {
      fakeVideo.media.currentTime = 25;
      videoEl!.dispatchEvent({ type: 'timeupdate' });
    });
    await flushMicrotasks();

    // Clip 2: Audio blob fetched; counter is 2 / 3.
    expect(fakeVideo.pauseCalls.length).toBeGreaterThanOrEqual(1);
    expect(findByTestId(mounted.container, 'reel-clip-counter')?.textContent).toBe('2 / 3');
    expect(state.audioFetches).toEqual([`/api/meetings/${MEETING_2}/audio`]);
    expect(state.createdObjectUrls).toEqual(['blob:reel-audio-1']);

    // Turn Auto-Advance OFF, hit clipEndSeconds -> stays on Clip 2 instead of advancing.
    const autoAdvBtn = findByTestId(mounted.container, 'reel-auto-advance')!;
    act(() => {
      clickNode(autoAdvBtn);
    });
    const audioEl = findByTestId(mounted.container, 'reel-audio-el')!;
    const fakeAudio = attachFakeMedia(audioEl);
    act(() => {
      fakeAudio.media.currentTime = 45;
      audioEl.dispatchEvent({ type: 'timeupdate' });
    });
    await flushMicrotasks();
    expect(findByTestId(mounted.container, 'reel-clip-counter')?.textContent).toBe('2 / 3');

    // Change speed to 1.5x -> applied to audio element.
    const speed15 = findByTestId(mounted.container, 'reel-speed-1.5')!;
    act(() => {
      clickNode(speed15);
    });
    expect(fakeAudio.media.playbackRate).toBe(1.5);

    // Step Next to Clip 3 (expired media text-only fallback) -> audio blob URL from Clip 2 is revoked!
    const nextBtn = findByTestId(mounted.container, 'reel-next')!;
    act(() => {
      clickNode(nextBtn);
    });
    await flushMicrotasks();
    expect(findByTestId(mounted.container, 'reel-clip-counter')?.textContent).toBe('3 / 3');
    expect(state.revokedObjectUrls).toEqual(['blob:reel-audio-1']);
    expect(findByTestId(mounted.container, 'reel-text-fallback')?.textContent).toContain('Chi con van ban trich dan.');

    // Copy internal reel link from a `mine=1` view emits internal /acme/meetings/reel URL scoped to the active clip's
    // meetingId (so teammates always reach older clips past top-30 wider scope), omits mine=1, and has ZERO forbidden params.
    const copyBtn = findByTestId(mounted.container, 'reel-copy-link')!;
    act(() => {
      clickNode(copyBtn);
    });
    await flushMicrotasks();
    expect(state.copiedTexts).toHaveLength(1);
    const copiedUrl = new URL(state.copiedTexts[0]!);
    expect(copiedUrl.pathname).toBe('/acme/meetings/reel');
    expect(copiedUrl.searchParams.get('meetingIds')).toBe(MEETING_3);
    expect(copiedUrl.searchParams.get('clip')).toBe(HL_3);
    expect(copiedUrl.searchParams.has('mine')).toBe(false);
    expect(copiedUrl.searchParams.has('targetKind')).toBe(false);
    expect(copiedUrl.searchParams.has('targetId')).toBe(false);
    for (const forbidden of REEL_FORBIDDEN_PARAMS) {
      expect(copiedUrl.searchParams.has(forbidden)).toBe(false);
    }

    // Playlist item click jumps back to Clip 1.
    const firstPlaylistBtn = findByTestId(mounted.container, 'reel-playlist-item-0')!;
    act(() => {
      clickNode(firstPlaylistBtn);
    });
    await flushMicrotasks();
    expect(findByTestId(mounted.container, 'reel-clip-counter')?.textContent).toBe('1 / 3');

    mounted.unmount();

    // Non-mine deal reel preserves targetKind + targetId + clip in copied internal URL.
    const dealMounted = mount(
      <MeetingHighlightReelPlayer
        slug="acme"
        items={[items[2]!]}
        origin="https://app.ludy.vn"
        search={{ targetKind: 'deal', targetId: DEAL_1 }}
      />,
    );
    await flushMicrotasks();
    act(() => {
      clickNode(findByTestId(dealMounted.container, 'reel-copy-link')!);
    });
    await flushMicrotasks();
    const dealCopied = new URL(state.copiedTexts[1]!);
    expect(dealCopied.pathname).toBe('/acme/meetings/reel');
    expect(dealCopied.searchParams.get('targetKind')).toBe('deal');
    expect(dealCopied.searchParams.get('targetId')).toBe(DEAL_1);
    expect(dealCopied.searchParams.get('clip')).toBe(HL_3);
    dealMounted.unmount();
  });

  it('pauses and unloads outgoing video element when switching between two video meetings while playing', async () => {
    const items: HighlightReelItem[] = [
      makeReelItem({
        highlightId: HL_1,
        meetingId: MEETING_1,
        meetingTitle: 'Video Meeting A',
        startSeconds: 10,
        endSeconds: 20,
        clipEndSeconds: 25,
        hasVideo: true,
        hasAudio: true,
      }),
      makeReelItem({
        highlightId: HL_2,
        meetingId: MEETING_2,
        meetingTitle: 'Video Meeting B',
        startSeconds: 5,
        endSeconds: 12,
        clipEndSeconds: 15,
        hasVideo: true,
        hasAudio: true,
      }),
    ];

    const mounted = mount(<MeetingHighlightReelPlayer slug="acme" items={items} />);
    await flushMicrotasks();

    const firstVideoEl = findByTestId(mounted.container, 'reel-video-el')!;
    const firstFake = attachFakeMedia(firstVideoEl);
    act(() => {
      clickNode(findByTestId(mounted.container, 'reel-play-pause')!);
    });
    await flushMicrotasks();
    expect(firstFake.playCalls.length).toBe(1);

    // Switch directly to second video meeting while first is playing -> first video is paused & a distinct keyed element mounts.
    act(() => {
      clickNode(findByTestId(mounted.container, 'reel-next')!);
    });
    await flushMicrotasks();
    expect(firstFake.pauseCalls.length).toBeGreaterThanOrEqual(1);
    expect(state.videoTickets).toHaveLength(2);
    expect(findByTestId(mounted.container, 'reel-clip-counter')?.textContent).toBe('2 / 2');
    const secondVideoEl = findByTestId(mounted.container, 'reel-video-el')!;
    expect(secondVideoEl).not.toBe(firstVideoEl);

    mounted.unmount();
  });

  it('refuses viewer role cleanly in MeetingReelPage before firing the sensitive listReel RPC', async () => {
    state.orgRole = 'viewer';
    const mounted = mount(<MeetingReelPage />);
    await flushMicrotasks();

    expect(state.reelCalls).toHaveLength(0);
    expect(findByTestId(mounted.container, 'highlight-reel-player')).toBeNull();
    expect(mounted.container.textContent).toContain('Không có quyền xem tuyển tập');

    mounted.unmount();
  });

  it('replaces the transcript with LoadError and drops it from the cache when a refetch fails', async () => {
    const reelKey = ['meetings', 'highlight', 'listReel'];
    const quote = 'Secret quote before revocation.';
    const captionSegments = [{ startSeconds: 10, endSeconds: 25, speakerLabel: 'Chi Lan', text: 'Secret caption line.' }];
    state.reelData = {
      items: [makeReelItem({ highlightId: HL_1, meetingId: MEETING_1, quote, captionSegments })],
      truncated: false,
    };
    const mounted = mount(<MeetingReelPage />);
    await flushMicrotasks();
    expect(mounted.container.textContent).toContain('Secret caption line.');

    state.reelError = new Error('Access revoked');
    await act(async () => {
      await state.queryClient.invalidateQueries({ queryKey: reelKey });
    });
    await flushMicrotasks();
    expect(state.reelCalls).toHaveLength(2);
    expect(findByTestId(mounted.container, 'load-error')).not.toBeNull();
    expect(findByTestId(mounted.container, 'highlight-reel-player')).toBeNull();
    expect(mounted.container.textContent).not.toContain('Secret');
    const cached = state.queryClient.getQueryCache().findAll({ queryKey: reelKey });
    expect(cached).toHaveLength(1);
    expect(cached[0]!.state.data).toBeUndefined();

    // Access is back: the retry button loads the reel again.
    state.reelError = null;
    act(() => {
      clickNode(findByTestId(mounted.container, 'load-error-retry')!);
    });
    await flushMicrotasks();
    expect(findByTestId(mounted.container, 'load-error')).toBeNull();
    expect(mounted.container.textContent).toContain('Secret caption line.');
    mounted.unmount();
  });

  it('never paints a reel cached before the mount while it is being revalidated', async () => {
    const stale: HighlightReel = {
      items: [makeReelItem({ highlightId: HL_1, meetingId: MEETING_1, quote: 'Secret cached quote.' })],
      truncated: false,
    };
    state.reelError = new Error('Access revoked');
    state.queryClient.setQueryData(['org', 'get'], { orgId: 'org-acme', slug: 'acme', role: 'member' });
    state.queryClient.setQueryData(
      ['meetings', 'highlight', 'listReel', reelSearchToRpcInput(parseMeetingReelSearch({}))],
      stale,
    );
    const mounted = mount(<MeetingReelPage />);
    expect(findByTestId(mounted.container, 'meeting-reel-page')).not.toBeNull();
    expect(findByTestId(mounted.container, 'highlight-reel-player')).toBeNull();
    expect(mounted.container.textContent).not.toContain('Secret');
    await flushMicrotasks();
    expect(state.reelCalls).toHaveLength(1);
    expect(findByTestId(mounted.container, 'load-error')).not.toBeNull();
    expect(mounted.container.textContent).not.toContain('Secret');
    mounted.unmount();
  });

  it('refetches live redactions on MeetingReelPage remount, preserves missing-clip notice on echoed navigate, and preserves active clip across list insertion', async () => {
    state.orgRole = 'member';
    state.search = { clip: HL_3 };
    state.reelData = {
      items: [makeReelItem({ highlightId: HL_1, meetingId: MEETING_1, quote: 'Original unredacted quote.' })],
      truncated: false,
    };

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    const renderPage = () => {
      act(() => {
        root.render(
          <QueryClientProvider client={state.queryClient}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingReelPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    renderPage();
    await flushMicrotasks();
    expect(state.reelCalls).toHaveLength(1);
    expect(container.textContent).toContain('Original unredacted quote.');
    expect(findByTestId(container, 'reel-clip-missing-notice')).not.toBeNull();

    // Feed the echoed navigate search (?clip=HL_1) back into the page and rerender: notice MUST stay visible!
    const lastNav = state.navigateCalls[state.navigateCalls.length - 1];
    expect(lastNav?.resetScroll).toBe(false);
    state.search = (lastNav?.search as Record<string, unknown>) ?? state.search;
    renderPage();
    await flushMicrotasks();
    expect(findByTestId(container, 'reel-clip-missing-notice')).not.toBeNull();

    act(() => {
      root.unmount();
    });
    harness.setMountedRoot(null);

    // Simulate returning from the source meeting after redacting the transcript: remount MUST refetch immediately.
    state.reelData = {
      items: [makeReelItem({ highlightId: HL_1, meetingId: MEETING_1, quote: '[REDACTED] quote.' })],
      truncated: false,
    };
    const second = mount(<MeetingReelPage />);
    await flushMicrotasks();
    expect(state.reelCalls).toHaveLength(2);
    expect(second.container.textContent).toContain('[REDACTED] quote.');
    expect(second.container.textContent).not.toContain('Original unredacted quote.');
    second.unmount();

    // Rerendering player with a new item inserted BEFORE the active clip keeps the same highlightId selected.
    const clipA = makeReelItem({ highlightId: HL_1, meetingId: MEETING_1, meetingTitle: 'Clip A' });
    const clipB = makeReelItem({ highlightId: HL_2, meetingId: MEETING_2, meetingTitle: 'Clip B' });
    const clipNew = makeReelItem({ highlightId: HL_3, meetingId: MEETING_3, meetingTitle: 'Clip Inserted First' });
    const pContainer = new FakeDomNode(1, 'div');
    body.appendChild(pContainer);
    const pRoot = createRoot(pContainer as unknown as Element);
    harness.setMountedRoot(pRoot);
    const renderPlayer = (list: HighlightReelItem[]) => {
      act(() => {
        pRoot.render(
          <QueryClientProvider client={state.queryClient}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingHighlightReelPlayer slug="acme" items={list} initialClipId={HL_2} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };
    renderPlayer([clipA, clipB]);
    await flushMicrotasks();
    expect(findByTestId(pContainer, 'reel-meeting-title')?.textContent).toBe('Clip B');
    expect(findByTestId(pContainer, 'reel-clip-counter')?.textContent).toBe('2 / 2');

    renderPlayer([clipNew, clipA, clipB]);
    await flushMicrotasks();
    expect(findByTestId(pContainer, 'reel-meeting-title')?.textContent).toBe('Clip B');
    expect(findByTestId(pContainer, 'reel-clip-counter')?.textContent).toBe('3 / 3');

    act(() => {
      pRoot.unmount();
    });
    harness.setMountedRoot(null);

    // Rerendering with updated quote on the active clip during playback MUST keep end-bound enforcement active.
    const videoB1 = makeReelItem({
      highlightId: HL_1,
      meetingId: MEETING_1,
      meetingTitle: 'Video Refetch Clip 1',
      startSeconds: 10,
      endSeconds: 20,
      clipEndSeconds: 25,
      quote: 'Initial quote',
      hasVideo: true,
      hasAudio: true,
    });
    const videoB2 = makeReelItem({
      highlightId: HL_2,
      meetingId: MEETING_2,
      meetingTitle: 'Video Refetch Clip 2',
      startSeconds: 5,
      endSeconds: 12,
      clipEndSeconds: 15,
      hasVideo: false,
      hasAudio: false,
    });
    const rContainer = new FakeDomNode(1, 'div');
    body.appendChild(rContainer);
    const rRoot = createRoot(rContainer as unknown as Element);
    harness.setMountedRoot(rRoot);
    const renderRefetchPlayer = (list: HighlightReelItem[]) => {
      act(() => {
        rRoot.render(
          <QueryClientProvider client={state.queryClient}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingHighlightReelPlayer slug="acme" items={list} initialClipId={HL_1} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };
    renderRefetchPlayer([videoB1, videoB2]);
    await flushMicrotasks();
    const vEl = findByTestId(rContainer, 'reel-video-el')!;
    const vFake = attachFakeMedia(vEl);
    // Simulate a background refetch changing only `quote` on active clip HL_1.
    renderRefetchPlayer([{ ...videoB1, quote: 'Refetched redacted quote' }, videoB2]);
    await flushMicrotasks();
    act(() => {
      vFake.media.currentTime = 25;
      vEl.dispatchEvent({ type: 'timeupdate' });
    });
    await flushMicrotasks();
    expect(vFake.pauseCalls.length).toBeGreaterThanOrEqual(1);
    expect(findByTestId(rContainer, 'reel-clip-counter')?.textContent).toBe('2 / 2');

    act(() => {
      rRoot.unmount();
    });
    harness.setMountedRoot(null);
  });

  it('renders reel entry link in LinkedMeetings and preserves project-meetings-empty-card when ProjectMeetingsCard has zero rows', async () => {
    // 1. ProjectMeetingsCard empty state MUST preserve data-testid="project-meetings-empty-card" and omit reel button.
    state.projectRows = [];
    const emptyProj = mount(<ProjectMeetingsCard projectId={PROJECT_1} showEmptyActions />);
    await flushMicrotasks();
    expect(findByTestId(emptyProj.container, 'project-meetings-empty-card')).not.toBeNull();
    expect(findByTestId(emptyProj.container, 'project-meetings-open-reel')).toBeNull();
    emptyProj.unmount();

    // 2. ProjectMeetingsCard with meetings renders reel entry link scoped to the project.
    state.queryClient.clear();
    state.projectRows = [
      {
        meetingId: MEETING_1,
        title: 'Hop du an 1',
        startedAt: '2026-12-10T02:00:00.000Z',
        visibility: 'org',
        decisions: 2,
        openItems: 1,
      },
    ];
    const nonEmptyProj = mount(<ProjectMeetingsCard projectId={PROJECT_1} />);
    await flushMicrotasks();
    const projReelLink = findByTestId(nonEmptyProj.container, 'project-meetings-open-reel');
    expect(projReelLink).not.toBeNull();
    expect(projReelLink?.attrs.get('href')).toBe(`/acme/meetings/reel?targetKind=project&targetId=${PROJECT_1}`);
    nonEmptyProj.unmount();

    // 3. LinkedMeetings for a deal with linked meetings renders reel entry link scoped to the deal.
    state.queryClient.clear();
    state.byTargetRows = [
      {
        linkId: 'link-1',
        meetingId: MEETING_1,
        title: 'Hop bao gia',
        startedAt: '2026-12-10T02:00:00.000Z',
        status: 'ready',
        visibility: 'org',
        recorderUserId: USER_1,
        decisions: 1,
        openItems: 0,
      },
    ];
    const linked = mount(<LinkedMeetings kind="deal" targetId={DEAL_1} />);
    await flushMicrotasks();
    const dealReelLink = findByTestId(linked.container, 'linked-meetings-open-reel');
    expect(dealReelLink).not.toBeNull();
    expect(dealReelLink?.attrs.get('href')).toBe(`/acme/meetings/reel?targetKind=deal&targetId=${DEAL_1}`);
    linked.unmount();
  });
});
