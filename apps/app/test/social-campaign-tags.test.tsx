// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM and static render tests for Social campaign & content tag filters, calendar tag pills,
// QuickTagPopover, PostRow quick tagging, and SocialComposePage tag picker + UTM prefill (#10271).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cloneElement, isValidElement, useState, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import type { CalendarPost } from '../src/lib/social-calendar.ts';

const CHANNEL_ID = '11111111-1111-4111-8111-111111111111';
const POST_ID = '22222222-2222-4222-8222-222222222222';
const CAMP_TET = '33333333-3333-4333-8333-333333333301';
const CAMP_SUMMER = '33333333-3333-4333-8333-333333333302';
const TAG_PROMO = '44444444-4444-4444-8444-444444444401';
const TAG_VIDEO = '44444444-4444-4444-8444-444444444402';
const TAG_TIP = '44444444-4444-4444-8444-444444444403';
const TAG_STORY = '44444444-4444-4444-8444-444444444404';
const TAG_EXTRA = '44444444-4444-4444-8444-444444444405';
const CREATED_TAG = '44444444-4444-4444-8444-444444444499';
const BY_USER = '55555555-5555-4555-8555-555555555555';

const LABELS = [
  { id: CAMP_TET, name: 'Tết 2027', color: 'red' as const, createdBy: BY_USER, postCount: 4, startsOn: '2027-01-20', endsOn: '2027-02-15', utmCampaign: 'tet-2027', utmMedium: 'social' },
  { id: CAMP_SUMMER, name: 'Hè rực rỡ', color: 'orange' as const, createdBy: BY_USER, postCount: 2, startsOn: '2027-06-01', endsOn: '2027-06-30', utmCampaign: 'he-2027', utmMedium: null },
  { id: TAG_PROMO, name: 'Khuyến mãi', color: 'green' as const, createdBy: BY_USER, postCount: 5, startsOn: null, endsOn: null, utmCampaign: null, utmMedium: null },
  { id: TAG_VIDEO, name: 'Video ngắn', color: 'blue' as const, createdBy: BY_USER, postCount: 3, startsOn: null, endsOn: null, utmCampaign: null, utmMedium: null },
  { id: TAG_TIP, name: 'Mẹo hay', color: 'purple' as const, createdBy: BY_USER, postCount: 1, startsOn: null, endsOn: null, utmCampaign: null, utmMedium: null },
  { id: TAG_STORY, name: 'Hậu trường', color: 'teal' as const, createdBy: BY_USER, postCount: 1, startsOn: null, endsOn: null, utmCampaign: null, utmMedium: null },
  { id: TAG_EXTRA, name: 'Khách hàng', color: 'pink' as const, createdBy: BY_USER, postCount: 1, startsOn: null, endsOn: null, utmCampaign: null, utmMedium: null },
];

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  search: {} as Record<string, unknown>,
  labels: [] as typeof LABELS,
  aiEnabled: false,
  aiMeter: { aiOn: false, state: 'none', percent: null as number | null, resetAt: null as string | null },
  setLabelsCalls: [] as Array<{ postId: string; labelIds: string[] }>,
  labelCreateCalls: [] as Array<{ name: string }>,
  postCreateCalls: [] as Array<Record<string, unknown>>,
  suggestLabelsCalls: [] as Array<Record<string, unknown>>,
  suggestLabelsImpl: null as ((input: Record<string, unknown>) => Promise<{ suggestions: Array<{ labelId: string; reason: string | null }> }>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts: { input?: Record<string, unknown> } = {}) => {
            const key = path.join('.');
            if (key === 'social.labels.list') return { queryKey: path, queryFn: async () => state.labels };
            if (key === 'channels.list') {
              return {
                queryKey: path,
                queryFn: async () => [{ id: CHANNEL_ID, provider: 'facebook_page', displayName: 'Tiệm Hoa Mai', status: 'active', scopes: [] }],
              };
            }
            if (key === 'social.channelAccess.mine') return { queryKey: path, queryFn: async () => ({ limited: false, connectionIds: [] }) };
            if (key === 'social.policies.list') return { queryKey: path, queryFn: async () => [] };
            if (key === 'social.reviewChecklist.list') return { queryKey: path, queryFn: async () => ({ items: [] }) };
            if (key === 'social.bannedWords.list') return { queryKey: path, queryFn: async () => [] };
            if (key === 'social.snippets.list') return { queryKey: path, queryFn: async () => [] };
            if (key === 'social.channelSets.list') return { queryKey: path, queryFn: async () => [] };
            if (key === 'social.queues.get') return { queryKey: [...path, opts.input?.connectionId ?? ''], queryFn: async () => ({ nextFree: [], paused: false }) };
            if (key === 'social.posts.aiPhotos') return { queryKey: path, queryFn: async () => ({ enabled: false }) };
            if (key === 'social.metrics.insights') return { queryKey: path, queryFn: async () => ({ channels: [], truncated: false }) };
            if (key === 'ai.meter') return { queryKey: path, queryFn: async () => state.aiMeter };
            if (key === 'chart.get') return { queryKey: path, queryFn: async () => ({ agents: [] }) };
            if (key === 'chart.templates') return { queryKey: path, queryFn: async () => [] };
            if (key === 'me.get') {
              return {
                queryKey: path,
                queryFn: async () => ({ userId: BY_USER, orgs: [{ id: 'o1', slug: 'hoa-mai', name: 'Hoa Mai', role: 'owner' }] }),
              };
            }
            return { queryKey: opts.input?.undated ? [...path, 'undated'] : path, queryFn: async () => [] };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: async () => ({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      social: {
        posts: {
          setLabels: vi.fn(async (input: { postId: string; labelIds: string[] }) => {
            state.setLabelsCalls.push(input);
            return { postId: input.postId, labelIds: input.labelIds };
          }),
          create: vi.fn(async (input: Record<string, unknown>) => {
            state.postCreateCalls.push(input);
            return { postId: POST_ID, revision: 1, variants: [] };
          }),
          submit: vi.fn(async () => ({})),
          suggestLabels: vi.fn(async (input: Record<string, unknown>) => {
            state.suggestLabelsCalls.push(input);
            if (state.suggestLabelsImpl) return state.suggestLabelsImpl(input);
            return { suggestions: [] };
          }),
        },
        labels: {
          create: vi.fn(async (input: { name: string }) => {
            state.labelCreateCalls.push(input);
            return { labelId: CREATED_TAG };
          }),
        },
      },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    fetchFile: () => Promise.reject(new Error('not fetched')),
    fetchConversationImage: () => Promise.reject(new Error('not called')),
    uploadFiles: () => Promise.reject(new Error('not uploaded')),
  };
});

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/org-modules.ts')>()),
  installedModules: () => ['social'],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: state.aiEnabled, modules: ['kernel', 'social'], channels: { oauth: [], sandbox: false } }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'hoa-mai' }),
    useSearch: () => state.search,
    useNavigate: () => vi.fn(),
    useBlocker: () => ({ status: 'idle', proceed: vi.fn(), reset: vi.fn() }),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to?: string; params?: Record<string, string> } & Record<string, unknown>) => {
      const href = (to ?? '').replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? '');
      return createElement('a', { href, ...rest }, children);
    },
  };
});

