// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for #9694: Open Actions quick-triage presets, URL-synced
// filters/grouping with org-switch tenancy reset, 1-click plain-text checklist copy
// (flat / by-meeting / by-owner), and Weekly Digest 1-click copy with strict non-stale Vy gating.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  digestLines,
  factsKeyOf,
  type DigestAnswer,
  type DigestFacts,
  type OpenActionItemRow,
  type OpenActionItemsInput,
  type OpenActionItemsResponse,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  EMPTY_OPEN_ACTIONS_FILTERS,
  buildOpenActionsFilterUrl,
  clearOrgScopedOpenActionsFilters,
  copyPlainText,
  formatOpenActionsChecklistPlainText,
  formatWeeklyDigestPlainText,
  hasActiveOpenActionsFilter,
  isDigestAnswerStale,
  parseOpenActionsFilterUrl,
  syncOpenActionsFilterUrl,
} from '../src/lib/open-actions-filters.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const USER_LAN = '11111111-1111-4111-8111-111111111111';
const USER_NAM = '22222222-2222-4222-8222-222222222222';
const PARTY_A = '00000000-0000-4000-8000-0000000000a1';
const DEAL_A = '00000000-0000-4000-8000-0000000000d1';
const PROJECT_A = '00000000-0000-4000-8000-0000000000b1';
const MEETING_1 = '00000000-0000-4000-8000-0000000000c1';
const MEETING_2 = '00000000-0000-4000-8000-0000000000c2';
const ITEM_1 = '00000000-0000-4000-8000-000000000101';
const ITEM_2 = '00000000-0000-4000-8000-000000000102';
const ITEM_3 = '00000000-0000-4000-8000-000000000103';

const MEMBERS = [
  { userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.com', role: 'member' },
  { userId: USER_NAM, displayName: 'Anh Nam', email: 'nam@example.com', role: 'member' },
] as const;

const mockState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  openCalls: [] as OpenActionItemsInput[],
  openResponse: null as OpenActionItemsResponse | null,
  digestFactsByDays: new Map<number, DigestFacts>(),
  digestStatus: { enabled: false, reason: 'off' as 'off' | 'forbidden' | 'paused' | 'budget' | null, estimate: null },
  digestRecapAnswer: null as DigestAnswer | null,
  digestRecapHandler: null as null | ((days: number) => Promise<DigestAnswer>),
  digestRecapCalls: [] as Array<{ days: number }>,
  aiMeter: { aiOn: false, state: 'none' as 'none' | 'ok' | 'warn' | 'stop', percent: null as number | null, scope: null as string | null, resetAt: '2026-12-31T00:00:00.000Z' },
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'crm', 'projects', 'meetings'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'projects', 'meetings'], aiEnabled: true }),
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      createElement('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  return {
    Dialog: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTrigger: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
    DialogContent: () => null,
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
    DialogClose: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
      render ?? createElement('button', { type: 'button' }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.client = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => ({
            queryKey: opts?.input && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'org.get') return { role: 'member', members: [...MEMBERS] };
              if (route === 'me.get') return { userId: USER_LAN };
              if (route === 'ai.meter') return mockState.aiMeter;
              if (route === 'meetings.actionItems.openList') {
                const input = (opts?.input ?? {}) as OpenActionItemsInput;
                mockState.openCalls.push(input);
                return (
                  mockState.openResponse ?? {
                    rows: [],
                    hasMore: false,
                    totalOpen: 0,
                    overdueCount: 0,
                    partyOptions: [],
                    dealOptions: [],
                    projectOptions: [],
                  }
                );
              }
              if (route === 'meetings.openFocus.status') return { enabled: false, reason: 'off', estimate: null };
              if (route === 'meetings.ask.status') return { enabled: false, reason: 'off', estimate: null };
              if (route === 'meetings.assignee.status') return { enabled: false };
              if (route === 'meetings.digest.status') return mockState.digestStatus;
              if (route === 'meetings.digest.facts') {
                const days = Number(opts?.input?.days ?? 7) as 7 | 14 | 30;
                return mockState.digestFactsByDays.get(days) ?? { days, meetings: [], cut: false, empty: true };
              }
              return {};
            },
          });
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'meetings.digest.recap') {
              const days = Number(input.days ?? 7);
              mockState.digestRecapCalls.push({ days });
              if (mockState.digestRecapHandler) return mockState.digestRecapHandler(days);
              if (mockState.digestRecapAnswer) return mockState.digestRecapAnswer;
              return { state: 'none', errorCode: null, sentences: [], dropped: 0, lines: 0 };
            }
            return {};
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mockState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `d:${v.slice(0, 10)}`,
    dateTime: (v: string) => `dt:${v.slice(0, 16)}`,
    time: (v: string) => `t:${v.slice(11, 16)}`,
    number: (v: number | bigint | string) => String(v),
    aiAmount: (v: string) => `$${v}`,
  }),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest },
        children,
      ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingOpenActions } = await import('../src/components/meeting-open-actions.tsx');
const { MeetingDigest } = await import('../src/components/meeting-digest.tsx');

