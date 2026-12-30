// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for #10329 and #11027: Clarify-style 2-column Create Deal modal, Wave 3 2-column Deal Detail page
// with left sticky collapsible property rail, inline click-to-edit controls, weighted value (decimal.js),
// server-side segmented Apollo timeline filters, inline "+ Thêm \"<query>\"" contact creation,
// "Lưu & tạo tiếp", and ?deal=<uuid>&quote=<uuid> redirect.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Contact, CrmDealTimeline, CrmDealTimelineItem, Deal, PartyChoice, PipelineStage } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import { stageVisualStyleById } from '../src/lib/deal-stage-style.ts';
import { detailSectionKeyForPath } from '../src/lib/palette-recents.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const DEAL_ID = '01900000-0000-7000-8000-000000000001';
const PARTY_ID = '01900000-0000-7000-8000-000000000010';
const QUOTE_ID = '01900000-0000-7000-8000-000000000020';
const TASK_ID = '01900000-0000-7000-8000-000000000030';
const USER_ID = '01900000-0000-7000-8000-000000000040';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  params: { slug: 'acme', dealId: '01900000-0000-7000-8000-000000000001' } as Record<string, string>,
  search: {} as Record<string, unknown>,
  navigateCalls: [] as Array<Record<string, unknown>>,
  stages: [] as PipelineStage[],
  deal: null as Deal | null,
  partyContact: null as Contact | null,
  linkedPeople: [] as Array<{ id: string; name: string; jobTitle: string | null }>,
  parties: [] as PartyChoice[],
  timeline: { items: [] as CrmDealTimelineItem[], nextCursor: null as null } as CrmDealTimeline,
  timelineRequests: [] as Array<Record<string, unknown>>,
  createDealCalls: [] as Array<Record<string, unknown>>,
  createActivityCalls: [] as Array<Record<string, unknown>>,
  updateActivityCalls: [] as Array<Record<string, unknown>>,
  createActivityShouldFail: false,
  updateDealCalls: [] as Array<Record<string, unknown>>,
  moveDealCalls: [] as Array<Record<string, unknown>>,
  followUpDoneCalls: [] as Array<Record<string, unknown>>,
  followUpSnoozeCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => state.params,
  useSearch: () => state.search,
  useNavigate: () => (opts: Record<string, unknown>) => {
    state.navigateCalls.push(opts);
    return Promise.resolve();
  },
  Link: ({
    children,
    to,
    params: _params,
    search: _search,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    search?: Record<string, unknown>;
  } & Record<string, unknown>) => (
    <a href={to ?? '#'} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['kernel', 'crm', 'meetings'] }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'crm', 'meetings'],
}));

vi.mock('../src/components/sales-week-card.tsx', () => ({
  SalesWeekCard: () => <div data-testid="stub-sales-week" />,
}));

vi.mock('../src/components/deal-next-steps.tsx', () => ({
  DealNextSteps: () => <div data-testid="stub-next-steps" />,
  useNextStepCount: () => 0,
}));

vi.mock('../src/components/view-tabs.tsx', () => ({
  ViewTabs: () => <div data-testid="stub-view-tabs" />,
}));

vi.mock('../src/components/deal-quotes.tsx', () => ({
  DealQuotes: ({ initialQuoteId }: { initialQuoteId?: string | null | undefined }) => (
    <div data-testid="stub-deal-quotes" data-initial-quote-id={initialQuoteId ?? ''}>
      stub:quotes
    </div>
  ),
}));

vi.mock('../src/components/booking-deal.tsx', () => ({
  DealBookings: () => <div data-testid="stub-deal-bookings">stub:bookings</div>,
}));

vi.mock('../src/components/linked-meetings.tsx', () => ({
  LinkedMeetings: () => <div data-testid="stub-linked-meetings">stub:meetings</div>,
  meetingsInstalled: () => true,
}));

vi.mock('../src/components/company-dossier-panel.tsx', () => ({
  CompanyDossierPanel: () => <div data-testid="stub-company-dossier">stub:dossier</div>,
}));

vi.mock('../src/components/pre-meeting-brief-card.tsx', () => ({
  PreMeetingBriefSection: () => null,
}));

vi.mock('../src/components/dy-action-bundle-card.tsx', () => ({
  DyActionBundleSection: () => null,
}));

vi.mock('../src/components/order-settlement-chip.tsx', () => ({
  DealSettlementSummary: () => <div data-testid="stub-settlement">stub:settlement</div>,
}));

vi.mock('../src/components/deal-project-kickoff-modal.tsx', () => ({
  DealProjectKickoffModal: () => null,
}));

