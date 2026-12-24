// SPDX-License-Identifier: AGPL-3.0-only
// Mounted component tests for <MeetingSmartShareCard /> (Issue #12525, ADR-0047 Safe):
// viewer 0-RPC gate, unpublished/tainted gate, non-recorder no-followup-draft gate,
// audience chips, 4 deterministic VI/EN formats, redaction warning banner, explicit Copy / Quick Share / Vy-only Polish.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REDACTION_MARK_BY_KIND,
  type ActionItemView,
  type FollowupDraft,
  type MeetingLink,
  type MeetingResults,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000012525';
const USER_AN = '11111111-1111-4111-8111-111111111111';
const USER_BINH = '22222222-2222-4222-8222-222222222222';
const PARTY_ID = '33333333-3333-4333-8333-333333333333';
const DEAL_ID = '55555555-5555-4555-8555-555555555555';
const PROJECT_ID = '44444444-4444-4444-8444-444444444444';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  modules: ['meetings', 'crm', 'projects'] as string[],
  modulesVersion: 0,
  queryFnsCalled: [] as Array<{ route: string; input: Record<string, unknown> }>,
  linksResponse: [] as MeetingLink[],
  linksShouldFail: false,
  dealsById: {} as Record<string, { title: string; partyName?: string | null }>,
  projectsById: {} as Record<string, { name: string }>,
  followupResponse: null as FollowupDraft | null,
  vyEvents: [] as Array<{ prompt?: string }>,
  clipboardWrites: [] as string[],
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => [...state.modules],
  useModulesVersion: () => state.modulesVersion,
  setOrgModules: (next: readonly string[] | null) => {
    state.modules = next ? [...next] : ['meetings', 'crm', 'projects'];
    state.modulesVersion += 1;
  },
}));

vi.mock('../src/lib/home-vy.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/home-vy.ts')>();
  return {
    ...actual,
    dispatchOpenVyDrawer: (detail: { prompt?: string } = {}) => {
      state.vyEvents.push(detail);
    },
  };
});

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
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                state.queryFnsCalled.push({ route, input });
                if (route === 'meetings.links.list') {
                  if (state.linksShouldFail) throw new Error('network error');
                  return state.linksResponse;
                }
                if (route === 'meetings.followup.draft') return state.followupResponse;
                if (route === 'crm.deals.get') {
                  const dealId = String(input['dealId'] ?? '');
                  return state.dealsById[dealId] ?? null;
                }
                if (route === 'projects.get') {
                  const projectId = String(input['id'] ?? '');
                  return state.projectsById[projectId] ?? null;
                }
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
    queryClient: qc,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingSmartShareCard } = await import('../src/components/meeting-smart-share-card.tsx');