function makeRow(over: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
  return {
    id: ITEM_1,
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần',
    heldAt: '2026-12-15T02:00:00.000Z',
    title: 'Gửi báo giá gói kế toán',
    who: 'Nam',
    whoUserId: USER_NAM,
    assigneeSeat: 'Trưởng nhóm Kinh doanh',
    when: '14/12/2026',
    whenDate: '2026-12-14',
    overdue: true,
    assigned: true,
    taskStatus: 'todo',
    flags: [],
    clean: false,
    links: [],
    isRecorder: true,
    ...over,
  };
}

function makeDigestFacts(over: Partial<DigestFacts> = {}): DigestFacts {
  return {
    days: 7,
    meetings: [
      {
        meetingId: MEETING_1,
        title: 'Họp giao ban tuần',
        startedAt: '2026-12-15T02:00:00.000Z',
        decisions: ['Chốt chiết khấu 5% cho hợp đồng năm'],
        items: [
          {
            id: ITEM_1,
            title: 'Gửi báo giá',
            who: 'Nam',
            whoUserId: USER_NAM,
            assigneeSeat: null,
            when: 'thứ sáu',
            whenDate: null,
            assigned: true,
            taskStatus: 'in_progress',
            due: '2026-12-18T00:00:00.000Z',
          },
          {
            id: ITEM_2,
            title: 'Kiểm tra chứng từ',
            who: '',
            whoUserId: null,
            assigneeSeat: null,
            when: '',
            whenDate: null,
            assigned: false,
            taskStatus: null,
            due: null,
          },
        ],
      },
      {
        meetingId: MEETING_2,
        title: 'Họp khách Á Châu',
        startedAt: '2026-12-14T02:00:00.000Z',
        decisions: ['Hẹn ký hợp đồng vào tuần tới'],
        items: [],
      },
    ],
    cut: false,
    empty: false,
    ...over,
  };
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
}