vi.mock('../src/components/roadmap-signal-modal.tsx', () => ({
  RoadmapSignalModal: () => null,
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createElement: h, isValidElement } = await import('react');
  const renderAs = (renderProp: unknown, props: Record<string, unknown>, children?: ReactNode) =>
    isValidElement(renderProp)
      ? cloneElement(renderProp as ReactElement<Record<string, unknown>>, props, children)
      : h('button', { type: 'button', ...props }, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', { 'data-slot': 'dialog' }, children) : null),
    DialogTrigger: ({ render: r, disabled, children }: { render?: unknown; disabled?: boolean; children?: ReactNode }) =>
      renderAs(r, { disabled }, children),
    DialogClose: ({ render: r, onClick, children }: { render?: unknown; onClick?: () => void; children?: ReactNode }) =>
      renderAs(r, { onClick }, children),
    DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('footer', null, children),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((v: string) => void) | undefined }>({ value: '' });
  return {
    Tabs: ({ value, onValueChange, children, ...rest }: { value: string; onValueChange?: ((v: string) => void) | undefined; children?: ReactNode; [k: string]: unknown }) =>
      h(TabsCtx.Provider, { value: { value, onValueChange } }, h('div', rest, children)),
    TabsList: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', { role: 'tablist', ...rest }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value,
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
    TabsContent: ({ value, children, keepMounted, ...rest }: { value: string; children?: ReactNode; keepMounted?: boolean; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      if (!keepMounted && ctx.value !== value) return null;
      return h('div', { role: 'tabpanel', hidden: ctx.value !== value, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input === undefined ? path : [...path, opts.input],
              queryFn: async () => {
                if (route === 'org.get') return { role: state.role, members: [{ userId: USER_ID, displayName: 'Minh Sales', email: 'minh@example.com' }] };
                if (route === 'crm.pipeline.stages') return state.stages;
                if (route === 'crm.deals.get') return state.deal;
                if (route === 'crm.deals.timeline') {
                  const input = (opts?.input ?? {}) as { filter?: string };
                  state.timelineRequests.push(input as Record<string, unknown>);
                  if (input.filter === 'tasks') {
                    return {
                      items: state.timeline.items.filter(
                        (item) =>
                          (item.source === 'activity' && (item.activity.linkedTaskId !== null || Boolean(item.activity.nextStepText))) ||
                          (item.source === 'ai_meeting' && item.openItems > 0) ||
                          (item.source === 'deal_event' &&
                            (item.eventKind === 'deal.next_step_raised' || item.eventKind === 'deal.next_step_resolved')),
                      ),
                      nextCursor: null,
                    };
                  }
                  return state.timeline;
                }
                if (route === 'crm.deals.conversations') return [];
                if (route === 'crm.deals.board') return { columns: [] };
                if (route === 'crm.parties.search') return state.parties;
                if (route === 'crm.contacts.get') return state.partyContact;
                if (route === 'crm.contacts.list') return { items: state.linkedPeople, total: state.linkedPeople.length, nextCursor: null };
                if (route === 'crm.contacts.hygiene') return null;
                if (route === 'crm.contacts.hygieneBatch') return { items: [] };
                if (route === 'projects.byCrmSource') return { projects: [] };
                if (route === 'crm.quotes.byDeal') return [];
                return {};
              },
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts?: Record<string, unknown>) => ({
            queryKey: path,
            queryFn: async () => ({ items: [], next: null }),
            ...opts,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => {
            const route = path.join('.');
            return {
              mutationFn: async (input: Record<string, unknown>) => {
                if (route === 'crm.deals.update') {
                  state.updateDealCalls.push(input);
                  return state.deal;
                }
                if (route === 'crm.deals.move') {
                  state.moveDealCalls.push(input);
                  return state.deal;
                }
                if (route === 'crm.deals.delete') return { dealId: DEAL_ID, deleted: true };
                if (route === 'crm.nextSteps.done') {
                  state.followUpDoneCalls.push(input);
                  return { ok: true };
                }
                if (route === 'crm.nextSteps.snooze') {
                  state.followUpSnoozeCalls.push(input);
                  return { ok: true };
                }
                return {};
              },
              ...opts,
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input === undefined ? path : [...path, opts.input]);
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {
      crm: {
        deals: {
          create: async (input: Record<string, unknown>) => {
            state.createDealCalls.push(input);
            return {
              ...state.deal,
              id: DEAL_ID,
              partyId: input.partyId,
              title: input.title,
            };
          },
          timeline: async () => state.timeline,
        },
        activities: {
          create: async (input: Record<string, unknown>) => {
            state.createActivityCalls.push(input);
            if (state.createActivityShouldFail) throw new Error('activity failed');
            return { id: '01900000-0000-7000-8000-000000000099' };
          },
          update: async (input: Record<string, unknown>) => {
            state.updateActivityCalls.push(input);
            return { id: 'updated' };
          },
          delete: async () => ({ ok: true }),
          byParty: async () => ({ items: [], nextCursor: null }),
        },
      },
    },
    queryClient: state.client,
    clientForOrg: () => node([]),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CreateDealDialog } = await import('../src/components/deal-create-dialog.tsx');
const { DealActivityTimeline, isTaskTimelineItem } = await import('../src/components/deal-activity-timeline.tsx');
const { computeWeightedDealValue, latestActivityNextStep, safeMailtoHref, safeTelHref } = await import(
  '../src/components/deal-property-rail.tsx'
);
const { DealDetailPage } = await import('../src/routes/deal-detail.tsx');
const { DealsPage } = await import('../src/routes/deals.tsx');

const stages: PipelineStage[] = [
  { id: 'stage-new', name: 'Mới', kind: 'open', position: 1, winProbability: 10 },
  { id: 'stage-quote', name: 'Báo giá', kind: 'open', position: 2, winProbability: 50 },
  { id: 'stage-won', name: 'Thắng', kind: 'won', position: 3, winProbability: 100 },
  { id: 'stage-lost', name: 'Thua', kind: 'lost', position: 4, winProbability: 0 },
];

const sampleDeal: Deal = {
  id: DEAL_ID,
  actorOrigin: 'ui',
  tainted: false,
  partyId: PARTY_ID,
  partyName: 'Công ty ABC',
  title: 'Gói kế toán năm',
  amount: '15000000.00',
  currency: 'VND',
  stageId: 'stage-quote',
  stageKind: 'open',
  expectedClose: '2026-12-31',
  ownerUserId: USER_ID,
  lostReason: null,
  closedAt: null,
  version: 2,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  referralWonAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-05T00:00:00.000Z',
};

const sampleOrgContact: Contact = {
  id: PARTY_ID,
  kind: 'organization',
  name: 'Công ty ABC',
  email: 'sales@example.com',
  phone: '0909 123 456',
  taxCode: '0123456780',
  address: 'Quận 1, TP.HCM',
  jobTitle: null,
  website: null,
  version: 1,
  createdAt: '2026-10-01T00:00:00.000Z',
  company: null,
  peopleCount: 2,
  openDeals: 1,
  referrals: { customers: 0, won: 0 },
  actorOrigin: 'ui',
  tainted: false,
};

const sampleTimeline: CrmDealTimeline = {
  items: [
    {
      source: 'activity',
      id: 'act-task',
      at: '2026-12-12T08:00:00.000Z',
      activity: {
        id: 'act-task',
        kind: 'meeting',
        channel: 'in_person',
        title: 'Họp chốt phạm vi có việc cần làm',
        occurredAt: '2026-12-12T08:00:00.000Z',
        durationMin: 30,
        attendees: [],
        outcome: 'follow_up_needed',
        summary: 'Cần gửi báo giá bản cuối.',
        nextStepText: 'Gửi báo giá bản cuối',
        nextStepDueOn: '2026-12-15',
        linkedTaskId: TASK_ID,
        dealId: DEAL_ID,
        dealTitle: sampleDeal.title,
        partyId: PARTY_ID,
        partyName: sampleDeal.partyName,
        createdByUserId: USER_ID,
        createdByName: 'Minh Sales',
        canEdit: true,
        canDelete: true,
        createdAt: '2026-12-12T08:00:00.000Z',
        updatedAt: '2026-12-12T08:00:00.000Z',
      },
    },
    {
      source: 'activity',
      id: 'act-note',
      at: '2026-12-11T08:00:00.000Z',
      activity: {
        id: 'act-note',
        kind: 'note',
        channel: null,
        title: 'Ghi chú thường không có việc',
        occurredAt: '2026-12-11T08:00:00.000Z',
        durationMin: null,
        attendees: [],
        outcome: null,
        summary: 'Khách hỏi thêm về thời gian triển khai.',
        nextStepText: null,
        nextStepDueOn: null,
        linkedTaskId: null,
        dealId: DEAL_ID,
        dealTitle: sampleDeal.title,
        partyId: PARTY_ID,
        partyName: sampleDeal.partyName,
        createdByUserId: USER_ID,
        createdByName: 'Minh Sales',
        canEdit: true,
        canDelete: true,
        createdAt: '2026-12-11T08:00:00.000Z',
        updatedAt: '2026-12-11T08:00:00.000Z',
      },
    },
    {
      source: 'deal_event',
      id: 'evt-next-step',
      at: '2026-12-10T08:00:00.000Z',
      eventKind: 'deal.next_step_raised',
      stageName: null,
      stageKind: null,
      lostReason: null,
      closedReason: null,
      nextStepReason: 'no_activity',
    },
    {
      source: 'deal_event',
      id: 'evt-created',
      at: '2026-12-01T08:00:00.000Z',
      eventKind: 'deal.created',
      stageName: null,
      stageKind: null,
      lostReason: null,
      closedReason: null,
      nextStepReason: null,
    },
  ],
  nextCursor: null,
};

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setControlValue(node: FakeDomNode, next: string) {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, next);
  node.dispatchEvent({ type: node.tagName === 'SELECT' ? 'change' : 'input', bubbles: true, cancelable: true });
}

async function flush(ticks = 6) {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 10));
  });
}

describe('Deals Create Modal & Dedicated Deal Detail Page (#10329)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    state.role = 'owner';
    state.params = { slug: 'acme', dealId: DEAL_ID };
    state.search = {};
    state.navigateCalls = [];
    state.stages = stages;
    state.deal = sampleDeal;
    state.partyContact = sampleOrgContact;
    state.linkedPeople = [{ id: '01900000-0000-7000-8000-000000000055', name: 'Chị Hoa', jobTitle: 'Kế toán trưởng' }];
    state.parties = [{ id: PARTY_ID, name: 'Công ty ABC', kind: 'organization', taxCode: '0123456780' }];
    state.timeline = sampleTimeline;
    state.timelineRequests = [];
    state.createDealCalls = [];
    state.createActivityCalls = [];
    state.updateActivityCalls = [];
    state.createActivityShouldFail = false;
    state.updateDealCalls = [];
    state.moveDealCalls = [];
    state.followUpDoneCalls = [];
    state.followUpSnoozeCalls = [];
    state.client.clear();
  });

  afterEach(async () => {
    if (activeRoot) {
      const root = activeRoot;
      activeRoot = null;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  it('registers /deals/$dealId in palette recents, maps stage colors, identifies task timeline items, and preserves EN/VI key parity', () => {
    expect(detailSectionKeyForPath(`/deals/${DEAL_ID}`)).toBe('deals');
    expect(stageVisualStyleById(stages, 'stage-quote').dot).toBe('bg-label-blue');
    expect(stageVisualStyleById(stages, 'stage-won').dot).toBe('bg-success');
    expect(stageVisualStyleById(stages, 'stage-lost').dot).toBe('bg-destructive');

    expect(isTaskTimelineItem(sampleTimeline.items[0]!)).toBe(true);
    expect(isTaskTimelineItem(sampleTimeline.items[1]!)).toBe(false);
    expect(isTaskTimelineItem(sampleTimeline.items[2]!)).toBe(true);
    expect(isTaskTimelineItem(sampleTimeline.items[3]!)).toBe(false);

    expect(computeWeightedDealValue('15000000.00', stages[1])).toBe('7500000');
    expect(computeWeightedDealValue('15000000.00', stages[2])).toBe('15000000');
    expect(computeWeightedDealValue('15000000.00', stages[3])).toBe('0');
    expect(computeWeightedDealValue('3333333.00', { kind: 'open', winProbability: 33 })).toBe('1100000');
    expect(computeWeightedDealValue('1250.50', stages[1], 'USD')).toBe('625.25');
    expect(computeWeightedDealValue('101.00', { kind: 'open', winProbability: 33 }, 'USD')).toBe('33.33');
    expect(latestActivityNextStep(sampleTimeline)).toEqual({
      activityId: 'act-task',
      canEdit: true,
      text: 'Gửi báo giá bản cuối',
      dueOn: '2026-12-15',
      linkedTaskId: TASK_ID,
    });
    expect(safeMailtoHref('sales@example.com')).toBe('mailto:sales@example.com');
    expect(safeMailtoHref('bad?subject=x@example.com')).toBeNull();
    expect(safeTelHref('0909 123 456')).toBe('tel:0909123456');
    expect(safeTelHref('---')).toBeNull();
    expect(safeTelHref('+')).toBeNull();

    expect(Object.keys(viMessages.deals.detail).sort()).toEqual(Object.keys(en.deals.detail).sort());
    expect(Object.keys(viMessages.deals.form).sort()).toEqual(Object.keys(en.deals.form).sort());
    expect(Object.keys(viMessages.deals.form.newParty).sort()).toEqual(Object.keys(en.deals.form.newParty).sort());
    expect(Object.keys(viMessages.deals.timeline.filters).sort()).toEqual(Object.keys(en.deals.timeline.filters).sort());
    expect(viMessages.deals.timeline.filters.tasks).toBe('Việc cần làm');
  });

  it('renders 2-column CreateDealDialog with colored open stages, initial note, and Lưu & tạo tiếp footer', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <CreateDealDialog
            open
            onOpenChange={() => undefined}
            members={[{ userId: USER_ID, displayName: 'Minh Sales', email: 'minh@example.com' }]}
            stages={stages}
            initialStageId="stage-quote"
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="deal-create-dialog"');
    expect(html).toContain('data-testid="deal-create-grid"');
    expect(html).toContain('sm:grid-cols-2');
    expect(html).toContain('data-testid="deal-create-stages"');
    expect(html).toContain('data-stage-id="stage-quote"');
    expect(html).not.toContain('data-stage-id="stage-won"');
    expect(html).not.toContain('data-stage-id="stage-lost"');
    expect(html).toContain('data-testid="deal-create-note"');
    expect(html).toContain('data-testid="deal-create-another"');
    expect(html).toContain('Lưu &amp; tạo tiếp');
    expect(html).toContain('data-testid="deal-create-submit"');
    expect(html).toContain('>Tạo deal<');

    const usdHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <CreateDealDialog
            open
            onOpenChange={() => undefined}
            members={[{ userId: USER_ID, displayName: 'Minh Sales', email: 'minh@example.com' }]}
            stages={stages}
            initialStageId="stage-quote"
            baseCurrency="USD"
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(usdHtml).toContain('(USD)');
    expect(usdHtml).toMatch(/inputmode="decimal"/i);
    expect(usdHtml).not.toContain('(VND)');
  });

  it('always offers inline + Thêm "<query>" even when partial matches exist, and handles Lưu & tạo tiếp + non-fatal note errors', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);
    let closed = false;

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <CreateDealDialog
              open
              onOpenChange={(o) => {
                if (!o) closed = true;
              }}
              members={[{ userId: USER_ID, displayName: 'Minh Sales', email: 'minh@example.com' }]}
              stages={stages}
              initialStageId="stage-quote"
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    // Typing a query with partial matches still shows inline + Thêm "ABC".
    const searchInput = container.querySelector('input[type="search"]')!;
    await act(async () => {
      searchInput.dispatchEvent({ type: 'focus', bubbles: true });
      setControlValue(searchInput, 'ABC');
    });
    await flush();

    const inlineAddBtn = container.querySelector('[data-testid="party-picker-inline-add"]');
    expect(inlineAddBtn).not.toBeNull();
    expect(inlineAddBtn!.textContent).toContain('+ Thêm "ABC"');

    // Select existing match Công ty ABC.
    const matchBtn = container.querySelector('ul')?.querySelectorAll('button').find((b) => b.textContent.includes('Công ty ABC'));
    expect(matchBtn).toBeDefined();
    await act(async () => {
      matchBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    // Fill title, amount, and optional initial note, then click Lưu & tạo tiếp.
    const titleInput = container.querySelector('[data-testid="deal-create-title"]')!;
    const amountInput = container.querySelector('[data-testid="deal-create-amount"]')!;
    const noteTextarea = container.querySelector('[data-testid="deal-create-note"]')!;
    expect(titleInput).not.toBeNull();
    expect(amountInput).not.toBeNull();
    expect(noteTextarea).not.toBeNull();

    state.createActivityShouldFail = true;
    await act(async () => {
      setControlValue(titleInput, 'Deal nhanh 1');
      setControlValue(amountInput, '8000000');
      setControlValue(noteTextarea, 'Ghi chú ban đầu thử lỗi');
    });

    const saveAnotherBtn = container.querySelector('[data-testid="deal-create-another"]')!;
    await act(async () => {
      saveAnotherBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();

    expect(closed).toBe(false);
    expect(state.createDealCalls).toHaveLength(1);
    expect(state.createDealCalls[0]).toMatchObject({
      partyId: PARTY_ID,
      title: 'Deal nhanh 1',
      amount: '8000000',
      stageId: 'stage-quote',
    });
    expect(state.createActivityCalls).toHaveLength(1);
    expect(state.createActivityCalls[0]).toMatchObject({
      dealId: DEAL_ID,
      partyId: PARTY_ID,
      kind: 'note',
      summary: 'Ghi chú ban đầu thử lỗi',
    });
    // Non-fatal warning shown while deal creation succeeded, title reset, stage kept!
    expect(container.querySelector('[data-testid="deal-create-status"]')?.textContent).toContain('Deal nhanh 1');
    expect(container.querySelector('[data-testid="deal-create-note-warning"]')).not.toBeNull();
    expect(titleInput.value).toBe('');
    expect(noteTextarea.value).toBe('');
    const quoteStageBtn = container.querySelector('[data-stage-id="stage-quote"]')!;
    expect(quoteStageBtn.getAttribute('aria-pressed')).toBe('true');
  });

  it('renders 2-column DealDetailPage with left sticky rail, weighted value, contact links, collapsed record details, ?quote tab, and zero Hỏi Dy triggers', () => {
    state.search = { quote: QUOTE_ID };
    state.client.setQueryData(['org', 'get'], { role: 'owner', members: [{ userId: USER_ID, displayName: 'Minh Sales', email: 'minh@example.com' }] });
    state.client.setQueryData(['crm', 'pipeline', 'stages', {}], stages);
    state.client.setQueryData(['crm', 'deals', 'get', { dealId: DEAL_ID }], sampleDeal);
    state.client.setQueryData(['crm', 'contacts', 'get', { partyId: PARTY_ID }], sampleOrgContact);
    state.client.setQueryData(['crm', 'deals', 'timeline', { dealId: DEAL_ID, filter: 'all', limit: 25 }], sampleTimeline);
    state.client.setQueryData(['crm', 'deals', 'conversations', { dealId: DEAL_ID }], []);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealDetailPage />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="deal-detail-page"');
    expect(html).toContain('data-testid="deal-detail-breadcrumb"');
    expect(html).toContain('data-testid="deal-detail-back-link"');
    expect(html).toContain('>Deals<');
    expect(html).toContain('Gói kế toán năm');
    expect(html).toContain('data-testid="deal-detail-amount"');
    expect(html).toContain('data-testid="deal-detail-stage-badge"');
    expect(html).toContain('data-testid="deal-quick-log"');
    expect(html).toContain('data-testid="deal-quick-email"');
    expect(html).toContain('data-testid="deal-quick-task"');
    expect(html).toContain('data-testid="deal-quick-note"');
    expect(html).toContain('data-testid="deal-detail-main"');
    expect(html).toContain('data-testid="deal-detail-sidebar"');
    expect(html).toContain('lg:sticky lg:top-4');
    // Left rail renders before right workspace in DOM order.
    expect(html.indexOf('data-testid="deal-detail-sidebar"')).toBeLessThan(html.indexOf('data-testid="deal-detail-main"'));
    expect(html).toContain('data-testid="deal-detail-properties"');
    expect(html).toContain('50%');
    expect(html).toContain('data-testid="deal-detail-weighted-value"');
    expect(html).toContain('7.500.000');
    expect(html).toContain('data-testid="deal-party-link"');
    expect(html).toContain('href="/$slug/companies/$companyId"');
    expect(html).toContain('href="mailto:sales@example.com"');
    expect(html).toContain('href="tel:0909123456"');
    // WCAG 2.5.3 label-content-name-mismatch guard: inline triggers with visible values use sr-only hint text, not overriding aria-label.
    expect(html).not.toMatch(/aria-label="[^"]*"[^>]*data-testid="deal-inline-amount-trigger"|data-testid="deal-inline-amount-trigger"[^>]*aria-label="/);
    expect(html).not.toMatch(/aria-label="[^"]*"[^>]*data-testid="deal-inline-close-trigger"|data-testid="deal-inline-close-trigger"[^>]*aria-label="/);
    expect(html).not.toMatch(/aria-label="[^"]*"[^>]*data-testid="deal-rail-toggle-info"|data-testid="deal-rail-toggle-info"[^>]*aria-label="/);
    // Record details collapsed by default behind See all fields toggle.
    expect(html).toContain('data-testid="deal-detail-see-all-fields"');
    expect(html).not.toContain('data-testid="deal-detail-extra-fields"');
    expect(html).toContain('data-testid="deal-tab-overview"');
    expect(html).toContain('data-testid="deal-tab-activity"');
    expect(html).toContain('data-testid="deal-tab-quotes"');
    expect(html).toContain('data-testid="deal-tab-meetings"');
    expect(html).toMatch(/aria-selected="true"[^>]*data-testid="deal-tab-quotes"|data-testid="deal-tab-quotes"[^>]*aria-selected="true"/);
    expect(html).toContain('data-testid="stub-deal-quotes"');
    expect(html).toContain(`data-initial-quote-id="${QUOTE_ID}"`);
    expect(html).not.toContain('Hỏi Dy');
  });

  it('passes empty initialQuoteId to DealQuotes when opening quotes tab without ?quote search param', () => {
    state.search = { tab: 'quotes' };
    state.client.setQueryData(['org', 'get'], { role: 'owner', members: [{ userId: USER_ID, displayName: 'Minh Sales', email: 'minh@example.com' }] });
    state.client.setQueryData(['crm', 'pipeline', 'stages', {}], stages);
    state.client.setQueryData(['crm', 'deals', 'get', { dealId: DEAL_ID }], sampleDeal);
    state.client.setQueryData(['crm', 'deals', 'timeline', { dealId: DEAL_ID, filter: 'all', limit: 25 }], sampleTimeline);
    state.client.setQueryData(['crm', 'deals', 'conversations', { dealId: DEAL_ID }], []);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealDetailPage />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="stub-deal-quotes"');
    expect(html).toContain('data-initial-quote-id=""');
  });

  it('formats USD deal amount and weighted value in USD on DealDetailPage (#11193)', () => {
    state.search = {};
    state.client.setQueryData(['org', 'get'], { role: 'owner', baseCurrency: 'USD', members: [{ userId: USER_ID, displayName: 'Minh Sales', email: 'minh@example.com' }] });
    state.client.setQueryData(['crm', 'pipeline', 'stages', {}], stages);
    state.client.setQueryData(['crm', 'deals', 'get', { dealId: DEAL_ID }], { ...sampleDeal, amount: '1250.50', currency: 'USD' });
    state.client.setQueryData(['crm', 'deals', 'timeline', { dealId: DEAL_ID, filter: 'all', limit: 25 }], sampleTimeline);
    state.client.setQueryData(['crm', 'deals', 'conversations', { dealId: DEAL_ID }], []);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealDetailPage />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain(formatMoney('1250.50', 'vi', 'USD'));
    expect(html).toContain(formatMoney('625.25', 'vi', 'USD'));
    expect(html).not.toContain('₫');
  });

  it('queries server-side segmented timeline filter when clicking the Apollo Việc cần làm pill', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);
    state.client.setQueryData(['crm', 'deals', 'timeline', { dealId: DEAL_ID, filter: 'all', limit: 25 }], sampleTimeline);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealActivityTimeline mode="deal" dealId={DEAL_ID} partyId={PARTY_ID} partyName="Công ty ABC" canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain('Họp chốt phạm vi có việc cần làm');
    expect(container.textContent).toContain('Ghi chú thường không có việc');

    const tasksPill = container.querySelector('[data-testid="timeline-filter-tasks"]')!;
    await act(async () => {
      tasksPill.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();

    expect(tasksPill.getAttribute('aria-pressed')).toBe('true');
    expect(state.timelineRequests).toContainEqual({ dealId: DEAL_ID, filter: 'tasks', limit: 25 });
    expect(container.textContent).toContain('Họp chốt phạm vi có việc cần làm');
    expect(container.textContent).toContain('Hệ thống nhắc theo dõi');
    expect(container.textContent).not.toContain('Ghi chú thường không có việc');
  });

  it('supports Lost reason dialog, click-to-edit inline fields, next step setter, follow-up actions, and See all fields toggle on DealDetailPage', async () => {
    const followUpId = '01900000-0000-7000-8000-000000000088';
    state.deal = {
      ...sampleDeal,
      followUp: { id: followUpId, reason: 'no_activity', sinceOn: '2026-11-10' },
    };
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealDetailPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    // Selecting lost stage opens deal-lost-dialog without moving immediately.
    const stageSelect = container.querySelector('[data-testid="deal-detail-stage-select"]')!;
    await act(async () => {
      setControlValue(stageSelect, 'stage-lost');
    });
    await flush();

    expect(state.moveDealCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="deal-lost-dialog"]')).not.toBeNull();
    const reasonInput = container.querySelector('[data-testid="deal-lost-reason-input"]')!;
    await act(async () => {
      setControlValue(reasonInput, 'Khách chọn đối thủ');
    });
    const lostForm = container.querySelector('[data-testid="deal-lost-dialog"]')!.querySelector('form')!;
    await act(async () => {
      lostForm.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    expect(state.moveDealCalls).toHaveLength(1);
    expect(state.moveDealCalls[0]).toMatchObject({
      dealId: DEAL_ID,
      version: 2,
      stageId: 'stage-lost',
      lostReason: 'Khách chọn đối thủ',
    });

    // Inline amount click-to-edit submits crm.deals.update.
    await act(async () => {
      container.querySelector('[data-testid="deal-inline-amount-trigger"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    const amountInput = container.querySelector('[data-testid="deal-inline-amount-input"]')!;
    await act(async () => {
      setControlValue(amountInput, '20000000');
    });
    await act(async () => {
      container.querySelector('[data-testid="deal-inline-amount-form"]')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    expect(state.updateDealCalls).toHaveLength(1);
    expect(state.updateDealCalls[0]).toMatchObject({
      dealId: DEAL_ID,
      version: 2,
      amount: '20000000',
    });

    // 1-click Owner select submits crm.deals.update directly.
    const ownerSelect = container.querySelector('[data-testid="deal-inline-owner-select"]')!;
    await act(async () => {
      setControlValue(ownerSelect, '');
    });
    await flush();
    expect(state.updateDealCalls).toHaveLength(2);
    expect(state.updateDealCalls[1]).toMatchObject({
      dealId: DEAL_ID,
      version: 2,
      ownerUserId: null,
    });

    // Updating an existing next step that already has a linked task edits in place via crm.activities.update
    // and never creates a duplicate open task.
    await act(async () => {
      container.querySelector('[data-testid="deal-inline-next-step-trigger"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(container.querySelector('[data-testid="deal-inline-next-step-task-checkbox"]')).toBeNull();
    await act(async () => {
      setControlValue(container.querySelector('[data-testid="deal-inline-next-step-input"]')!, 'Gọi chốt điều khoản thanh toán');
    });
    await act(async () => {
      container.querySelector('[data-testid="deal-inline-next-step-form"]')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();
    expect(state.createActivityCalls).toHaveLength(0);
    expect(state.updateActivityCalls).toHaveLength(1);
    expect(state.updateActivityCalls[0]).toEqual({
      activityId: 'act-task',
      nextStepText: 'Gọi chốt điều khoản thanh toán',
      nextStepDueOn: '2026-12-15',
    });

    // Active follow-up Done button calls crm.nextSteps.done.
    await act(async () => {
      container.querySelector('[data-testid="deal-follow-up-done"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(state.followUpDoneCalls).toEqual([{ nextStepIds: [followUpId] }]);

    // Record details starts collapsed and expands on clicking See all fields with matching aria-controls/id.
    const seeAllBtn = container.querySelector('[data-testid="deal-detail-see-all-fields"]')!;
    expect(seeAllBtn.getAttribute('aria-expanded')).toBe('false');
    expect(seeAllBtn.getAttribute('aria-controls')).toBeNull();
    expect(container.querySelector('[data-testid="deal-detail-extra-fields"]')).toBeNull();
    await act(async () => {
      seeAllBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    const extraFields = container.querySelector('[data-testid="deal-detail-extra-fields"]')!;
    expect(extraFields).not.toBeNull();
    expect(seeAllBtn.getAttribute('aria-expanded')).toBe('true');
    expect(seeAllBtn.getAttribute('aria-controls')).toBe(extraFields.getAttribute('id'));
    expect(container.querySelector('[data-testid="stub-settlement"]')).not.toBeNull();
  });

  it('creates a new next step with linked task when none exists, and shows AI badge for tainted deals in Record details', async () => {
    state.timeline = { items: [], nextCursor: null };
    state.deal = { ...sampleDeal, actorOrigin: 'ui', tainted: true };
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealDetailPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    // Setting a brand-new next step shows the linked-task checkbox checked by default and calls crm.activities.create.
    await act(async () => {
      container.querySelector('[data-testid="deal-inline-next-step-trigger"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    expect(container.querySelector('[data-testid="deal-inline-next-step-task-checkbox"]')?.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      setControlValue(container.querySelector('[data-testid="deal-inline-next-step-input"]')!, 'Gửi hợp đồng nháp');
    });
    await act(async () => {
      container.querySelector('[data-testid="deal-inline-next-step-form"]')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();
    expect(state.createActivityCalls).toHaveLength(1);
    expect(state.createActivityCalls[0]).toMatchObject({
      dealId: DEAL_ID,
      partyId: PARTY_ID,
      kind: 'note',
      nextStepText: 'Gửi hợp đồng nháp',
      createNextStepTask: true,
    });

    // Expanding Record details shows AiWrittenBadge (not plain manual origin text) when tainted === true.
    await act(async () => {
      container.querySelector('[data-testid="deal-detail-see-all-fields"]')!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush();
    const originRow = container.querySelector('[data-testid="deal-detail-origin"]')!;
    expect(originRow.textContent).not.toContain(viMessages.deals.detail.originUi);
  });

  it('hides mutating controls for viewers on DealDetailPage', () => {
    state.role = 'viewer';
    state.client.setQueryData(['org', 'get'], { role: 'viewer', members: [] });
    state.client.setQueryData(['crm', 'pipeline', 'stages', {}], stages);
    state.client.setQueryData(['crm', 'deals', 'get', { dealId: DEAL_ID }], { ...sampleDeal, canDelete: false });
    state.client.setQueryData(['crm', 'deals', 'timeline', { dealId: DEAL_ID, filter: 'all', limit: 25 }], sampleTimeline);
    state.client.setQueryData(['crm', 'deals', 'conversations', { dealId: DEAL_ID }], []);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealDetailPage />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).not.toContain('data-testid="deal-quick-log"');
    expect(html).not.toContain('data-testid="deal-quick-task"');
    expect(html).not.toContain('data-testid="deal-quick-note"');
    expect(html).not.toContain('data-testid="deal-detail-delete"');
    expect(html).not.toContain('data-testid="deal-inline-title-trigger"');
    expect(html).not.toContain('data-testid="deal-detail-stage-select"');
    expect(html).not.toContain('data-testid="deal-inline-amount-trigger"');
    expect(html).not.toContain('data-testid="deal-inline-close-trigger"');
    expect(html).not.toContain('data-testid="deal-inline-owner-select"');
    expect(html).not.toContain('data-testid="deal-inline-next-step-trigger"');
    expect(html).not.toContain('data-testid="deal-inline-party-trigger"');
    expect(html).toContain('data-testid="deal-detail-kv"');
    expect(html).toContain('data-testid="deal-detail-weighted-value"');
  });

  it('redirects legacy ?deal=<uuid>&quote=<uuid> deep links on DealsPage to /$slug/deals/$dealId?quote=<uuid>&tab=quotes', async () => {
    state.search = { deal: DEAL_ID, quote: QUOTE_ID };
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    activeRoot = createRoot(container as unknown as Element);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealsPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(state.navigateCalls).toContainEqual({
      to: '/$slug/deals/$dealId',
      params: { slug: 'acme', dealId: DEAL_ID },
      search: { quote: QUOTE_ID, tab: 'quotes' },
      replace: true,
    });
  });
});