function clickNode(node: FakeDomNode | null): void {
  if (!node) throw new Error('Expected node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

function makeItem(over: Partial<ActionItemView> = {}): ActionItemView {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    updatedAt: '2026-12-24T08:00:00.000Z',
    stage: 'published',
    status: 'suggested',
    title: 'Gửi hợp đồng bản mềm',
    who: 'An',
    whoUserId: USER_AN,
    when: 'Thứ Sáu',
    whenDate: '2026-12-26',
    transcriptSeconds: 30,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
    ...over,
  };
}

function makePublishedResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID,
    isRecorder: true,
    draft: {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      updatedAt: '2026-12-24T08:00:00.000Z',
      feature: 'meetings.summary',
      stage: 'draft',
      summary: 'DRAFT_NEVER_LEAK',
      decisions: ['DRAFT_DECISION_NEVER_LEAK'],
      tainted: true,
    },
    published: {
      id: 'pppppppp-pppp-4ppp-8ppp-pppppppppppp',
      updatedAt: '2026-12-24T09:00:00.000Z',
      feature: 'meetings.summary',
      stage: 'published',
      summary: 'Chốt tiến độ bàn giao sản phẩm với khách hàng. Liên hệ an@example.com hoặc 0912 345 678.',
      decisions: ['Khởi động dự án từ 02/01'],
      tainted: false,
    },
    items: [
      makeItem(),
      makeItem({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        stage: 'draft',
        title: 'DRAFT_ITEM_NEVER_LEAK',
      }),
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

describe('<MeetingSmartShareCard /> (#12525)', () => {
  const harness = createScopedDomHarness();
  let mountedRoots: Root[] = [];
  let prevNavigator: PropertyDescriptor | undefined;

  beforeEach(() => {
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    mountedRoots = [];
    state.client.clear();
    state.queryFnsCalled = [];
    state.linksShouldFail = false;
    state.vyEvents = [];
    state.clipboardWrites = [];
    state.modules = ['meetings', 'crm', 'projects'];
    state.modulesVersion += 1;
    state.dealsById = {
      [DEAL_ID]: { title: 'Gói ERP Q1', partyName: 'Công ty Minh Anh' },
    };
    state.projectsById = {
      [PROJECT_ID]: { name: 'Dự án ERP' },
    };
    state.linksResponse = [
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
        meetingId: MEETING_ID,
        kind: 'party',
        targetId: PARTY_ID,
        label: 'Công ty Minh Anh',
        createdBy: USER_AN,
        createdAt: '2026-12-24T08:00:00.000Z',
      },
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
        meetingId: MEETING_ID,
        kind: 'deal',
        targetId: DEAL_ID,
        label: null,
        createdBy: USER_AN,
        createdAt: '2026-12-24T08:00:00.000Z',
      },
      {
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
        meetingId: MEETING_ID,
        kind: 'project',
        targetId: PROJECT_ID,
        label: null,
        createdBy: USER_AN,
        createdAt: '2026-12-24T08:00:00.000Z',
      },
    ];
    state.followupResponse = {
      meetingId: MEETING_ID,
      lang: 'vi',
      org: 'Acme VN',
      stage: 'published',
      hasPublished: true,
      hasDraft: false,
      factsKey: 'k1',
      facts: {
        summary: 'Chốt tiến độ',
        decisions: ['Khởi động dự án từ 02/01'],
        items: [],
      },
      words: {
        subject: 'Tóm tắt cuộc họp',
        greeting: 'Xin chào,',
        lead: 'Cảm ơn,',
        closing: 'Trân trọng,',
      },
      recipients: [
        {
          kind: 'party',
          id: PARTY_ID,
          name: 'Công ty Minh Anh',
          email: 'lan@example.org',
          alreadySent: true,
          external: true,
        },
      ],
      sendsLeft: 5,
    };

    prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            state.clipboardWrites.push(text);
          },
        },
      },
    });
  });

  afterEach(async () => {
    for (const root of mountedRoots.splice(0)) {
      act(() => root.unmount());
    }
    state.modules = ['meetings', 'crm', 'projects'];
    state.modulesVersion += 1;
    if (prevNavigator) {
      Object.defineProperty(globalThis, 'navigator', prevNavigator);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
    await harness.teardownScopedDom();
  });

  function renderCard(
    props: Partial<Parameters<typeof MeetingSmartShareCard>[0]> = {},
    uiLocale: 'vi' | 'en' = 'vi',
  ) {
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as HTMLElement);
    mountedRoots.push(root);

    act(() => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale={uiLocale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(uiLocale)}>
            <MeetingSmartShareCard
              slug="acme"
              meetingId={MEETING_ID}
              meetingTitle="Họp triển khai dự án"
              meetingOccurredAtLabel="24/12/2026"
              meetingLanguage="vi"
              meetingVisibility="attendees"
              isRecorder
              orgRole="owner"
              readers={[USER_AN, USER_BINH]}
              orgMembers={[
                { userId: USER_AN, displayName: 'Nguyễn Văn An', email: 'an@example.com' },
                { userId: USER_BINH, displayName: 'Trần Thị Bình', email: 'binh@example.com' },
              ]}
              results={makePublishedResults()}
              {...props}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    return { container, root };
  }

  it('hides completely for viewer role with 0 RPC calls', async () => {
    const { container } = renderCard({ orgRole: 'viewer', isRecorder: false });
    await flushAsync();
    expect(container.querySelector('[data-testid="meeting-smart-share-card"]')).toBeNull();
    expect(state.queryFnsCalled).toHaveLength(0);
  });

  it('hides completely for draft-only or tainted published minutes with 0 RPC calls', async () => {
    const draftOnly = renderCard({ results: makePublishedResults({ published: null }) });
    await flushAsync();
    expect(draftOnly.container.querySelector('[data-testid="meeting-smart-share-card"]')).toBeNull();
    expect(state.queryFnsCalled).toHaveLength(0);

    const tainted = renderCard({
      results: makePublishedResults({
        published: { ...makePublishedResults().published!, tainted: true },
      }),
    });
    await flushAsync();
    expect(tainted.container.querySelector('[data-testid="meeting-smart-share-card"]')).toBeNull();
    expect(state.queryFnsCalled).toHaveLength(0);
  });

  it('never calls meetings.followup.draft for non-recorder members', async () => {
    const { container } = renderCard({ isRecorder: false, orgRole: 'member' });
    await flushAsync();

    expect(container.querySelector('[data-testid="meeting-smart-share-card"]')).not.toBeNull();
    const routes = state.queryFnsCalled.map((c) => c.route);
    expect(routes).toContain('meetings.links.list');
    expect(routes).not.toContain('meetings.followup.draft');
  });

  it('defers links and audited followup.draft RPCs while tab is inactive (keepMounted)', async () => {
    const { container } = renderCard({ isActive: false });
    await flushAsync();

    expect(container.querySelector('[data-testid="meeting-smart-share-card"]')).not.toBeNull();
    expect(state.queryFnsCalled).toHaveLength(0);
  });

  it('skips crm.deals.get and projects.get when crm/projects modules are not enabled', async () => {
    state.modules = ['meetings'];
    state.modulesVersion += 1;
    const { container } = renderCard();
    await flushAsync();

    expect(container.querySelector('[data-testid="meeting-smart-share-card"]')).not.toBeNull();
    const routes = state.queryFnsCalled.map((c) => c.route);
    expect(routes).toContain('meetings.links.list');
    expect(routes).not.toContain('crm.deals.get');
    expect(routes).not.toContain('projects.get');
  });

  it('renders audience chips, switches 4 formats & VI/EN, scrubs PII, copies, opens Quick Share, and dispatches Vy polish', async () => {
    const onOpenQuickShare = vi.fn();
    const { container } = renderCard({ onOpenQuickShare });
    await flushAsync();

    const routes = state.queryFnsCalled.map((c) => c.route);
    expect(routes).toContain('meetings.links.list');
    expect(routes).toContain('meetings.followup.draft');
    expect(routes).toContain('crm.deals.get');
    expect(routes).toContain('projects.get');

    // Audience chips from links (with resolved null deal/project labels) + merged party followup alreadySent + readers
    const partyChipText = container.querySelector('[data-testid="smart-share-audience-chip-party"]')?.textContent ?? '';
    expect(partyChipText).toContain('Công ty Minh Anh');
    expect(partyChipText).toContain('Đã gửi trước đó');
    expect(container.querySelector('[data-testid="smart-share-audience-chip-deal"]')?.textContent).toContain(
      'Gói ERP Q1 (Công ty Minh Anh)',
    );
    expect(container.querySelector('[data-testid="smart-share-audience-chip-project"]')?.textContent).toContain(
      'Dự án ERP',
    );

    // Default format is client_safe because external party exists; PII scrubbed and drafts never leak.
    const preview = container.querySelector('[data-testid="smart-share-preview"]') as FakeDomNode | null;
    expect(preview).not.toBeNull();
    expect(preview!.value).not.toContain('an@example.com');
    expect(preview!.value).not.toContain('0912 345 678');
    expect(preview!.value).not.toContain('DRAFT_NEVER_LEAK');
    expect(preview!.value).not.toContain('DRAFT_ITEM_NEVER_LEAK');

    // Selecting audience chip adds polite greeting without auto-sending.
    act(() => {
      clickNode(container.querySelector('[data-testid="smart-share-audience-chip-party"]'));
    });
    expect(preview!.value).toContain('Xin chào Công ty Minh Anh,');

    // Switch to zalo_quick -> budget badge and Quick Share maps to 'zalo'.
    act(() => {
      clickNode(container.querySelector('[data-testid="smart-share-format-zalo_quick"]'));
    });
    expect(container.querySelector('[data-testid="smart-share-char-count"]')?.textContent).toContain('/ 2000');

    act(() => {
      clickNode(container.querySelector('[data-testid="smart-share-quick-share-btn"]'));
    });
    expect(onOpenQuickShare).toHaveBeenCalledWith('zalo');

    // Switch to followup_email + English output
    act(() => {
      clickNode(container.querySelector('[data-testid="smart-share-format-followup_email"]'));
      clickNode(container.querySelector('[data-testid="smart-share-locale-en"]'));
    });
    expect(container.querySelector('[data-testid="smart-share-subject"]')?.textContent).toContain('Meeting follow-up');

    // Copy requires explicit user click and confirms via live status.
    expect(state.clipboardWrites).toHaveLength(0);
    act(() => {
      clickNode(container.querySelector('[data-testid="smart-share-copy-btn"]'));
    });
    await flushAsync();
    expect(state.clipboardWrites).toHaveLength(1);
    expect(state.clipboardWrites[0]).toContain('Meeting follow-up');
    expect(container.querySelector('[data-testid="smart-share-copy-status"]')?.textContent).toContain('Đã sao chép');

    // Vy Polish button dispatches scrubbed published-only prompt to Vy drawer (never coworker chat).
    expect(state.vyEvents).toHaveLength(0);
    act(() => {
      clickNode(container.querySelector('[data-testid="smart-share-vy-polish-btn"]'));
    });
    expect(state.vyEvents).toHaveLength(1);
    expect(state.vyEvents[0]?.prompt).not.toContain('an@example.com');
    expect(state.vyEvents[0]?.prompt).not.toContain('0912 345 678');
    expect(state.vyEvents[0]?.prompt).not.toContain('DRAFT_NEVER_LEAK');
  });

  it('shows retryable error state instead of audiencesEmpty when meetings.links.list fails', async () => {
    state.linksShouldFail = true;
    const { container } = renderCard({ readers: [], orgMembers: [], isRecorder: false, orgRole: 'member' });
    await flushAsync();

    expect(container.querySelector('[data-testid="smart-share-audiences-error"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="smart-share-audiences-empty"]')).toBeNull();

    state.linksShouldFail = false;
    act(() => {
      clickNode(container.querySelector('[data-testid="smart-share-audiences-retry"]'));
    });
    await flushAsync();

    expect(container.querySelector('[data-testid="smart-share-audiences-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="smart-share-audience-chip-party"]')).not.toBeNull();
  });

  it('renders redaction warning alert banner when REDACTION_MARK_BY_KIND markers exist', async () => {
    const { container } = renderCard({
      results: makePublishedResults({
        published: {
          ...makePublishedResults().published!,
          summary: `Khách đã xác nhận ${REDACTION_MARK_BY_KIND.phone} và ${REDACTION_MARK_BY_KIND.tax_code}.`,
        },
      }),
    });
    await flushAsync();

    const banner = container.querySelector('[data-testid="smart-share-redaction-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute('role')).toBe('alert');
    expect(banner?.textContent).toContain(REDACTION_MARK_BY_KIND.phone);
    expect(banner?.textContent).toContain(REDACTION_MARK_BY_KIND.tax_code);
  });
});