describe('Open Actions URL parse/build/sync and org-switch tenancy reset (#9694)', () => {
  it('round-trips valid params while preserving unrelated query params and hash, and ignores malformed values', () => {
    const validState = {
      filters: {
        ownerScope: 'mine' as const,
        overdueOnly: true,
        partyId: PARTY_A,
        dealId: DEAL_A,
        projectId: PROJECT_A,
        q: 'báo giá',
      },
      groupBy: 'meeting' as const,
    };

    const built = buildOpenActionsFilterUrl(
      {
        pathname: '/acme/meetings',
        search: '?meetingsTab=actions&tool=digest&ask=1&mine=1&range=7d&sort=title_asc',
        hash: '#open',
      },
      validState,
    );
    expect(built).toContain('meetingsTab=actions');
    expect(built).toContain('tool=digest');
    expect(built).toContain('ask=1');
    expect(built).toContain('mine=1');
    expect(built).toContain('range=7d');
    expect(built).toContain('sort=title_asc');
    expect(built).toContain('oaOwner=mine');
    expect(built).toContain('oaOverdue=1');
    expect(built).toContain('oaGroup=meeting');
    expect(built).toContain(`oaParty=${PARTY_A}`);
    expect(built).toContain(`oaDeal=${DEAL_A}`);
    expect(built).toContain(`oaProject=${PROJECT_A}`);
    expect(built.endsWith('#open')).toBe(true);

    const parsed = parseOpenActionsFilterUrl(built.slice(built.indexOf('?'), built.indexOf('#')));
    expect(parsed).toEqual(validState);

    // Malformed values are ignored strictly against allowlists and control chars are stripped.
    const longText = 'a'.repeat(250);
    const malformed = parseOpenActionsFilterUrl(
      `?oaOwner=admin&oaOverdue=true&oaGroup=custom&oaParty=not-uuid&oaDeal=123&oaProject=xyz&oaQ=ok\u0000\u0007${longText}`,
    );
    expect(malformed.filters.ownerScope).toBe('all');
    expect(malformed.filters.overdueOnly).toBe(false);
    expect(malformed.filters.partyId).toBe('');
    expect(malformed.filters.dealId).toBe('');
    expect(malformed.filters.projectId).toBe('');
    expect(malformed.filters.q).toBe(`ok${longText}`.slice(0, 200));
    expect(malformed.groupBy).toBe('none');

    // Clearing strips oa* params while preserving unrelated Recorded/tab/tool params.
    const cleared = buildOpenActionsFilterUrl(
      {
        pathname: '/acme/meetings',
        search: '?meetingsTab=actions&tool=ask&mine=1&oaOwner=unassigned&oaOverdue=1&oaGroup=owner&oaQ=test',
      },
      { filters: EMPTY_OPEN_ACTIONS_FILTERS, groupBy: 'none' },
    );
    expect(cleared).toBe('/acme/meetings?meetingsTab=actions&tool=ask&mine=1');
  });

  it('clears only org-scoped party/deal/project filters on org switch and tracks active filter state', () => {
    const before = {
      ownerScope: 'mine' as const,
      overdueOnly: true,
      partyId: PARTY_A,
      dealId: DEAL_A,
      projectId: PROJECT_A,
      q: 'hợp đồng',
    };
    expect(hasActiveOpenActionsFilter(EMPTY_OPEN_ACTIONS_FILTERS)).toBe(false);
    expect(hasActiveOpenActionsFilter(before)).toBe(true);

    const after = clearOrgScopedOpenActionsFilters(before);
    expect(after).toEqual({
      ownerScope: 'mine',
      overdueOnly: true,
      partyId: '',
      dealId: '',
      projectId: '',
      q: 'hợp đồng',
    });
    expect(clearOrgScopedOpenActionsFilters(after)).toBe(after);
  });

  it('syncOpenActionsFilterUrl calls history.replaceState only when URL changes', () => {
    const calls: string[] = [];
    const loc = { pathname: '/acme/meetings', search: '?meetingsTab=actions&tool=digest', hash: '' };
    vi.stubGlobal('window', {
      location: loc,
      history: {
        state: { k: 1 },
        replaceState: (_s: unknown, _t: string, u: string) => {
          calls.push(u);
          const q = u.indexOf('?');
          loc.search = q >= 0 ? u.slice(q) : '';
        },
      },
    });
    try {
      const state = {
        filters: { ...EMPTY_OPEN_ACTIONS_FILTERS, ownerScope: 'unassigned' as const, overdueOnly: true },
        groupBy: 'owner' as const,
      };
      syncOpenActionsFilterUrl(state);
      expect(calls).toEqual(['/acme/meetings?meetingsTab=actions&tool=digest&oaOwner=unassigned&oaOverdue=1&oaGroup=owner']);
      // Identical sync is a no-op.
      syncOpenActionsFilterUrl(state);
      expect(calls).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Open Actions checklist & Weekly Digest plain-text formatters (#9694)', () => {
  const sampleRows: OpenActionItemRow[] = [
    makeRow({
      id: ITEM_1,
      meetingId: MEETING_1,
      meetingTitle: 'Họp giao ban tuần',
      heldAt: '2026-12-15T02:00:00.000Z',
      title: 'Gửi báo giá gói kế toán',
      whoUserId: USER_NAM,
      who: 'Nam',
      whenDate: '2026-12-14',
      overdue: true,
    }),
    makeRow({
      id: ITEM_2,
      meetingId: MEETING_2,
      meetingTitle: 'Họp khách Á Châu',
      heldAt: '2026-12-16T02:00:00.000Z',
      title: 'Rà soát điều khoản thanh toán',
      whoUserId: null,
      who: '',
      assigneeSeat: null,
      whenDate: null,
      when: '',
      overdue: false,
      assigned: false,
      taskStatus: null,
    }),
    makeRow({
      id: ITEM_3,
      meetingId: MEETING_1,
      meetingTitle: 'Họp giao ban tuần',
      heldAt: '2026-12-15T02:00:00.000Z',
      title: 'Gửi lại biên bản đã duyệt',
      whoUserId: USER_NAM,
      who: 'Nam',
      whenDate: '2026-12-20',
      overdue: false,
    }),
  ];

  it('formats Open Actions checklist in flat, by-meeting, and by-owner modes without UUIDs or em dashes', () => {
    const flatVi = formatOpenActionsChecklistPlainText(sampleRows, {
      groupBy: 'none',
      locale: 'vi',
      members: MEMBERS,
      unassignedLabel: viMessages.meetings.openActions.group.unassignedOwner,
    });
    expect(flatVi).toContain('- [ ] Gửi báo giá gói kế toán (QUÁ HẠN | Hạn: 14/12/2026 | Anh Nam | Họp giao ban tuần)');
    expect(flatVi).toContain('- [ ] Rà soát điều khoản thanh toán (Chưa xác định người phụ trách | Họp khách Á Châu)');
    expect(flatVi).not.toContain(USER_NAM);
    expect(flatVi).not.toContain('\u2014');

    const byMeetingVi = formatOpenActionsChecklistPlainText(sampleRows, {
      groupBy: 'meeting',
      locale: 'vi',
      members: MEMBERS,
    });
    expect(byMeetingVi).toBe(
      [
        'Họp giao ban tuần (15/12/2026)',
        '- [ ] Gửi báo giá gói kế toán (QUÁ HẠN | Hạn: 14/12/2026 | Anh Nam)',
        '- [ ] Gửi lại biên bản đã duyệt (Hạn: 20/12/2026 | Anh Nam)',
        '',
        'Họp khách Á Châu (16/12/2026)',
        '- [ ] Rà soát điều khoản thanh toán (Chưa giao)',
      ].join('\n'),
    );

    const byOwnerEn = formatOpenActionsChecklistPlainText(sampleRows, {
      groupBy: 'owner',
      locale: 'en',
      members: MEMBERS,
    });
    expect(byOwnerEn).toBe(
      [
        'Anh Nam',
        '- [ ] Gửi báo giá gói kế toán (OVERDUE | Due: 2026-12-14 | Họp giao ban tuần)',
        '- [ ] Gửi lại biên bản đã duyệt (Due: 2026-12-20 | Họp giao ban tuần)',
        '',
        'Unassigned',
        '- [ ] Rà soát điều khoản thanh toán (Họp khách Á Châu)',
      ].join('\n'),
    );
    expect(byOwnerEn).not.toContain('\u2014');
    expect(formatOpenActionsChecklistPlainText([], { groupBy: 'none', locale: 'vi' })).toBe('');
  });

  it('formats Weekly Digest deterministic facts and gates Vy recap strictly on non-stale freshness', () => {
    const facts = makeDigestFacts();
    const lines = digestLines(facts);
    const validKey = factsKeyOf(lines.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`));

    const factsOnlyVi = formatWeeklyDigestPlainText(facts, { locale: 'vi', members: MEMBERS });
    expect(factsOnlyVi).toContain('Tuần này trong các cuộc họp của bạn (7 ngày gần đây)');
    expect(factsOnlyVi).toContain('1. Họp giao ban tuần (15/12/2026)');
    expect(factsOnlyVi).toContain('- [1] Đã chốt: Chốt chiết khấu 5% cho hợp đồng năm');
    expect(factsOnlyVi).toContain('- [2] Còn dở: Gửi báo giá (Anh Nam | Đang làm | Hạn: 18/12/2026)');
    expect(factsOnlyVi).toContain('- [3] Còn dở: Kiểm tra chứng từ (Chưa giao)');
    expect(factsOnlyVi).toContain('2. Họp khách Á Châu (14/12/2026)');
    expect(factsOnlyVi).toContain('- [4] Đã chốt: Hẹn ký hợp đồng vào tuần tới');
    expect(factsOnlyVi).not.toContain('Vy tóm tắt');
    expect(factsOnlyVi).not.toContain(USER_NAM);
    expect(factsOnlyVi).not.toContain('\u2014');

    const freshVy: DigestAnswer = {
      state: 'written',
      errorCode: null,
      sentences: [{ text: 'Tuần này đã chốt chiết khấu 5% và còn 2 việc mở.', facts: [1, 2, 3] }],
      dropped: 0,
      lines: lines.length,
      factsKey: validKey,
    };
    expect(isDigestAnswerStale(freshVy, lines.length, validKey)).toBe(false);
    const withVyEn = formatWeeklyDigestPlainText(facts, {
      locale: 'en',
      members: MEMBERS,
      vyAnswer: freshVy,
      vyAnswerDays: 7,
    });
    expect(withVyEn).toContain('This week in your meetings (Last 7 days)');
    expect(withVyEn).toContain('Vy summary (draft):');
    expect(withVyEn).toContain('- Tuần này đã chốt chiết khấu 5% và còn 2 việc mở. (Based on: 1, 2, 3)');

    // Stale factsKey, stale line count, mismatched window, or non-written states must NEVER be copied.
    expect(isDigestAnswerStale({ ...freshVy, factsKey: '0000000000000000' }, lines.length, validKey)).toBe(true);
    expect(isDigestAnswerStale({ ...freshVy, lines: lines.length + 1 }, lines.length, validKey)).toBe(true);
    expect(
      formatWeeklyDigestPlainText(facts, {
        locale: 'vi',
        members: MEMBERS,
        vyAnswer: { ...freshVy, factsKey: '0000000000000000' },
        vyAnswerDays: 7,
      }),
    ).not.toContain('Vy tóm tắt');
    expect(
      formatWeeklyDigestPlainText(facts, {
        locale: 'vi',
        members: MEMBERS,
        vyAnswer: { ...freshVy, lines: lines.length + 1 },
        vyAnswerDays: 7,
      }),
    ).not.toContain('Vy tóm tắt');
    expect(
      formatWeeklyDigestPlainText(facts, {
        locale: 'vi',
        members: MEMBERS,
        vyAnswer: freshVy,
        vyAnswerDays: 14,
      }),
    ).not.toContain('Vy tóm tắt');
    expect(
      formatWeeklyDigestPlainText(facts, {
        locale: 'vi',
        members: MEMBERS,
        vyAnswer: { ...freshVy, state: 'failed', errorCode: 'DIGEST_TIMEOUT', sentences: [] },
        vyAnswerDays: 7,
      }),
    ).not.toContain('Vy tóm tắt');
    expect(formatWeeklyDigestPlainText({ days: 7, meetings: [], cut: false, empty: true })).toBe('');
  });

  it('copyPlainText handles success, empty input, missing clipboard, and rejection cleanly', async () => {
    const written: string[] = [];
    expect(
      await copyPlainText('hello', {
        writeText: async (text) => {
          written.push(text);
        },
      }),
    ).toBe(true);
    expect(written).toEqual(['hello']);
    expect(await copyPlainText('', { writeText: async () => undefined })).toBe(false);
    expect(await copyPlainText('hello', undefined)).toBe(false);
    expect(
      await copyPlainText('hello', {
        writeText: async () => {
          throw new Error('denied');
        },
      }),
    ).toBe(false);
  });
});

describe('MeetingOpenActions quick-triage chips, URL sync, org reset, and checklist copy DOM (#9694)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    mockState.client.clear();
    mockState.openCalls = [];
    mockState.aiMeter = { aiOn: false, state: 'none', percent: null, scope: null, resetAt: '2026-12-31T00:00:00.000Z' };
    mockState.openResponse = {
      rows: [
        makeRow({ id: ITEM_1, title: 'Gửi báo giá', whoUserId: USER_NAM, overdue: true }),
        makeRow({
          id: ITEM_2,
          meetingId: MEETING_2,
          meetingTitle: 'Họp khách Á Châu',
          heldAt: '2026-12-16T02:00:00.000Z',
          title: 'Rà soát hợp đồng',
          whoUserId: null,
          who: '',
          assigneeSeat: null,
          whenDate: null,
          when: '',
          overdue: false,
          assigned: false,
          taskStatus: null,
        }),
      ],
      hasMore: false,
      totalOpen: 2,
      overdueCount: 1,
      partyOptions: [{ id: PARTY_A, name: 'Công ty Hoa Sen' }],
      dealOptions: [{ id: DEAL_A, name: 'Gói kế toán năm' }],
      projectOptions: [{ id: PROJECT_A, name: 'Triển khai Q4' }],
    };
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('toggles quick-triage chips, syncs URL with debounce/blur flush, resets filters, and copies grouped checklist', async () => {
    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const loc = { pathname: '/org-a/meetings', search: '?meetingsTab=actions&tool=digest&mine=1', hash: '#tab' };
    const replaceCalls: string[] = [];
    const copiedTexts: string[] = [];
    let shouldFailCopy = false;

    (globalThis as unknown as { location: typeof loc }).location = loc;
    (globalThis as unknown as { history: { state: unknown; replaceState: (_s: unknown, _t: string, u: string) => void } }).history = {
      state: { idx: 1 },
      replaceState: (_s, _t, u) => {
        replaceCalls.push(u);
        const q = u.indexOf('?');
        const h = u.indexOf('#');
        loc.search = q >= 0 ? u.slice(q, h >= 0 ? h : undefined) : '';
      },
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            if (shouldFailCopy) throw new Error('clipboard blocked');
            copiedTexts.push(text);
          },
        },
      },
    });

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={mockState.client}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingOpenActions slug="org-a" />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushMicrotasks();

      const mineBtn = container.querySelector('[data-testid="open-actions-preset-mine"]');
      const unassignedBtn = container.querySelector('[data-testid="open-actions-preset-unassigned"]');
      const overdueBtn = container.querySelector('[data-testid="open-actions-preset-overdue"]');
      const copyBtn = container.querySelector('[data-testid="open-actions-copy-checklist"]');
      const copyStatus = container.querySelector('[data-testid="open-actions-copy-status"]');

      expect(mineBtn?.getAttribute('aria-pressed')).toBe('false');
      expect(unassignedBtn?.getAttribute('aria-pressed')).toBe('false');
      expect(overdueBtn?.getAttribute('aria-pressed')).toBe('false');
      expect(mineBtn?.className).toContain('max-md:min-h-11');
      expect(unassignedBtn?.className).toContain('max-md:min-h-11');
      expect(overdueBtn?.className).toContain('max-md:min-h-11');
      expect(copyBtn?.className).toContain('max-md:min-h-11');
      expect(mineBtn?.className).not.toContain('bg-primary');
      expect(copyBtn?.className).not.toContain('bg-primary');
      expect(copyStatus?.getAttribute('aria-live')).toBe('polite');
      expect(container.querySelector('[data-testid="open-actions-clear"]')).toBeNull();
      expect(replaceCalls).toEqual([]);

      // Toggle "Của tôi" and "Quá hạn" chips -> updates query and URL while preserving unrelated params.
      await act(async () => {
        if (mineBtn) clickNode(mineBtn);
        if (overdueBtn) clickNode(overdueBtn);
      });
      await flushMicrotasks();
      expect(mineBtn?.getAttribute('aria-pressed')).toBe('true');
      expect(overdueBtn?.getAttribute('aria-pressed')).toBe('true');
      expect(loc.search).toContain('meetingsTab=actions');
      expect(loc.search).toContain('tool=digest');
      expect(loc.search).toContain('mine=1');
      expect(loc.search).toContain('oaOwner=mine');
      expect(loc.search).toContain('oaOverdue=1');
      expect(mockState.openCalls.at(-1)).toMatchObject({ ownerScope: 'mine', overdueOnly: true });

      // Toggle "Chưa giao" switches ownerScope cleanly.
      await act(async () => {
        if (unassignedBtn) clickNode(unassignedBtn);
      });
      await flushMicrotasks();
      expect(mineBtn?.getAttribute('aria-pressed')).toBe('false');
      expect(unassignedBtn?.getAttribute('aria-pressed')).toBe('true');
      expect(loc.search).toContain('oaOwner=unassigned');

      // Group by meeting syncs oaGroup=meeting and copy checklist respects grouping.
      const groupSelect = container.querySelector('[data-testid="open-actions-group-select"]');
      await act(async () => {
        if (groupSelect) setSelectValue(groupSelect, 'meeting');
      });
      await flushMicrotasks();
      expect(loc.search).toContain('oaGroup=meeting');

      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
      });
      await flushMicrotasks();
      expect(copiedTexts).toHaveLength(1);
      expect(copiedTexts[0]).toContain('Họp giao ban tuần (15/12/2026)');
      expect(copiedTexts[0]).toContain('- [ ] Gửi báo giá (QUÁ HẠN | Hạn: 14/12/2026 | Anh Nam)');
      expect(copiedTexts[0]).toContain('Họp khách Á Châu (16/12/2026)');
      expect(copyStatus?.textContent).toBe('Đã sao chép 2 việc mở vào bộ nhớ tạm.');

      // Reset clears filters & oa* filter params while keeping unrelated params and grouping.
      const clearBtn = container.querySelector('[data-testid="open-actions-clear"]');
      expect(clearBtn).not.toBeNull();
      await act(async () => {
        if (clearBtn) clickNode(clearBtn);
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="open-actions-clear"]')).toBeNull();
      expect(loc.search).not.toContain('oaOwner=');
      expect(loc.search).not.toContain('oaOverdue=');
      expect(loc.search).toContain('meetingsTab=actions');
      expect(loc.search).toContain('mine=1');
      expect(loc.search).toContain('oaGroup=meeting');

      // Typing in search debounces URL sync and flushes immediately on blur (syncing filters.q, Reset, and oaQ).
      const searchInput = container.querySelector('[data-testid="open-actions-search-input"]');
      const beforeSearchCalls = replaceCalls.length;
      await act(async () => {
        if (searchInput) typeInput(searchInput, 'hợp đồng');
      });
      expect(replaceCalls.length).toBe(beforeSearchCalls);
      await act(async () => {
        searchInput?.dispatchEvent({ type: 'focusout', bubbles: true, cancelable: false });
      });
      await flushMicrotasks();
      expect(loc.search).toContain('oaQ=');
      expect(loc.search).toContain('tool=digest');
      expect(container.querySelector('[data-testid="open-actions-clear"]')).not.toBeNull();
      expect(mockState.openCalls.at(-1)).toMatchObject({ q: 'hợp đồng' });

      // Graceful failure handling when clipboard write rejects.
      shouldFailCopy = true;
      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
      });
      await flushMicrotasks();
      expect(copyStatus?.textContent).toBe(viMessages.meetings.openActions.copyChecklistFailed);
    } finally {
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
      if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  it('restores filters/grouping from URL on mount, responds to popstate, and synchronously clears org-scoped entity filters on org switch', async () => {
    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const loc = {
      pathname: '/org-a/meetings',
      search: `?meetingsTab=actions&oaOwner=mine&oaOverdue=1&oaGroup=owner&oaParty=${PARTY_A}&oaDeal=${DEAL_A}&oaProject=${PROJECT_A}&oaQ=b%C3%A1o+gi%C3%A1`,
      hash: '',
    };
    const popListeners = new Set<() => void>();
    const origAdd = globalThis.addEventListener;
    globalThis.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === 'popstate' && typeof fn === 'function') popListeners.add(fn as () => void);
      origAdd.call(globalThis, type, fn, options);
    }) as typeof globalThis.addEventListener;

    (globalThis as unknown as { location: typeof loc }).location = loc;
    (globalThis as unknown as { history: { state: unknown; replaceState: (_s: unknown, _t: string, u: string) => void } }).history = {
      state: null,
      replaceState: (_s, _t, u) => {
        const q = u.indexOf('?');
        loc.search = q >= 0 ? u.slice(q) : '';
      },
    };

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      let currentSlug = 'org-a';
      const renderTree = () => (
        <QueryClientProvider client={mockState.client}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingOpenActions slug={currentSlug} />
          </IntlProvider>
        </QueryClientProvider>
      );

      await act(async () => {
        root.render(renderTree());
      });
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="open-actions-preset-mine"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('[data-testid="open-actions-preset-overdue"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('[data-testid="open-actions-grouped-owner"]')).not.toBeNull();
      expect((container.querySelector('[data-testid="open-actions-search-input"]') as FakeDomNode | null)?.value).toBe('báo giá');
      expect(container.querySelector('[data-testid="open-actions-copy-checklist"]')?.textContent).toBe(
        en.meetings.openActions.copyChecklist,
      );
      expect(mockState.openCalls.some((c) => c.partyId === PARTY_A && c.dealId === DEAL_A && c.projectId === PROJECT_A)).toBe(true);

      // Switch org from org-a to org-b: entity filters clear synchronously before querying org-b and strip from URL.
      mockState.openCalls = [];
      currentSlug = 'org-b';
      loc.pathname = '/org-b/meetings';
      await act(async () => {
        root.render(renderTree());
      });
      await flushMicrotasks();

      expect(loc.search).not.toContain('oaParty=');
      expect(loc.search).not.toContain('oaDeal=');
      expect(loc.search).not.toContain('oaProject=');
      expect(loc.search).toContain('oaOwner=mine');
      expect(loc.search).toContain('oaOverdue=1');
      expect(loc.search).toContain('oaGroup=owner');
      expect(
        mockState.openCalls.every((c) => c.partyId === undefined && c.dealId === undefined && c.projectId === undefined),
      ).toBe(true);

      // popstate restores new URL state cleanly.
      loc.search = '?meetingsTab=actions&oaOwner=unassigned&oaGroup=meeting';
      await act(async () => {
        for (const fn of popListeners) fn();
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="open-actions-preset-mine"]')?.getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('[data-testid="open-actions-preset-unassigned"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('[data-testid="open-actions-preset-overdue"]')?.getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('[data-testid="open-actions-grouped-meeting"]')).not.toBeNull();
    } finally {
      globalThis.addEventListener = origAdd;
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});

describe('MeetingDigest 1-click Weekly Digest copy DOM & non-stale Vy gating (#9694)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    mockState.client.clear();
    mockState.digestFactsByDays.clear();
    mockState.digestRecapCalls = [];
    mockState.digestRecapAnswer = null;
    mockState.digestRecapHandler = null;
    mockState.digestStatus = { enabled: false, reason: 'off', estimate: null };
    mockState.aiMeter = { aiOn: false, state: 'none', percent: null, scope: null, resetAt: '2026-12-31T00:00:00.000Z' };
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('copies deterministic facts with AI off, includes fresh Vy recap when non-stale, excludes stale Vy text, and handles failure', async () => {
    const body = domHarness.installScopedDom();
    const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const copiedTexts: string[] = [];
    let shouldFailCopy = false;

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            if (shouldFailCopy) throw new Error('clipboard denied');
            copiedTexts.push(text);
          },
        },
      },
    });

    const facts7 = makeDigestFacts({ days: 7 });
    const lines7 = digestLines(facts7);
    const key7 = factsKeyOf(lines7.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`));
    const facts14 = makeDigestFacts({
      days: 14,
      meetings: [
        {
          meetingId: MEETING_2,
          title: 'Họp tổng kết 14 ngày',
          startedAt: '2026-12-10T02:00:00.000Z',
          decisions: ['Duyệt kế hoạch tháng 1'],
          items: [],
        },
      ],
    });
    mockState.digestFactsByDays.set(7, facts7);
    mockState.digestFactsByDays.set(14, facts14);

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      // 1. AI off: digest-vy absent, digest-copy works deterministically.
      await act(async () => {
        root.render(
          <QueryClientProvider client={mockState.client}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingDigest slug="org-a" />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushMicrotasks();

      expect(container.querySelector('[data-testid="digest-vy"]')).toBeNull();
      const copyBtn = container.querySelector('[data-testid="digest-copy"]');
      const copyStatus = container.querySelector('[data-testid="digest-copy-status"]');
      expect(copyBtn?.textContent).toBe(viMessages.meetings.digest.copyDigest);
      expect(copyBtn?.className).toContain('max-md:min-h-11');
      expect(copyBtn?.className).not.toContain('bg-primary');
      expect(copyStatus?.getAttribute('aria-live')).toBe('polite');

      await act(async () => {
        if (copyBtn) clickNode(copyBtn);
      });
      await flushMicrotasks();
      expect(copiedTexts).toHaveLength(1);
      expect(copiedTexts[0]).toContain('Tuần này trong các cuộc họp của bạn (7 ngày gần đây)');
      expect(copiedTexts[0]).toContain('- [1] Đã chốt: Chốt chiết khấu 5% cho hợp đồng năm');
      expect(copiedTexts[0]).not.toContain('Vy tóm tắt');
      expect(copyStatus?.textContent).toBe('Đã sao chép bản tóm tắt 7 ngày gần đây vào bộ nhớ tạm.');

      // 2. AI on: fresh non-stale Vy recap is included on copy.
      mockState.aiMeter = { aiOn: true, state: 'ok', percent: 15, scope: null, resetAt: '2026-12-31T00:00:00.000Z' };
      mockState.digestStatus = { enabled: true, reason: null, estimate: null };
      mockState.digestRecapAnswer = {
        state: 'written',
        errorCode: null,
        sentences: [{ text: 'Đã chốt chiết khấu 5% trong cuộc họp giao ban.', facts: [1] }],
        dropped: 0,
        lines: lines7.length,
        factsKey: key7,
      };
      mockState.client.clear();
      await act(async () => {
        root.render(
          <QueryClientProvider client={mockState.client}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingDigest slug="org-a" />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushMicrotasks();

      const recapBtn = container.querySelector('[data-testid="digest-recap"]');
      expect(recapBtn).not.toBeNull();
      await act(async () => {
        if (recapBtn) clickNode(recapBtn);
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="digest-answer"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="digest-stale"]')).toBeNull();

      await act(async () => {
        const btn = container.querySelector('[data-testid="digest-copy"]');
        if (btn) clickNode(btn);
      });
      await flushMicrotasks();
      expect(copiedTexts).toHaveLength(2);
      expect(copiedTexts[1]).toContain('Vy tóm tắt (bản nháp):');
      expect(copiedTexts[1]).toContain('- Đã chốt chiết khấu 5% trong cuộc họp giao ban. (Căn cứ: 1)');

      // 3. Stale Vy recap (mismatched factsKey): stale warning shows AND copy excludes stale Vy text.
      mockState.digestRecapAnswer = {
        state: 'written',
        errorCode: null,
        sentences: [{ text: 'Câu cũ đã lỗi thời.', facts: [1] }],
        dropped: 0,
        lines: lines7.length,
        factsKey: 'deadbeefdeadbeef',
      };
      await act(async () => {
        const btn = container.querySelector('[data-testid="digest-recap"]');
        if (btn) clickNode(btn);
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="digest-stale"]')).not.toBeNull();

      await act(async () => {
        const btn = container.querySelector('[data-testid="digest-copy"]');
        if (btn) clickNode(btn);
      });
      await flushMicrotasks();
      expect(copiedTexts).toHaveLength(3);
      expect(copiedTexts[2]).not.toContain('Câu cũ đã lỗi thời.');
      expect(copiedTexts[2]).not.toContain('Vy tóm tắt');

      // 4. Switching window clears Vy recap and copies the newly loaded 14-day facts.
      const windowSelect = container.querySelector('[data-testid="digest-window"]');
      await act(async () => {
        if (windowSelect) setSelectValue(windowSelect, '14');
      });
      await flushMicrotasks();
      await act(async () => {
        const btn = container.querySelector('[data-testid="digest-copy"]');
        if (btn) clickNode(btn);
      });
      await flushMicrotasks();
      expect(copiedTexts).toHaveLength(4);
      expect(copiedTexts[3]).toContain('14 ngày gần đây');
      expect(copiedTexts[3]).toContain('Duyệt kế hoạch tháng 1');
      expect(copiedTexts[3]).not.toContain('Vy tóm tắt');

      // 5. Clipboard failure reports accessible error message.
      shouldFailCopy = true;
      await act(async () => {
        const btn = container.querySelector('[data-testid="digest-copy"]');
        if (btn) clickNode(btn);
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="digest-copy-status"]')?.textContent).toBe(
        viMessages.meetings.digest.copyDigestFailed,
      );

      // 6. Switching org clears Vy recap & copy status immediately so cross-org drafts never leak.
      shouldFailCopy = false;
      await act(async () => {
        root.render(
          <QueryClientProvider client={mockState.client}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingDigest slug="org-b" />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="digest-copy-status"]')?.textContent).toBe('');

      // 7. In-flight Vy recap race across 7 -> 14 -> 7 window switch never copies an unrendered AI draft.
      let resolvePendingRecap: ((answer: DigestAnswer) => void) | null = null;
      mockState.digestRecapHandler = () =>
        new Promise<DigestAnswer>((resolve) => {
          resolvePendingRecap = resolve;
        });
      const winSelect2 = container.querySelector('[data-testid="digest-window"]');
      await act(async () => {
        if (winSelect2) setSelectValue(winSelect2, '7');
      });
      await flushMicrotasks();
      const recapBtnRace = container.querySelector('[data-testid="digest-recap"]');
      await act(async () => {
        if (recapBtnRace) clickNode(recapBtnRace);
      });
      await act(async () => {
        if (winSelect2) setSelectValue(winSelect2, '14');
      });
      await act(async () => {
        if (winSelect2) setSelectValue(winSelect2, '7');
      });
      await flushMicrotasks();
      expect(resolvePendingRecap).not.toBeNull();
      await act(async () => {
        resolvePendingRecap?.({
          state: 'written',
          errorCode: null,
          sentences: [{ text: 'Bản nháp trễ không hiển thị.', facts: [1] }],
          dropped: 0,
          lines: lines7.length,
          factsKey: key7,
        });
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="digest-answer"]')).toBeNull();
      await act(async () => {
        const btn = container.querySelector('[data-testid="digest-copy"]');
        if (btn) clickNode(btn);
      });
      await flushMicrotasks();
      expect(copiedTexts.at(-1)).not.toContain('Bản nháp trễ không hiển thị.');
      expect(copiedTexts.at(-1)).not.toContain('Vy tóm tắt');

      // 8. English locale parity check (both active copied state and cleared state after org switch) & i18n key parity check.
      await act(async () => {
        root.render(
          <QueryClientProvider client={mockState.client}>
            <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingDigest slug="org-b" />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="digest-copy"]')?.textContent).toBe(en.meetings.digest.copiedDigest);
      await act(async () => {
        root.render(
          <QueryClientProvider client={mockState.client}>
            <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingDigest slug="org-c" />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="digest-copy"]')?.textContent).toBe(en.meetings.digest.copyDigest);
      expect(Object.keys(viMessages.meetings.openActions.presets).sort()).toEqual(
        Object.keys(en.meetings.openActions.presets).sort(),
      );
      expect(Object.keys(viMessages.meetings.digest).sort()).toEqual(Object.keys(en.meetings.digest).sort());

      // Unmount while copy confirmation timer is pending cleans up cleanly.
      await act(async () => {
        root.unmount();
      });
      domHarness.setMountedRoot(null);
    } finally {
      if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });
});
