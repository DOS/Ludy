// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for <MeetingPostCockpit /> (#12685, 4G-1):
// zero extra RPCs on mount, all 5 step statuses & 1-click triggers, RBAC/module fail-closed gating,
// tainted/stale states, collapsible toggle, slug+orgId+meetingId scope resets, and accessibility invariants.
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MeetingLink,
  MeetingResults,
  QuoteSummary,
  SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import type { MeetingPostCockpitHubSlice } from '../src/lib/meeting-post-cockpit.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID_A = '00000000-0000-4000-8000-000000000101';
const MEETING_ID_B = '00000000-0000-4000-8000-000000000102';
const PARTY_ID = '11111111-1111-4111-8111-111111111111';
const DEAL_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const ENVELOPE_ID = '55555555-5555-4555-8555-555555555555';
const USER_ID = '99999999-9999-4999-8999-999999999999';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  modules: ['kernel', 'meetings', 'crm', 'projects', 'sign'] as string[],
  queriesCalled: [] as Array<{ route: string; input: Record<string, unknown> }>,
  liveQuotes: [] as QuoteSummary[],
  liveSignItems: [] as SignEnvelopeBySourceItem[],
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  subscribeOrgModules: () => () => undefined,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });
  state.client = qc;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const input = opts?.input ?? {};
            return {
              queryKey:
                opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
              queryFn: async () => {
                state.queriesCalled.push({ route, input });
                if (route === 'crm.quotes.byDeal') return state.liveQuotes;
                if (route === 'sign.envelope.by_source') return { items: state.liveSignItems };
                return null;
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {},
    queryClient: qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingPostCockpit } = await import('../src/components/meeting-post-cockpit.tsx');
const { orpc } = await import('../src/lib/api.ts');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function makeLink(kind: MeetingLink['kind'], targetId: string, label: string): MeetingLink {
  return {
    id: `link-${kind}-${targetId}`,
    meetingId: MEETING_ID_A,
    kind,
    targetId,
    label,
    createdBy: USER_ID,
    createdAt: '2026-12-25T02:00:00.000Z',
  };
}

function makeResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID_A,
    isRecorder: true,
    published: {
      id: 'pub-1',
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt báo giá và tiến độ',
      decisions: ['Triển khai tháng 1'],
      tainted: false,
    },
    draft: null,
    items: [
      { id: 'a1', stage: 'published', status: 'suggested', clean: true },
      { id: 'a2', stage: 'draft', status: 'suggested', clean: false },
    ] as unknown as MeetingResults['items'],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

function makeHub(over: Partial<MeetingPostCockpitHubSlice> = {}): MeetingPostCockpitHubSlice {
  return {
    cleanActionCount: 1,
    dealUpdateAvailable: true,
    dealUpdated: false,
    canEmailFollowup: true,
    followupSent: false,
    canZaloSend: true,
    zaloSent: false,
    minutesLinkEnabled: true,
    minutesLinkCount: 0,
    ...over,
  };
}

describe('<MeetingPostCockpit /> (#12685)', () => {
  let dom: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: Root | null;

  beforeEach(() => {
    dom = createScopedDomHarness();
    dom.installScopedDom();
    container = new FakeDomNode(1, 'div');
    (globalThis.document as unknown as { body: FakeDomNode }).body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
    state.client.clear();
    state.modules = ['kernel', 'meetings', 'crm', 'projects', 'sign'];
    state.queriesCalled = [];
    state.liveQuotes = [];
    state.liveSignItems = [];
  });

  afterEach(async () => {
    if (root) {
      const currentRoot = root;
      root = null;
      await act(async () => {
        currentRoot.unmount();
      });
    }
    await dom.teardownScopedDom();
  });

  async function renderCockpit(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<void> {
    await act(async () => {
      root?.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
  }

  function seedCache({
    meetingId = MEETING_ID_A,
    links = [] as MeetingLink[],
    dealId = DEAL_ID,
    quotes = [] as QuoteSummary[],
    signItems = [] as SignEnvelopeBySourceItem[],
    apps,
  }: {
    meetingId?: string;
    links?: MeetingLink[];
    dealId?: string;
    quotes?: QuoteSummary[];
    signItems?: SignEnvelopeBySourceItem[];
    apps?: Array<{ id: string; effective: boolean }>;
  }) {
    state.client.setQueryData(orpc.meetings.links.list.queryOptions({ input: { meetingId } }).queryKey, links);
    if (dealId) {
      state.client.setQueryData(orpc.crm.quotes.byDeal.queryOptions({ input: { dealId } }).queryKey, quotes);
    }
    state.client.setQueryData(
      orpc.sign.envelope.by_source.queryOptions({
        input: { sourceKind: 'meeting_minutes', sourceIds: [meetingId] },
      }).queryKey,
      { items: signItems },
    );
    if (apps) {
      state.client.setQueryData(orpc.org.apps.queryOptions().queryKey, { apps });
    }
  }

  it('renders all 5 steps with zero extra RPCs on mount, VI/EN titles, progress counter, and 44px phone targets', async () => {
    seedCache({
      links: [makeLink('party', PARTY_ID, 'Minh Châu'), makeLink('deal', DEAL_ID, 'Gói ERP'), makeLink('project', PROJECT_ID, 'Triển khai ERP')],
      quotes: [{ id: 'q1', number: 'BG-01', status: 'sent', expired: false, createdAt: '2026-12-25T01:00:00Z' } as unknown as QuoteSummary],
      signItems: [
        {
          envelopeId: ENVELOPE_ID,
          sourceId: MEETING_ID_A,
          status: 'sent',
          stale: false,
          signedCount: 1,
          signerCount: 2,
          updatedAt: '2026-12-25T02:00:00Z',
        } as unknown as SignEnvelopeBySourceItem,
      ],
    });

    const onJumpToAnchor = vi.fn();
    const onSelectTab = vi.fn();
    const onOpenLinksSection = vi.fn();
    const onOpenQuickShare = vi.fn();

    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={makeResults()}
        postHubInput={makeHub()}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={true}
        onJumpToAnchor={onJumpToAnchor}
        onSelectTab={onSelectTab}
        onOpenLinksSection={onOpenLinksSection}
        onOpenQuickShare={onOpenQuickShare}
      />,
      'vi',
    );

    // Zero extra RPCs fired on mount.
    expect(state.queriesCalled).toEqual([]);

    const rootSection = container.querySelector('[data-testid="meeting-post-cockpit"]');
    expect(rootSection).not.toBeNull();
    expect(rootSection?.textContent).toContain('Bước tiếp theo sau họp');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-progress"]')?.textContent).toBe('2/5 hoàn tất');

    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-link_record"]')?.getAttribute('data-status')).toBe('done');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-review_actions"]')?.getAttribute('data-status')).toBe('needs_review');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-update_deal"]')?.getAttribute('data-status')).toBe('needs_review');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_esign"]')?.getAttribute('data-status')).toBe('done');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_followup"]')?.getAttribute('data-status')).toBe('ready');

    // Verify 44px phone touch target class on toggle and step action buttons.
    const buttons = container.querySelectorAll('button');
    expect(buttons.length).toBeGreaterThanOrEqual(6);
    for (const btn of buttons) {
      expect(btn.className).toContain('max-md:min-h-11');
    }

    // Re-render in EN locale to verify English title and progress.
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={makeResults()}
        postHubInput={makeHub()}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={true}
        onJumpToAnchor={onJumpToAnchor}
        onSelectTab={onSelectTab}
        onOpenLinksSection={onOpenLinksSection}
        onOpenQuickShare={onOpenQuickShare}
      />,
      'en',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit"]')?.textContent).toContain('Post-meeting checklist');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-progress"]')?.textContent).toBe('2/5 done');
    expect(state.queriesCalled).toEqual([]);
  });

  it('wires 1-click triggers for all 5 steps and announces jumps via aria-live="polite"', async () => {
    seedCache({
      links: [makeLink('deal', DEAL_ID, 'Gói ERP'), makeLink('project', PROJECT_ID, 'Triển khai ERP')],
      signItems: [],
    });

    const onJumpToAnchor = vi.fn();
    const onSelectTab = vi.fn();
    const onOpenLinksSection = vi.fn();
    const onOpenQuickShare = vi.fn();

    // Add both smart-suggest strip (with Dismiss + Link now list) and #meeting-links-section to document body to test Step 1 preference.
    const suggestStrip = new FakeDomNode(1, 'section');
    suggestStrip.setAttribute('data-testid', 'meeting-smart-suggest-strip');
    const suggestDismissBtn = new FakeDomNode(1, 'button');
    suggestDismissBtn.setAttribute('data-testid', 'meeting-smart-suggest-dismiss');
    const suggestList = new FakeDomNode(1, 'ul');
    suggestList.setAttribute('data-testid', 'meeting-smart-suggest-list');
    const suggestBtn = new FakeDomNode(1, 'button');
    const suggestDismissFocus = vi.fn();
    const suggestFocus = vi.fn();
    const suggestScroll = vi.fn();
    (suggestStrip as unknown as { scrollIntoView: typeof suggestScroll }).scrollIntoView = suggestScroll;
    (suggestDismissBtn as unknown as { focus: typeof suggestDismissFocus }).focus = suggestDismissFocus;
    (suggestBtn as unknown as { focus: typeof suggestFocus }).focus = suggestFocus;
    suggestList.appendChild(suggestBtn);
    suggestStrip.appendChild(suggestDismissBtn);
    suggestStrip.appendChild(suggestList);
    (globalThis.document as unknown as { body: FakeDomNode }).body.appendChild(suggestStrip);

    const linksSection = new FakeDomNode(1, 'div');
    linksSection.setAttribute('id', 'meeting-links-section');
    const linksPanel = new FakeDomNode(1, 'div');
    linksPanel.setAttribute('data-testid', 'meeting-links-disclosure-panel');
    const linksInput = new FakeDomNode(1, 'input');
    const linksFocus = vi.fn();
    const linksScroll = vi.fn();
    (linksSection as unknown as { scrollIntoView: typeof linksScroll }).scrollIntoView = linksScroll;
    (linksInput as unknown as { focus: typeof linksFocus }).focus = linksFocus;
    linksPanel.appendChild(linksInput);
    linksSection.appendChild(linksPanel);
    (globalThis.document as unknown as { body: FakeDomNode }).body.appendChild(linksSection);

    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="member"
        results={makeResults()}
        postHubInput={makeHub({ dealUpdateAvailable: true, canEmailFollowup: true, canZaloSend: true, minutesLinkEnabled: true })}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={true}
        onJumpToAnchor={onJumpToAnchor}
        onSelectTab={onSelectTab}
        onOpenLinksSection={onOpenLinksSection}
        onOpenQuickShare={onOpenQuickShare}
      />,
      'vi',
    );

    const liveRegion = () => container.querySelector('[data-testid="meeting-post-cockpit-live"]')?.textContent ?? '';

    // Step 1 when unlinked (needs_review) with visible smart-suggest strip -> focuses Link now (not Dismiss), does not call onOpenLinksSection.
    seedCache({
      links: [],
      signItems: [],
    });
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="member"
        results={makeResults()}
        postHubInput={makeHub({ dealUpdateAvailable: true, canEmailFollowup: true, canZaloSend: true, minutesLinkEnabled: true })}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={true}
        onJumpToAnchor={onJumpToAnchor}
        onSelectTab={onSelectTab}
        onOpenLinksSection={onOpenLinksSection}
        onOpenQuickShare={onOpenQuickShare}
      />,
      'vi',
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-link_record"]')!);
    });
    expect(suggestFocus).toHaveBeenCalledTimes(1);
    expect(suggestDismissFocus).not.toHaveBeenCalled();
    expect(onOpenLinksSection).not.toHaveBeenCalled();
    expect(liveRegion()).toContain('gợi ý gắn hồ sơ');

    // Step 1 when already linked (done, "View links") -> opens and focuses #meeting-links-section even if smart-suggest strip is still visible for other kinds.
    seedCache({
      links: [makeLink('deal', DEAL_ID, 'Gói ERP'), makeLink('project', PROJECT_ID, 'Triển khai ERP')],
      signItems: [],
    });
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="member"
        results={makeResults()}
        postHubInput={makeHub({ dealUpdateAvailable: true, canEmailFollowup: true, canZaloSend: true, minutesLinkEnabled: true })}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={true}
        onJumpToAnchor={onJumpToAnchor}
        onSelectTab={onSelectTab}
        onOpenLinksSection={onOpenLinksSection}
        onOpenQuickShare={onOpenQuickShare}
      />,
      'vi',
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-link_record"]')!);
    });
    expect(onOpenLinksSection).toHaveBeenCalledTimes(1);
    expect(linksFocus).toHaveBeenCalled();
    expect(liveRegion()).toContain('hồ sơ liên kết');

    // Step 2 primary + secondary Projects jump.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-review_actions"]')!);
    });
    expect(onJumpToAnchor).toHaveBeenLastCalledWith('handoff-note');
    expect(liveRegion()).toContain('đầu việc');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-secondary-review_actions"]')!);
    });
    expect(onSelectTab).toHaveBeenLastCalledWith('followup');

    // Step 3 (dealUpdateAvailable = true -> handoff-deal).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-update_deal"]')!);
    });
    expect(onJumpToAnchor).toHaveBeenLastCalledWith('handoff-deal');

    // Step 4 (eSign -> handoff-esign).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-send_esign"]')!);
    });
    expect(onJumpToAnchor).toHaveBeenLastCalledWith('handoff-esign');

    // Step 5 (Quick Share Email primary + Zalo & Link secondary).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-send_followup"]')!);
    });
    expect(onOpenQuickShare).toHaveBeenLastCalledWith('email');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-quick-zalo"]')!);
    });
    expect(onOpenQuickShare).toHaveBeenLastCalledWith('zalo');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-quick-link"]')!);
    });
    expect(onOpenQuickShare).toHaveBeenLastCalledWith('link');
  });

  it('surfaces stale eSign and tainted published minutes as needs_review and falls back to handoff-followup when QuickShare is unavailable', async () => {
    seedCache({
      links: [makeLink('deal', DEAL_ID, 'Deal B')],
      signItems: [
        {
          envelopeId: ENVELOPE_ID,
          sourceId: MEETING_ID_A,
          status: 'completed',
          stale: true,
          signedCount: 2,
          signerCount: 2,
          updatedAt: '2026-12-25T02:00:00Z',
        } as unknown as SignEnvelopeBySourceItem,
      ],
    });

    const onJumpToAnchor = vi.fn();
    const onSelectTab = vi.fn();

    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="admin"
        results={makeResults({
          published: {
            id: 'pub-tainted',
            feature: 'meetings.summary',
            stage: 'published',
            summary: 'Bản nháp AI chưa kiểm tra',
            decisions: [],
            tainted: true,
          },
          items: [],
        })}
        postHubInput={makeHub({ dealUpdateAvailable: false, canEmailFollowup: true })}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={onJumpToAnchor}
        onSelectTab={onSelectTab}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );

    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_esign"]')?.getAttribute('data-status')).toBe('needs_review');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_followup"]')?.getAttribute('data-status')).toBe('needs_review');

    // Step 3 without dealUpdateAvailable switches to followup tab.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-update_deal"]')!);
    });
    expect(onSelectTab).toHaveBeenCalledWith('followup');

    // Step 5 without QuickShare jumps to handoff-followup.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-send_followup"]')!);
    });
    expect(onJumpToAnchor).toHaveBeenCalledWith('handoff-followup');
  });

  it('fails closed for viewers and hides steps when modules are disabled', async () => {
    seedCache({
      links: [makeLink('deal', DEAL_ID, 'Deal V'), makeLink('project', PROJECT_ID, 'Proj V')],
      signItems: [
        {
          envelopeId: ENVELOPE_ID,
          sourceId: MEETING_ID_A,
          status: 'sent',
          stale: false,
          signedCount: 0,
          signerCount: 2,
          updatedAt: '2026-12-25T02:00:00Z',
        } as unknown as SignEnvelopeBySourceItem,
      ],
    });

    // Viewer with no published items -> cockpit hidden completely.
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={false}
        orgRole="viewer"
        results={makeResults({ isRecorder: false, items: [] })}
        postHubInput={makeHub()}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={false}
        canQuickShare={false}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit"]')).toBeNull();

    // Viewer with published action items -> sees ONLY read-only review_actions, zero write-only steps.
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={false}
        orgRole="viewer"
        results={makeResults({ isRecorder: false })}
        postHubInput={makeHub()}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={false}
        canQuickShare={false}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-review_actions"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-post-cockpit-secondary-review_actions"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-link_record"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-update_deal"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_esign"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_followup"]')).toBeNull();

    // Org apps disabling CRM & Sign hides their steps even if installedModules lists them.
    seedCache({
      links: [makeLink('deal', DEAL_ID, 'Deal V')],
      apps: [
        { id: 'crm', effective: false },
        { id: 'projects', effective: false },
        { id: 'sign', effective: false },
      ],
    });
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={makeResults({ items: [] })}
        postHubInput={makeHub({ canEmailFollowup: true })}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={true}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
        onOpenQuickShare={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-link_record"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-update_deal"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_esign"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_followup"]')).not.toBeNull();
  });

  it('toggles collapsible body and resets collapse & live announcements when slug, orgId, or meetingId changes', async () => {
    const onJumpToAnchor = vi.fn();

    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={makeResults()}
        postHubInput={makeHub()}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={onJumpToAnchor}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );

    // Trigger a live announcement, then collapse.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-review_actions"]')!);
    });
    expect(container.querySelector('[data-testid="meeting-post-cockpit-live"]')?.textContent).not.toBe('');

    const toggle = container.querySelector('[data-testid="meeting-post-cockpit-toggle"]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      clickNode(toggle);
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="meeting-post-cockpit"]')?.getAttribute('data-open')).toBe('false');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-body"]')?.hasAttribute('hidden')).toBe(true);

    // Switch meetingId -> resets open state and clears announcement.
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_B}
        isRecorder={true}
        orgRole="owner"
        results={makeResults({ meetingId: MEETING_ID_B })}
        postHubInput={makeHub()}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={onJumpToAnchor}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit"]')?.getAttribute('data-open')).toBe('true');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-live"]')?.textContent).toBe('');

    // Collapse again, then switch orgId -> resets cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-toggle"]')!);
    });
    expect(container.querySelector('[data-testid="meeting-post-cockpit"]')?.getAttribute('data-open')).toBe('false');

    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-2"
        meetingId={MEETING_ID_B}
        isRecorder={true}
        orgRole="owner"
        results={makeResults({ meetingId: MEETING_ID_B })}
        postHubInput={makeHub()}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={onJumpToAnchor}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit"]')?.getAttribute('data-open')).toBe('true');

    // Collapse again, then switch slug -> resets cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-toggle"]')!);
    });
    expect(container.querySelector('[data-testid="meeting-post-cockpit"]')?.getAttribute('data-open')).toBe('false');

    await renderCockpit(
      <MeetingPostCockpit
        slug="beta"
        orgId="org-2"
        meetingId={MEETING_ID_B}
        isRecorder={true}
        orgRole="owner"
        results={makeResults({ meetingId: MEETING_ID_B })}
        postHubInput={makeHub()}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={onJumpToAnchor}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit"]')?.getAttribute('data-open')).toBe('true');
  });

  it('preserves real sibling queryFns when shared quote/eSign queries are invalidated and omits Step 1 until links load', async () => {
    // 1. Before links.list cache is populated, Step 1 (link_record) is omitted so it does not falsely flash "unlinked".
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={makeResults({ items: [] })}
        postHubInput={makeHub({ canEmailFollowup: true })}
        minutesEsignOn={false}
        canCreateMinutesEnvelope={false}
        canQuickShare={false}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-link_record"]')).toBeNull();

    // 2. Mount an enabled sibling observer alongside <MeetingPostCockpit />, then invalidate shared keys.
    // The real oRPC queryFn must run (not a placeholder returning empty) so accepted quotes and sent envelopes survive refetch.
    state.liveQuotes = [
      { id: 'q-live', number: 'BG-99', status: 'accepted', expired: false, createdAt: '2026-12-25T03:00:00Z' } as unknown as QuoteSummary,
    ];
    state.liveSignItems = [
      {
        envelopeId: ENVELOPE_ID,
        sourceId: MEETING_ID_A,
        status: 'sent',
        stale: false,
        signedCount: 1,
        signerCount: 2,
        updatedAt: '2026-12-25T03:00:00Z',
      } as unknown as SignEnvelopeBySourceItem,
    ];
    seedCache({
      links: [makeLink('deal', DEAL_ID, 'Deal Live')],
      quotes: state.liveQuotes,
      signItems: state.liveSignItems,
    });

    function SiblingEnabledObservers() {
      useQuery(orpc.crm.quotes.byDeal.queryOptions({ input: { dealId: DEAL_ID } }));
      useQuery(
        orpc.sign.envelope.by_source.queryOptions({
          input: { sourceKind: 'meeting_minutes', sourceIds: [MEETING_ID_A] },
        }),
      );
      return null;
    }

    await renderCockpit(
      <>
        <SiblingEnabledObservers />
        <MeetingPostCockpit
          slug="acme"
          orgId="org-1"
          meetingId={MEETING_ID_A}
          isRecorder={true}
          orgRole="owner"
          results={makeResults({ items: [] })}
          postHubInput={makeHub({ dealUpdateAvailable: false, canEmailFollowup: true })}
          minutesEsignOn={true}
          canCreateMinutesEnvelope={true}
          canQuickShare={true}
          onJumpToAnchor={vi.fn()}
          onSelectTab={vi.fn()}
          onOpenLinksSection={vi.fn()}
          onOpenQuickShare={vi.fn()}
        />
      </>,
      'vi',
    );

    state.queriesCalled = [];
    await act(async () => {
      await state.client.invalidateQueries({
        queryKey: orpc.crm.quotes.byDeal.queryOptions({ input: { dealId: DEAL_ID } }).queryKey,
      });
      await state.client.invalidateQueries({
        queryKey: orpc.sign.envelope.by_source.queryOptions({
          input: { sourceKind: 'meeting_minutes', sourceIds: [MEETING_ID_A] },
        }).queryKey,
      });
    });

    const calledRoutes = state.queriesCalled.map((q) => q.route);
    expect(calledRoutes).toContain('crm.quotes.byDeal');
    expect(calledRoutes).toContain('sign.envelope.by_source');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-update_deal"]')?.getAttribute('data-status')).toBe('done');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_esign"]')?.getAttribute('data-status')).toBe('done');
  });

  it('hides cockpit when results are undefined/empty, avoids false allDone on draft-only meetings, and avoids duplicate live regions when onAnnounce is supplied', async () => {
    seedCache({ links: [makeLink('party', PARTY_ID, 'KH A')] });

    // Undefined results -> hidden.
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={undefined}
        postHubInput={makeHub({ canEmailFollowup: false })}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit"]')).toBeNull();

    // Tainted draft only with linked party -> renders awaiting-publish copy, NOT allDone green copy;
    // when onAnnounce is supplied, does not mount a duplicate local live region.
    const onAnnounce = vi.fn();
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={makeResults({
          published: null,
          draft: {
            id: 'draft-tainted',
            feature: 'meetings.summary',
            stage: 'draft',
            summary: 'Bản nháp AI',
            decisions: [],
            tainted: true,
          },
          items: [],
        })}
        postHubInput={makeHub({
          dealUpdateAvailable: false,
          canEmailFollowup: false,
          canZaloSend: false,
          minutesLinkEnabled: false,
        })}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
        onAnnounce={onAnnounce}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit-summary"]')?.textContent).toContain('chưa công bố');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-live"]')).toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-link_record"]')!);
    });
    expect(onAnnounce).toHaveBeenCalledTimes(1);
  });

  it('omits Step 4 while sign query is pending or errored without data, prevents false allDone on pending/errored links or eSign, and preserves cached envelope on failed background refetch', async () => {
    const allAcceptedResults = makeResults({
      items: [{ id: 'a1', stage: 'published', status: 'accepted', clean: false }] as unknown as MeetingResults['items'],
    });
    const allDoneHub = makeHub({
      dealUpdateAvailable: false,
      canEmailFollowup: true,
      followupSent: true,
      canZaloSend: false,
      minutesLinkEnabled: false,
    });
    const linksQueryKey = orpc.meetings.links.list.queryOptions({ input: { meetingId: MEETING_ID_A } }).queryKey;
    const signQueryKey = orpc.sign.envelope.by_source.queryOptions({
      input: { sourceKind: 'meeting_minutes', sourceIds: [MEETING_ID_A] },
    }).queryKey;

    // 0. Pending links query (unseeded) with all other steps done -> omits link_record and shows neutral pendingData summary (NOT green allDone).
    state.client.setQueryData(signQueryKey, {
      items: [
        {
          envelopeId: ENVELOPE_ID,
          sourceId: MEETING_ID_A,
          status: 'completed',
          stale: false,
          signedCount: 2,
          signerCount: 2,
          updatedAt: '2026-12-25T03:00:00Z',
        } as unknown as SignEnvelopeBySourceItem,
      ],
    });
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={allAcceptedResults}
        postHubInput={allDoneHub}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-link_record"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-post-cockpit-summary"]')?.textContent).toContain('Đang kiểm tra');

    // Reset cache for pending / errored sign query checks with every other step done.
    // Seed ONLY links.list so sign.envelope.by_source remains genuinely pending (unseeded).
    state.client.clear();
    state.client.setQueryData(linksQueryKey, [makeLink('party', PARTY_ID, 'KH A')]);

    // 1. Pending sign query (no cached data) with all other steps done -> omits send_esign and shows neutral pendingData summary (NOT green allDone or draft copy).
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={allAcceptedResults}
        postHubInput={allDoneHub}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_esign"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-post-cockpit-summary"]')?.textContent).toContain('Đang kiểm tra');

    // 2. Initial sign query error (no cached data) with all other steps done -> still omits send_esign and avoids false allDone.
    state.client.getQueryCache().build(state.client, { queryKey: signQueryKey }).setState({
      status: 'error',
      error: new Error('sign unavailable'),
      data: undefined,
      fetchStatus: 'idle',
    });

    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={allAcceptedResults}
        postHubInput={allDoneHub}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_esign"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-post-cockpit-summary"]')?.textContent).toContain('Đang kiểm tra');

    // 3. Cached sent envelope survives a failed background refetch instead of reverting to Ready / Send eSign,
    // and now that every applicable step is done, shows allDone summary.
    state.client.getQueryCache().build(state.client, { queryKey: signQueryKey }).setState({
      status: 'error',
      error: new Error('transient network error'),
      data: {
        items: [
          {
            envelopeId: ENVELOPE_ID,
            sourceId: MEETING_ID_A,
            status: 'sent',
            stale: false,
            signedCount: 1,
            signerCount: 2,
            updatedAt: '2026-12-25T03:00:00Z',
          } as unknown as SignEnvelopeBySourceItem,
        ],
      },
      fetchStatus: 'idle',
    });

    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={allAcceptedResults}
        postHubInput={allDoneHub}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit-step-send_esign"]')?.getAttribute('data-status')).toBe('done');
    expect(container.querySelector('[data-testid="meeting-post-cockpit-summary"]')?.textContent).toContain('Đã hoàn tất mọi bước');
  });

  it('supports controlled collapsed state across unmount/remount and remounts live region span on repeated identical clicks', async () => {
    seedCache({ links: [makeLink('party', PARTY_ID, 'KH A')], signItems: [] });

    let collapsed = false;
    const setCollapsed = vi.fn((next: boolean) => {
      collapsed = next;
    });

    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={makeResults()}
        postHubInput={makeHub()}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
        collapsed={collapsed}
        onCollapsedChange={setCollapsed}
      />,
      'vi',
    );

    // Click same action twice -> live region child node is replaced (fresh key) so screen readers re-announce.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-review_actions"]')!);
    });
    const firstSpan = container.querySelector('[data-testid="meeting-post-cockpit-live"]')?.querySelector('span') ?? null;
    expect(firstSpan).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-action-review_actions"]')!);
    });
    const secondSpan = container.querySelector('[data-testid="meeting-post-cockpit-live"]')?.querySelector('span') ?? null;
    expect(secondSpan).not.toBeNull();
    expect(secondSpan).not.toBe(firstSpan);

    // Toggle controlled collapsed state -> stays collapsed across simulated tab unmount + remount.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-post-cockpit-toggle"]')!);
    });
    expect(setCollapsed).toHaveBeenLastCalledWith(true);
    expect(collapsed).toBe(true);

    // Simulate switching away from Summary tab (unmount cockpit) and returning with controlled collapsed=true.
    await renderCockpit(<div data-testid="other-tab" />, 'vi');
    await renderCockpit(
      <MeetingPostCockpit
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        isRecorder={true}
        orgRole="owner"
        results={makeResults()}
        postHubInput={makeHub()}
        minutesEsignOn={true}
        canCreateMinutesEnvelope={true}
        canQuickShare={false}
        onJumpToAnchor={vi.fn()}
        onSelectTab={vi.fn()}
        onOpenLinksSection={vi.fn()}
        collapsed={collapsed}
        onCollapsedChange={setCollapsed}
      />,
      'vi',
    );
    expect(container.querySelector('[data-testid="meeting-post-cockpit"]')?.getAttribute('data-open')).toBe('false');
  });
});