// Lightweight inline Popover mock for scoped fake-DOM and SSR tests: keeps trigger attributes and renders content inline.
vi.mock('@ludy/ui/components/popover', async () => {
  const { createElement } = await import('react');
  return {
    Popover: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-slot': 'popover' }, children),
    PopoverTrigger: ({ render, children, ...rest }: { render?: ReactElement<Record<string, unknown>>; children?: ReactNode } & Record<string, unknown>) =>
      render && isValidElement(render) ? cloneElement(render, rest, children) : createElement('button', { type: 'button', ...rest }, children),
    PopoverContent: ({ children, container: _c, align: _a, side: _s, sideOffset: _so, ...rest }: { children?: ReactNode; container?: unknown; align?: string; side?: string; sideOffset?: number } & Record<string, unknown>) =>
      createElement('div', { 'data-slot': 'popover-content', ...rest }, children),
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => createElement('h4', rest, children),
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div data-slot="dialog">{children}</div> : null),
  DialogContent: ({
    children,
    showCloseButton: _s,
    initialFocus: _i,
    finalFocus: _f,
    closeLabel: _c,
    ...rest
  }: { children?: ReactNode; showCloseButton?: boolean; initialFocus?: unknown; finalFocus?: unknown; closeLabel?: string } & Record<string, unknown>) => (
    <div role="dialog" aria-labelledby="day-dialog-title" {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div data-slot="dialog-header" {...rest}>
      {children}
    </div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <h3 id="day-dialog-title" {...rest}>
      {children}
    </h3>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <p data-slot="dialog-description" {...rest}>
      {children}
    </p>
  ),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div data-slot="dialog-footer" {...rest}>
      {children}
    </div>
  ),
  DialogClose: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <button {...rest}>{children}</button>,
  DialogTrigger: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <button {...rest}>{children}</button>,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { CampaignAndTagFilters, ComposeLabelPicker, LabelPicker, QuickTagPopover } = await import('../src/components/social-labels.tsx');
const { Chip, DayDialog, SocialCalendar } = await import('../src/components/social-calendar.tsx');
const { Agenda, PostRow } = await import('../src/routes/social.tsx');
const { SocialComposePage } = await import('../src/routes/social-post.tsx');
const { calendarGroups, calendarItems } = await import('../src/lib/social-calendar.ts');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter?.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function renderSsr(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

function makePost(labelIds: string[]): CalendarPost {
  return {
    id: POST_ID,
    revision: 1,
    title: null,
    body: 'Khai trương ưu đãi Tết',
    scheduledAt: '2027-01-25T02:00:00.000Z',
    updatedAt: '2027-01-20T02:00:00.000Z',
    archivedAt: null,
    labelIds,
    recurrence: null,
    recurrenceSourceId: null,
    assigneeUserId: null,
    dueAt: null,
    openComments: 0,
    variants: [
      {
        id: '66666666-6666-4666-8666-666666666666',
        connectionId: CHANNEL_ID,
        provider: 'facebook_page',
        status: 'scheduled',
        effectiveAt: '2027-01-25T02:00:00.000Z',
        queueSlotAt: null,
        queuePaused: false,
        error: null,
        effective: { body: 'Khai trương ưu đãi Tết', media: [] },
      },
    ],
  } as unknown as CalendarPost;
}

describe('Social campaign & content tag workflows (#10271)', () => {
  const domHarness = createScopedDomHarness();
  let hadLocation = false;
  let prevLocation: unknown;
  let hadHistory = false;
  let prevHistory: unknown;

  beforeEach(() => {
    state.qc.clear();
    state.search = {};
    state.labels = [...LABELS];
    state.aiEnabled = false;
    state.aiMeter = { aiOn: false, state: 'none', percent: null, resetAt: null };
    state.setLabelsCalls = [];
    state.labelCreateCalls = [];
    state.postCreateCalls = [];
    state.suggestLabelsCalls = [];
    state.suggestLabelsImpl = null;
    setActiveLocale('vi');
    hadLocation = 'location' in globalThis;
    prevLocation = (globalThis as Record<string, unknown>).location;
    hadHistory = 'history' in globalThis;
    prevHistory = (globalThis as Record<string, unknown>).history;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
    if (hadLocation) (globalThis as Record<string, unknown>).location = prevLocation;
    else delete (globalThis as Record<string, unknown>).location;
    if (hadHistory) (globalThis as Record<string, unknown>).history = prevHistory;
    else delete (globalThis as Record<string, unknown>).history;
  });

  async function mountNode(element: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    setActiveLocale(locale);
    const body = domHarness.installScopedDom();
    (globalThis as Record<string, unknown>).location = { hash: '', pathname: '/hoa-mai/social/new', search: '' };
    (globalThis as Record<string, unknown>).history = { state: null, replaceState: () => undefined };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>{element}</I18nProvider>
        </QueryClientProvider>,
      );
      await flushMicrotasks(12);
    });
    return container;
  }

  it('splits FilterBar into Campaign select and multi-select Content Tags popover, enforcing the 5-label cap and legacy compat', async () => {
    const updates: Array<{ campaign: string | undefined; tags: string[] | undefined; label: undefined }> = [];
    const container = await mountNode(
      <CampaignAndTagFilters
        labels={LABELS}
        campaign={CAMP_TET}
        tags={[TAG_PROMO, TAG_VIDEO, TAG_TIP, TAG_STORY]}
        onChange={(next) => updates.push(next)}
      />,
    );

    const select = container.querySelector('[data-testid="filter-campaign-select"]')!;
    expect(select).not.toBeNull();
    // Only campaign labels appear in the Campaign select (not plain tags).
    expect(select.textContent).toContain('Tết 2027');
    expect(select.textContent).toContain('Hè rực rỡ');
    expect(select.textContent).not.toContain('Khuyến mãi');

    const trigger = container.querySelector('[data-testid="filter-tags-trigger"]')!;
    expect(trigger.textContent).toContain('4 nhãn nội dung');
    expect(trigger.className).toContain('max-md:min-h-11');

    // Combined count is 5 (1 campaign + 4 tags): 5th unselected tag is disabled and warning shows.
    const extraBtn = container.querySelector(`[data-tag-id="${TAG_EXTRA}"]`)!;
    expect(extraBtn.disabled).toBe(true);
    expect(container.textContent).toContain('Lọc tối đa 5 chiến dịch và nhãn cùng lúc');

    // Clicking an active tag toggles it off and clears legacy label.
    const promoBtn = container.querySelector(`[data-tag-id="${TAG_PROMO}"]`)!;
    expect(promoBtn.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      clickNode(promoBtn);
      await flushMicrotasks();
    });
    expect(updates[0]).toEqual({ campaign: CAMP_TET, tags: [TAG_VIDEO, TAG_TIP, TAG_STORY], label: undefined });

    // Legacy ?label=<campaign> pre-selects the campaign dropdown cleanly.
    const legacyCampaignHtml = renderSsr(<CampaignAndTagFilters labels={LABELS} legacyLabel={CAMP_TET} onChange={() => undefined} />);
    expect(legacyCampaignHtml).toContain(`value="${CAMP_TET}"`);
    const legacyTagHtml = renderSsr(<CampaignAndTagFilters labels={LABELS} legacyLabel={TAG_PROMO} onChange={() => undefined} />);
    expect(legacyTagHtml).toContain('1 nhãn nội dung');
  });

  it('renders compact campaign/tag color pills with +N overflow on Calendar Chips and DayDialog, and gates QuickTagPopover to canWrite', () => {
    const post = makePost([TAG_VIDEO, CAMP_TET, TAG_PROMO, TAG_TIP]);
    const [group] = calendarGroups(calendarItems([post]));
    const names = new Map([[CHANNEL_ID, 'Tiệm Hoa Mai']]);

    // Month chip: campaigns sorted first, max 2 pills + "+2" overflow indicator.
    const monthChip = renderSsr(
      <Chip
        group={group!}
        slug="hoa-mai"
        names={names}
        labels={LABELS}
        draggable={false}
        picked={null}
        onToggle={() => undefined}
        onDragStart={() => undefined}
        onDragEnd={() => undefined}
        onPlan={null}
        menu="changeDate"
      />,
    );
    expect(monthChip.match(/data-testid="calendar-label-pill"/g)).toHaveLength(2);
    expect(monthChip).toContain('data-label-kind="campaign"');
    expect(monthChip).toContain('Tết 2027');
    expect(monthChip).toContain('data-testid="calendar-label-overflow"');
    expect(monthChip).toContain('+2');

    // Condensed week chip also renders compact pills without overflowing.
    const condensedChip = renderSsr(
      <Chip
        group={group!}
        slug="hoa-mai"
        names={names}
        labels={LABELS}
        condensed
        draggable={false}
        picked={null}
        onToggle={() => undefined}
        onDragStart={() => undefined}
        onDragEnd={() => undefined}
        onPlan={null}
        menu="changeDate"
      />,
    );
    expect(condensedChip.match(/data-testid="calendar-label-pill"/g)).toHaveLength(2);
    expect(condensedChip).toContain('+2');

    // DayDialog shows up to 4 pills and exposes QuickTagPopover only when canWrite=true.
    const dialogWritable = renderSsr(
      <DayDialog title="Các bài ngày 25/01/2027" groups={[group!]} slug="hoa-mai" names={names} labels={LABELS} canWrite editing={false} actions={() => null} onClose={() => undefined}>
        {null}
      </DayDialog>,
    );
    expect(dialogWritable.match(/data-testid="calendar-label-pill"/g)).toHaveLength(4);
    expect(dialogWritable).toContain('data-testid="quick-tag-trigger"');

    const dialogReadOnly = renderSsr(
      <DayDialog title="Các bài ngày 25/01/2027" groups={[group!]} slug="hoa-mai" names={names} labels={LABELS} canWrite={false} editing={false} actions={() => null} onClose={() => undefined}>
        {null}
      </DayDialog>,
    );
    expect(dialogReadOnly.match(/data-testid="calendar-label-pill"/g)).toHaveLength(4);
    expect(dialogReadOnly).not.toContain('data-testid="quick-tag-trigger"');

    // SocialCalendar campaign shading activates when filtered via filters.labelIds.
    state.qc.setQueryData(['social', 'posts', 'list'], [post]);
    state.qc.setQueryData(['social', 'labels', 'list'], LABELS);
    const calHtml = renderSsr(
      <SocialCalendar
        slug="hoa-mai"
        names={names}
        canDecide
        canWrite
        filters={{ labelIds: [CAMP_TET] }}
        period={{ view: 'month', date: '2027-01-25' }}
        onPeriod={() => undefined}
      />,
    );
    expect(calHtml).toContain('data-testid="calendar-label-pill"');
    // Off-campaign days (before 2027-01-20 or after 2027-02-05) receive data-off-campaign when filtered via labelIds.
    expect(calHtml).toContain('data-off-campaign="true"');
  });

  it('renders QuickTagPopover on PostRow and Agenda outside <Link> for writers and hides it for viewers', () => {
    const post = makePost([CAMP_TET, TAG_PROMO]);
    const names = new Map([[CHANNEL_ID, 'Tiệm Hoa Mai']]);

    const writable = renderSsr(<PostRow post={post as never} slug="hoa-mai" names={names} labels={LABELS} canWrite />);
    expect(writable).toContain('data-testid="quick-tag-trigger"');
    // Verify no <button> is nested inside <a>.
    const linkMatch = /<a\b[^>]*>([\s\S]*?)<\/a>/.exec(writable);
    expect(linkMatch).not.toBeNull();
    expect(linkMatch![1]).not.toContain('<button');

    const readOnly = renderSsr(<PostRow post={post as never} slug="hoa-mai" names={names} labels={LABELS} canWrite={false} />);
    expect(readOnly).not.toContain('data-testid="quick-tag-trigger"');

    const agendaWritable = renderSsr(
      <Agenda posts={[post as never]} slug="hoa-mai" names={names} labels={LABELS} picked={null} onPick={() => undefined} canWrite />,
    );
    expect(agendaWritable).toContain('data-testid="quick-tag-trigger"');
    const agendaLink = /<a\b[^>]*>([\s\S]*?)<\/a>/.exec(agendaWritable);
    expect(agendaLink).not.toBeNull();
    expect(agendaLink![1]).not.toContain('<button');

    const agendaReadOnly = renderSsr(
      <Agenda posts={[post as never]} slug="hoa-mai" names={names} labels={LABELS} picked={null} onPick={() => undefined} canWrite={false} />,
    );
    expect(agendaReadOnly).not.toContain('data-testid="quick-tag-trigger"');
  });

  it('toggles labels and inline-creates a new label from QuickTagPopover with accessible 44px touch targets', async () => {
    const container = await mountNode(
      <QuickTagPopover postId={POST_ID} postLabel="Bài Tết" labelIds={[CAMP_TET]} labels={LABELS} canWrite />,
    );

    const trigger = container.querySelector('[data-testid="quick-tag-trigger"]')!;
    expect(trigger).not.toBeNull();
    expect(trigger.className).toContain('max-md:min-h-11');
    expect(trigger.getAttribute('aria-label')).toContain('Bài Tết');

    // Grouped campaigns vs content tags inside popover.
    expect(container.querySelector('[data-testid="label-group-campaign"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="label-group-tag"]')).not.toBeNull();

    // 1-click toggle attaches TAG_PROMO via setLabels.
    const promoBtn = container.querySelector(`[data-label-id="${TAG_PROMO}"]`)!;
    expect(promoBtn.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      clickNode(promoBtn);
      await flushMicrotasks();
    });
    expect(state.setLabelsCalls).toEqual([{ postId: POST_ID, labelIds: [CAMP_TET, TAG_PROMO] }]);

    // Inline quick-create calls social.labels.create and attaches the created label to the post.
    const input = container.querySelector('input')!;
    const form = container.querySelector('form')!;
    await act(async () => {
      setInputValue(input, 'Flash sale');
      await flushMicrotasks();
    });
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(state.labelCreateCalls).toEqual([{ name: 'Flash sale' }]);
    expect(state.setLabelsCalls.at(-1)).toEqual({ postId: POST_ID, labelIds: [CAMP_TET, TAG_PROMO, CREATED_TAG] });

    // Viewer sees nothing.
    expect(renderSsr(<QuickTagPopover postId={POST_ID} labelIds={[CAMP_TET]} labels={LABELS} canWrite={false} />)).toBe('');
  });

  it('renders ComposeLabelPicker in SocialComposePage, prefills UTM when picking a campaign, and sends labelIds on create', async () => {
    state.qc.setQueryData(['social', 'labels', 'list'], LABELS);
    const onPut = vi.fn();
    const pickerHtml = renderSsr(<ComposeLabelPicker slug="hoa-mai" labelIds={[CAMP_TET]} onChange={() => undefined} onPut={onPut} />, 'en');
    expect(pickerHtml).toContain('Campaign &amp; content tags');
    expect(pickerHtml).toContain('Campaigns');
    expect(pickerHtml).toContain('Content tags');

    // Mount full SocialComposePage with shared text + link so UTM fields and create button are live.
    const container = await mountNode(<SocialComposePage />);
    // Seed body + linkUrl via inputs so draft can be saved and UTM applies to the link.
    const bodyInput = container.querySelector('#social-body')!;
    const linkInput = container.querySelector('#social-link')!;
    await act(async () => {
      setInputValue(bodyInput, 'Ưu đãi Tết 2027 giảm 20%');
      setInputValue(linkInput, 'https://hoamai.vn/tet-2027');
      await flushMicrotasks();
    });

    // Pick campaign Tết 2027 and content tag Khuyến mãi.
    const picker = container.querySelector('[data-testid="compose-label-picker"]')!;
    const tetBtn = picker.querySelector(`[data-label-id="${CAMP_TET}"]`)!;
    const promoBtn = picker.querySelector(`[data-label-id="${TAG_PROMO}"]`)!;
    await act(async () => {
      clickNode(tetBtn);
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(promoBtn);
      await flushMicrotasks();
    });

    // Campaign prefillUtm() announces prefill and populates UTM fields.
    const status = container.querySelector('[data-testid="compose-utm-prefilled"]');
    expect(status?.textContent).toContain('Tết 2027');

    // Save draft and confirm labelIds and prefilled UTM are passed to social.posts.create.
    const buttons = container.querySelectorAll('button');
    const saveDraftBtn = buttons.find((b) => b.textContent.includes('Lưu nháp'));
    expect(saveDraftBtn).toBeDefined();
    await act(async () => {
      clickNode(saveDraftBtn!);
      await flushMicrotasks();
    });

    expect(state.postCreateCalls).toHaveLength(1);
    expect(state.postCreateCalls[0]).toMatchObject({
      labelIds: [CAMP_TET, TAG_PROMO],
      channels: [
        expect.objectContaining({
          connectionId: CHANNEL_ID,
          settings: expect.objectContaining({ utm: { campaign: 'tet-2027', medium: 'social' } }),
        }),
      ],
    });
  });

  it('hides Uy label suggestion triggers completely when AI is off across Composer, QuickTagPopover, and LabelPicker (#10318)', () => {
    state.aiEnabled = false;
    state.qc.setQueryData(['social', 'labels', 'list'], LABELS);

    const composeHtml = renderSsr(
      <ComposeLabelPicker slug="hoa-mai" labelIds={[]} postText="Ưu đãi Tết 2027" onChange={() => undefined} />,
      'vi',
    );
    const popoverHtml = renderSsr(
      <QuickTagPopover postId={POST_ID} labelIds={[]} labels={LABELS} canWrite />,
      'vi',
    );
    const detailHtml = renderSsr(
      <LabelPicker slug="hoa-mai" postId={POST_ID} labelIds={[]} canWrite />,
      'vi',
    );

    expect(composeHtml).not.toContain('uy-label-suggest-btn');
    expect(popoverHtml).not.toContain('uy-label-suggest-btn');
    expect(detailHtml).not.toContain('uy-label-suggest-btn');
  });

  it('renders operational Uy suggestions inside ProposalSurface in SocialComposePage, prefills UTM on 1-click accept, and dismisses cleanly (#10318)', async () => {
    state.aiEnabled = true;
    state.aiMeter = { aiOn: true, state: 'ok', percent: 12, resetAt: null };
    state.suggestLabelsImpl = async () => ({
      suggestions: [
        { labelId: CAMP_TET, reason: 'Bài viết nói về ưu đãi dịp Tết.' },
        { labelId: TAG_PROMO, reason: 'Có giảm giá trực tiếp.' },
      ],
    });

    const container = await mountNode(<SocialComposePage />);
    const picker = container.querySelector('[data-testid="compose-label-picker"]')!;
    const trigger = picker.querySelector('[data-testid="uy-label-suggest-btn"]')!;
    expect(trigger).toBeTruthy();
    expect(trigger.textContent).toContain('Uy gợi ý nhãn');
    expect(trigger.textContent).not.toContain('Hỏi Uy');
    expect(trigger.getAttribute('class')).toContain('max-md:min-h-11');
    // Disabled until the composer has text or title.
    expect(trigger.getAttribute('disabled')).not.toBeNull();

    const bodyInput = container.querySelector('#social-body')!;
    const linkInput = container.querySelector('#social-link')!;
    await act(async () => {
      setInputValue(bodyInput, 'Ưu đãi Tết 2027 giảm 20%');
      setInputValue(linkInput, 'https://hoamai.vn/tet-2027');
      await flushMicrotasks();
    });
    expect(trigger.getAttribute('disabled')).toBeNull();

    // Clicking trigger calls social.posts.suggestLabels and shows ProposalSurface + CoworkerAttribution.
    await act(async () => {
      clickNode(trigger);
      await flushMicrotasks();
    });
    expect(state.suggestLabelsCalls).toEqual([
      { text: 'Ưu đãi Tết 2027 giảm 20%', excludeIds: [], language: 'vi' },
    ]);
    const surface = picker.querySelector('[data-testid="uy-label-suggest-surface"]')!;
    expect(surface).toBeTruthy();
    expect(surface.querySelector('[data-testid="coworker-attribution"]')).toBeTruthy();
    expect(surface.textContent).toContain('Bài viết nói về ưu đãi dịp Tết.');

    // Mobile 44px touch targets on accept chips and dismiss button.
    const acceptChips = surface.querySelectorAll('[data-testid="uy-label-accept"]');
    expect(acceptChips).toHaveLength(2);
    expect(acceptChips[0]!.getAttribute('class')).toContain('max-md:min-h-11');
    const dismissBtn = surface.querySelector('[data-testid="uy-label-suggest-dismiss"]')!;
    expect(dismissBtn.getAttribute('class')).toContain('max-md:min-h-11');

    // 1-click accept on campaign Tết 2027 applies label and triggers prefillUtm().
    await act(async () => {
      clickNode(acceptChips[0]!);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="compose-utm-prefilled"]')?.textContent).toContain('Tết 2027');
    expect(picker.querySelector(`[data-label-id="${CAMP_TET}"]`)?.getAttribute('aria-pressed')).toBe('true');

    // Dismissing remaining suggestion closes surface without applying TAG_PROMO.
    await act(async () => {
      clickNode(picker.querySelector('[data-testid="uy-label-suggest-dismiss"]')!);
      await flushMicrotasks();
    });
    expect(picker.querySelector('[data-testid="uy-label-suggest-surface"]')).toBeNull();
    expect(picker.querySelector(`[data-label-id="${TAG_PROMO}"]`)?.getAttribute('aria-pressed')).toBe('false');
  });

  it('supports Uy label suggestions in QuickTagPopover and LabelPicker with 1-click apply, dismiss, empty state, and postId reset (#10318)', async () => {
    state.aiEnabled = true;
    state.aiMeter = { aiOn: true, state: 'ok', percent: 25, resetAt: null };
    state.suggestLabelsImpl = async () => ({
      suggestions: [{ labelId: TAG_PROMO, reason: 'Nhãn phù hợp bài viết.' }],
    });

    // QuickTagPopover: suggest -> postId change resets suggestions cleanly, then suggest -> accept calls setLabels.
    const POST_ID_2 = '22222222-2222-4222-8222-222222222299';
    function SwitchablePopover() {
      const [pid, setPid] = useState(POST_ID);
      return (
        <div>
          <button type="button" data-testid="switch-post" onClick={() => setPid(POST_ID_2)}>
            Switch
          </button>
          <QuickTagPopover postId={pid} labelIds={[CAMP_TET]} labels={LABELS} canWrite />
        </div>
      );
    }
    const popoverContainer = await mountNode(<SwitchablePopover />);
    await act(async () => {
      clickNode(popoverContainer.querySelector('[data-testid="uy-label-suggest-btn"]')!);
      await flushMicrotasks();
    });
    expect(state.suggestLabelsCalls).toEqual([{ postId: POST_ID, excludeIds: [CAMP_TET], language: 'vi' }]);
    expect(popoverContainer.querySelector('[data-testid="uy-label-suggest-surface"]')).toBeTruthy();

    // Switching postId resets the suggestion panel cleanly.
    await act(async () => {
      clickNode(popoverContainer.querySelector('[data-testid="switch-post"]')!);
      await flushMicrotasks();
    });
    expect(popoverContainer.querySelector('[data-testid="uy-label-suggest-surface"]')).toBeNull();

    // Re-suggesting on POST_ID_2 and accepting calls setLabels for POST_ID_2.
    await act(async () => {
      clickNode(popoverContainer.querySelector('[data-testid="uy-label-suggest-btn"]')!);
      await flushMicrotasks();
    });
    expect(state.suggestLabelsCalls.at(-1)).toEqual({ postId: POST_ID_2, excludeIds: [CAMP_TET], language: 'vi' });
    const popoverAccept = popoverContainer.querySelector('[data-testid="uy-label-accept"]')!;
    await act(async () => {
      clickNode(popoverAccept);
      await flushMicrotasks();
    });
    expect(state.setLabelsCalls).toEqual([{ postId: POST_ID_2, labelIds: [CAMP_TET, TAG_PROMO] }]);

    // LabelPicker: empty suggestions state renders cleanly without mutating labels.
    state.suggestLabelsCalls = [];
    state.setLabelsCalls = [];
    state.suggestLabelsImpl = async () => ({ suggestions: [] });
    const detailContainer = await mountNode(
      <LabelPicker slug="hoa-mai" postId={POST_ID} labelIds={[CAMP_TET]} canWrite />,
    );
    await act(async () => {
      clickNode(detailContainer.querySelector('[data-testid="uy-label-suggest-btn"]')!);
      await flushMicrotasks();
    });
    expect(detailContainer.querySelector('[data-testid="uy-label-suggest-empty"]')?.textContent).toContain('Uy');
    expect(state.setLabelsCalls).toEqual([]);

    // Budget exhaustion blocks AiActionButton pre-click with aria-disabled="true".
    state.qc.clear();
    state.aiMeter = { aiOn: true, state: 'stop', percent: 100, resetAt: '2027-02-01T00:00:00.000Z' };
    state.suggestLabelsCalls = [];
    const stoppedContainer = await mountNode(
      <QuickTagPopover postId={POST_ID} labelIds={[CAMP_TET]} labels={LABELS} canWrite />,
    );
    const stoppedBtn = stoppedContainer.querySelector('[data-testid="uy-label-suggest-btn"]')!;
    expect(stoppedBtn.getAttribute('aria-disabled')).toBe('true');
    await act(async () => {
      clickNode(stoppedBtn);
      await flushMicrotasks();
    });
    expect(state.suggestLabelsCalls).toEqual([]);
  });
});
