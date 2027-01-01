// SPDX-License-Identifier: AGPL-3.0-only
// The bell's screen after #3592 (NT-1, NT-2) and Clarify-style 2-column master-detail (#4927), rendered on the server with
// the API's answers seeded in the cache: it holds the filter bar, list, "Mark all as read" and a link to preferences;
// a run of the same kind is one row with a count; desktop (>= lg) shows an inline detail pane while mobile (< lg) opens a Sheet.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { hasBlockingOverlayForPeek, isPeekNavInputTarget } from '../src/lib/list-peek-nav.ts';
import {
  notificationFeedStepFromKey,
  notificationKinds,
  parseNotificationsSearch,
  restoreNotificationRowFocus,
} from '../src/lib/notifications.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'finance'] as string[],
  search: {} as Record<string, unknown>,
  desktop: false,
  navigated: [] as Array<{ search?: unknown; replace?: boolean; resetScroll?: boolean }>,
  onNavigate: null as ((opts: { search?: unknown; replace?: boolean; resetScroll?: boolean }) => void) | null,
  readCalls: [] as Array<{ ids?: string[]; all?: boolean }>,
  readImpl: null as ((input: { ids?: string[]; all?: boolean }) => Promise<{ read: number }>) | null,
  listData: null as { items: unknown[]; unread: number; unreadWork: number; muted: string[] } | null,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'hoa-mai' }),
    useSearch: () => state.search,
    useNavigate: () => (opts: { search?: unknown; replace?: boolean; resetScroll?: boolean }) => {
      state.navigated.push(opts);
      state.onNavigate?.(opts);
    },
    Link: ({
      children,
      to,
      params,
      search,
      hash,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      hash?: string;
      className?: string;
      [k: string]: unknown;
    }) => {
      const base = to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '');
      const entries = search ? Object.entries(search).filter(([, v]) => v !== undefined && v !== '') : [];
      const query = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : '';
      return createElement('a', { href: `${base}${query}${hash ? `#${hash}` : ''}`, className, ...rest }, children);
    },
  };
});
vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/media.ts')>();
  return {
    ...actual,
    useMediaQuery: (query: string) => (query === '(min-width: 64rem)' ? state.desktop : actual.useMediaQuery(query)),
  };
});
vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? h('div', { 'data-slot': 'sheet' }, children) : null),
    SheetContent: ({
      children,
      closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel: string;
      [k: string]: unknown;
    }) => h('section', { role: 'dialog', 'data-slot': 'sheet-content', 'data-close-label': closeLabel, ...rest }, children),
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
vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({ ...(await importOriginal<object>()), installedModules: () => state.modules }));
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: state.modules, mailEnabled: true }) }));
vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => {
            const queryKey = options?.input === undefined ? path : [...path, options.input];
            return {
              queryKey,
              queryFn: () => {
                if (state.listData && path.join('.') === 'notifications.list') {
                  return Promise.resolve(state.listData);
                }
                const cached = state.qc.getQueryData(queryKey);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      notifications: {
        read: (input: { ids?: string[]; all?: boolean }) => {
          state.readCalls.push(input);
          if (state.readImpl) return state.readImpl(input);
          return Promise.resolve({ read: 1 });
        },
      },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
  };
});

const { NotificationsPage } = await import('../src/routes/notifications.tsx');
const { NotificationPreferences } = await import('../src/routes/settings/notifications-card.tsx');

type Item = { id: string; kind: string; subjectType?: string | null; subjectId: string | null; legalEntityId?: string; detail: Record<string, string>; tainted?: boolean; read: boolean; createdAt: string };
const approvals = (count: number, read = false): Item[] =>
  Array.from({ length: count }, (_v, i) => ({ id: `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`, kind: 'kernel.approval_waiting', subjectId: `00000000-0000-4000-9000-0000000000${String(i).padStart(2, '0')}`, detail: { title: `HĐ C26TFA-${1185 + i}` }, read, createdAt: '2026-11-18T08:00:00.000Z' }));
const bank = (n: number): Item => ({ id: `00000000-0000-4000-a000-00000000000${n}`, kind: 'finance.bank_attention', subjectId: null, detail: { bankAccount: '1121', lines: '3' }, read: false, createdAt: '2026-11-18T07:00:00.000Z' });

function render(node: ReactNode, seed: { items?: Item[]; muted?: string[]; unread?: number; members?: Array<{ userId: string; displayName: string | null; email: string }> }, locale: 'en' | 'vi' = 'en'): string {
  state.qc.clear();
  state.qc.setQueryData(['notifications', 'list', {}], {
    items: seed.items ?? [],
    unread: seed.unread ?? (seed.items ?? []).filter((n) => !n.read).length,
    unreadWork: 0,
    muted: seed.muted ?? [],
  });
  state.qc.setQueryData(['today', 'mail', 'get'], { enabled: false });
  // The org's members, which a notice that keeps a user id is named from.
  if (seed.members) state.qc.setQueryData(['org', 'get'], { members: seed.members });
  vi.stubGlobal('window', { location: { search: '' } });
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}
const page = (seed: Parameters<typeof render>[1], locale: 'en' | 'vi' = 'en') => render(<NotificationsPage />, seed, locale);

beforeEach(() => {
  state.modules = ['kernel', 'finance'];
  state.search = {};
  state.desktop = false;
  state.navigated = [];
  state.onNavigate = null;
  state.readCalls = [];
  state.readImpl = null;
  state.listData = null;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the Engage reads notice (#4069)', () => {
  const notice = (grants: string, read = false): Item => ({ id: '00000000-0000-4000-b000-000000000001', kind: 'kernel.mcp_engage_reads', subjectId: null, detail: { grants }, read, createdAt: '2026-11-21T08:00:00.000Z' });
  it('names what a connected AI app can now read, in Vietnamese, and where to disconnect it', () => {
    const company = page({ items: [notice('company')] }, 'vi');
    for (const word of ['Hộp thư Engage', 'tin nhắn riêng và email', 'lịch hẹn', 'quảng cáo', 'Kết nối AI', 'ngắt kết nối']) expect(company, word).toContain(word);
    // A member's own connection reads what the member reads, and no bookings or ads.
    const member = page({ items: [notice('member')] }, 'vi');
    expect(member).toContain('những gì bạn đọc được trong Hộp thư Engage');
    expect(member).not.toContain('lịch hẹn');
    const both = page({ items: [notice('both')] }, 'vi');
    expect(both).toContain('Kết nối của công ty còn đọc lịch hẹn');
  });
  it('is shown in English too, and is not a kind a member can turn off in the settings', () => {
    expect(page({ items: [notice('company')] })).toContain('also reads the Engage Inbox');
    expect(notificationKinds(['finance', 'ads'])).not.toContain('kernel.mcp_engage_reads');
  });
});

describe('the receiving account number notice (#6816)', () => {
  const MEMBER = '00000000-0000-4000-d000-000000000001';
  const members = [{ userId: MEMBER, displayName: 'Nguyễn Văn An', email: 'an@example.test' }];
  const notice = (detail: Record<string, string>): Item => ({ id: '00000000-0000-4000-c000-000000000001', kind: 'finance.bank_number_changed', subjectId: null, detail, read: false, createdAt: '2026-12-06T08:00:00.000Z' });
  const added = { bankAccount: '1121', last4: '1234', change: 'new', by: MEMBER };

  it('names who recorded the number, the chart account and the last four digits, in Vietnamese and in English, and where to look', () => {
    const vi = page({ items: [notice(added)], members }, 'vi');
    expect(vi).toContain('Nguyễn Văn An vừa ghi số tài khoản nhận tiền mới ••••1234 vào tài khoản 1121');
    expect(vi).toContain('Cài đặt &gt; Kết nối');
    const en = page({ items: [notice(added)], members }, 'en');
    expect(en).toContain('Nguyễn Văn An recorded a new receiving account number ending 1234 on account 1121');
    expect(en).toContain('Settings &gt; Connections');
  });

  it('says it when only the bank of a number was replaced', () => {
    const replaced = { ...added, change: 'bank' };
    expect(page({ items: [notice(replaced)], members }, 'vi')).toContain('vừa đổi ngân hàng của số tài khoản nhận tiền ••••1234 (tài khoản 1121)');
    expect(page({ items: [notice(replaced)], members }, 'en')).toContain('changed the bank of the receiving account number ending 1234 (account 1121)');
  });

  it('says "a member" for someone who is no longer in the org, or when the notice names nobody, and never copies a name from the notice', () => {
    expect(page({ items: [notice(added)], members: [] }, 'en')).toContain('A member recorded a new receiving account number ending 1234');
    expect(page({ items: [notice(added)], members: [] }, 'vi')).toContain('Một thành viên vừa ghi số tài khoản nhận tiền mới ••••1234');
    const { by: _by, ...nobody } = added;
    expect(page({ items: [notice(nobody)], members }, 'en')).toContain('A member recorded a new receiving account number ending 1234');
  });

  it('shows four digits at most: a longer string in the notice is not printed', () => {
    const html = page({ items: [notice({ ...added, last4: '0123456789' })], members }, 'en');
    expect(html).not.toContain('0123456789');
    expect(html).not.toContain('••••0123');
  });

  it('is a security notice no member can turn off: it is known to the app and absent from the settings list', () => {
    expect(notificationKinds(['kernel', 'finance'])).not.toContain('finance.bank_number_changed');
    expect(render(<NotificationPreferences />, {}, 'en')).not.toContain(catalog('en').notifications.kinds.finance_bank_number_changed);
  });
});

describe('the list screen holds the list and "Mark all as read" only', () => {
  it('shows no preference and no daily-brief card under the list, in either language', () => {
    for (const locale of ['en', 'vi'] as const) {
      const messages = catalog(locale).notifications;
      const html = page({ items: approvals(2) }, locale);
      expect(html, locale).not.toContain('role="checkbox"');
      expect(html, locale).not.toContain(messages.settings);
      expect(html, locale).not.toContain(messages.todayMail.title);
      expect(html, locale).toContain(messages.readAll);
    }
  });

  it('links to the preferences, the Settings tab of the member\'s own notifications', () => {
    expect(page({ items: [] })).toContain('href="/hoa-mai/settings/notifications#notification-settings"');
    expect(page({ items: [] })).toContain(catalog('en').notifications.settingsLink);
    expect(page({ items: [] }, 'vi')).toContain('Cài đặt thông báo');
  });

  it('keeps the link and the empty state when there is nothing to list', () => {
    const html = page({ items: [] });
    expect(html).toContain(catalog('en').notifications.empty);
    expect(html).toContain('notification-settings');
  });

  it('has one name: the screen is titled as the rail names it', () => {
    for (const locale of ['en', 'vi'] as const) {
      const messages = catalog(locale);
      expect(messages.notifications.title).toBe(messages.nav.notifications);
      expect(page({ items: [] }, locale)).toContain(`>${messages.nav.notifications}</h1>`);
    }
    expect(catalog('vi').notifications.title).toBe('Thông báo');
  });
});

describe('a run of the same kind is one row', () => {
  it('shows seven pending proposals as one grouped row, not seven', () => {
    const html = page({ items: approvals(7) });
    expect(html.match(/data-testid="notification-group"/g)).toHaveLength(1);
    expect(html).toContain('7 proposals wait for your approval');
    expect(html).not.toContain('C26TFA-1185');
    expect(html).toContain(catalog('en').notifications.groupOpen);
    expect(html).toContain('(Unread)');
  });

  it('says it in Vietnamese with the count', () => {
    expect(page({ items: approvals(7) }, 'vi')).toContain('7 đề xuất chờ bạn duyệt');
  });

  it('keeps a row per event for a single notice and for kinds that name different things', () => {
    const one = page({ items: approvals(1) });
    expect(one).not.toContain('notification-group');
    expect(one).toContain('Waiting for your approval: HĐ C26TFA-1185');
    const mixed = page({ items: [bank(1), bank(2), ...approvals(3)] });
    expect(mixed.match(/data-testid="notification-group"/g)).toHaveLength(1);
    // Two bank notices between nothing and the proposals stay two rows of their own: different events are not merged.
    expect(mixed.match(/The statement of account 1121 has 3 lines to look at/g)).toHaveLength(2);
  });

  it('says in the bank notice how many lines are references that came back with other figures, in English and Vietnamese (#2197)', () => {
    const conflict = (n: number, conflicts: string): Item => ({ ...bank(n), detail: { bankAccount: '1121', lines: '3', conflicts } });
    const en = page({ items: [conflict(1, '1')] });
    expect(en).toContain('The statement of account 1121 has 3 lines to look at, 1 of them has a reference that is already there with another date or amount');
    expect(page({ items: [conflict(1, '2')] })).toContain('2 of them have a reference that is already there with another date or amount');
    const vi = page({ items: [conflict(1, '2')] }, 'vi');
    expect(vi).toContain('Sao kê tài khoản 1121 có 3 dòng cần xem lại, trong đó 2 dòng có mã tham chiếu đã có nhưng khác ngày hoặc số tiền');
    // With no conflict the text is the plain one, as before.
    expect(page({ items: [bank(1)] })).toContain('The statement of account 1121 has 3 lines to look at');
    expect(page({ items: [bank(1)] })).not.toContain('of them');
  });

  it('counts what still waits: decided proposals (read) stay plain rows and are not in the count', () => {
    const html = page({ items: [...approvals(3), ...approvals(4, true).map((n, i) => ({ ...n, id: `00000000-0000-4000-b000-00000000000${i}` }))] });
    expect(html).toContain('3 proposals wait for your approval');
    expect(html).not.toContain('7 proposals');
    expect(html.match(/Waiting for your approval: /g)).toHaveLength(4);
  });

  it('counts files, not notices: one file that failed twice is one file', () => {
    const twice = ['a', 'b'].map((n) => ({ id: `00000000-0000-4000-c000-00000000000${n === 'a' ? 1 : 2}`, kind: 'kernel.file_unreadable', subjectId: '00000000-0000-4000-d000-000000000001', detail: { filename: 'hd.pdf' }, read: false, createdAt: '2026-11-18T08:00:00.000Z' }));
    expect(page({ items: twice })).toContain('1 file could not be read');
  });

  it('shows no group for read notices', () => {
    const html = page({ items: approvals(3, true) });
    expect(html).not.toContain('notification-group');
    expect(html.match(/Waiting for your approval: /g)).toHaveLength(3);
  });

  it('reads "30+" where the list is full and the group runs to its end', () => {
    expect(page({ items: approvals(30) })).toContain('30+ proposals wait for your approval');
    expect(page({ items: approvals(29) })).toContain('29 proposals wait for your approval');
    expect(page({ items: approvals(30) }, 'vi')).toContain('30+ đề xuất chờ bạn duyệt');
  });
});

describe('the notifications tab of Settings', () => {
  it('lists the kinds of the installed apps, each switched on unless the member muted it, with the daily brief card after it', () => {
    const html = render(<NotificationPreferences />, { muted: ['kernel.task_assigned'] });
    const kinds = notificationKinds(state.modules);
    expect(html.match(/role="checkbox"/g)?.length).toBe(kinds.length + 1); // one per kind, one for the daily brief
    expect(html.match(/aria-checked="false"/g)?.length).toBe(2); // the muted kind and the daily brief (off by default)
    expect(html).toContain('id="notification-settings"');
    expect(html).toContain('id="daily-brief-mail"');
    expect(html).toContain(catalog('en').notifications.prefsTitle);
    expect(html).toContain(catalog('en').notifications.kinds.finance_bank_attention);
    expect(html).toContain(catalog('en').notifications.todayMail.title);
  });

  it('holds the morning notice of the meetings too, where the meetings app runs (#3955 moved here with the other preferences)', () => {
    state.modules = ['kernel', 'meetings'];
    const withMeetings = render(<NotificationPreferences />, {});
    expect(withMeetings).toContain('data-testid="morning-notice-setting"');
    expect(render(<NotificationsPage />, {})).not.toContain('morning-notice-setting');
    state.modules = ['kernel'];
    expect(render(<NotificationPreferences />, {})).not.toContain('morning-notice-setting');
  });

  it('holds the weekly notice of the meetings beside the morning one, where the meetings app runs (#4967)', () => {
    state.modules = ['kernel', 'meetings'];
    expect(render(<NotificationPreferences />, {})).toContain('data-testid="weekly-notice-setting"');
    expect(render(<NotificationsPage />, {})).not.toContain('weekly-notice-setting');
    state.modules = ['kernel'];
    expect(render(<NotificationPreferences />, {})).not.toContain('weekly-notice-setting');
  });

  it('holds the post-meeting summary email internal-attendee opt-in where the meetings app runs (#13619)', () => {
    state.modules = ['kernel', 'meetings'];
    expect(render(<NotificationPreferences />, {})).toContain('data-testid="summary-mail-setting"');
    expect(render(<NotificationsPage />, {})).not.toContain('summary-mail-setting');
    state.modules = ['kernel'];
    expect(render(<NotificationPreferences />, {})).not.toContain('summary-mail-setting');
  });

  it('leaves out the kinds of an app the org does not run', () => {
    state.modules = ['kernel'];
    expect(render(<NotificationPreferences />, {})).not.toContain(catalog('en').notifications.kinds.finance_bank_attention);
  });
});

describe('the title of a task an AI coworker wrote (#4421)', () => {
  const task = (n: number, kind: 'kernel.task_assigned' | 'kernel.task_rerouted', title: string, tainted?: boolean, read = false): Item => ({
    id: `00000000-0000-4000-e000-00000000000${n}`,
    kind,
    subjectId: `00000000-0000-4000-f000-00000000000${n}`,
    detail: { title },
    ...(tainted === undefined ? {} : { tainted }),
    read,
    createdAt: '2026-11-22T01:00:00.000Z',
  });

  it('marks the invisible and direction characters of a tainted title on both task notices, and leaves a person\'s title as typed', () => {
    const html = page({ items: [task(1, 'kernel.task_assigned', 'Gửi báo\u202e giá\u200b ngay', true, true), task(2, 'kernel.task_rerouted', 'Gọi\u202e lại', true), task(3, 'kernel.task_assigned', 'Việc\u202e của người', undefined, true), task(4, 'kernel.task_assigned', 'Việc\u202e người gõ', false, true)] });
    expect(html).toContain('Assigned to you: Gửi báo\u27e8U+202E\u27e9 giá\u27e8U+200B\u27e9 ngay');
    expect(html).toContain('A task moved to you: Gọi\u27e8U+202E\u27e9 lại');
    expect(html).not.toContain('Gửi báo\u202e');
    expect(html).not.toContain('Gọi\u202e');
    // A notice without the flag, or with it false, shows the title as it was typed.
    expect(html).toContain('Assigned to you: Việc\u202e của người');
    expect(html).toContain('Assigned to you: Việc\u202e người gõ');
  });
});

describe('Clarify-style 2-column Notifications master-detail (#4927)', () => {
  const richProposal = (read = false): Item => ({
    id: '00000000-0000-4000-8000-000000000101',
    kind: 'kernel.approval_waiting',
    subjectId: '00000000-0000-4000-9000-000000000101',
    detail: { title: 'HĐ 1C26TPT-00001284', amount: '32832000', rule: 'Bao bì' },
    read,
    createdAt: '2026-11-25T09:15:00.000Z',
  });
  const meetingSummary = (read = false): Item => ({
    id: '00000000-0000-4000-8000-000000000102',
    kind: 'meetings.summary_ready',
    subjectId: '00000000-0000-4000-9000-000000000102',
    detail: {},
    read,
    createdAt: '2026-11-25T08:40:00.000Z',
  });
  const portalNotice = (): Item => ({
    id: '00000000-0000-4000-8000-000000000103',
    kind: 'finance.portal_attention',
    subjectId: '00000000-0000-4000-9000-000000000103',
    detail: { period: '2026-11', direction: 'sale', missing: '2', amountMismatch: '1' },
    read: true,
    createdAt: '2026-11-24T14:20:00.000Z',
  });
  const portalVoidNotice = (direction: 'purchase' | 'sale', counts: { missing?: string; amountMismatch?: string; voidInLudy?: string }): Item => ({
    id: direction === 'sale' ? '00000000-0000-4000-8000-000000000104' : '00000000-0000-4000-8000-000000000105',
    kind: 'finance.portal_attention',
    subjectId: direction === 'sale' ? '00000000-0000-4000-9000-000000000104' : '00000000-0000-4000-9000-000000000105',
    detail: {
      period: '2026-09',
      ...(direction === 'sale' ? { direction: 'sale' } : {}),
      ...counts,
    },
    read: false,
    createdAt: '2026-11-24T14:20:00.000Z',
  });

  it('renders 2-column layout on desktop (>= lg) and auto-selects the first visible row without selected param', () => {
    state.desktop = true;
    const html = page({ items: [richProposal(), meetingSummary()] }, 'vi');
    expect(html).toContain('data-testid="notifications-master-detail"');
    expect(html).toContain('lg:grid-cols-[minmax(320px,400px)_minmax(0,1fr)]');
    expect(html).toContain('data-testid="notifications-feed-pane"');
    expect(html).toContain('data-testid="notification-detail-pane"');
    expect(html).toContain('data-testid="notifications-shortcuts-hint"');
    // First row is auto-selected (`aria-current="true"`) and its detail renders inline with formatted money and primary CTA.
    expect(html.match(/aria-current="true"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="notification-detail-title"');
    expect(html).toContain('32.832.000');
    expect(html).toContain('href="/hoa-mai/inbox/00000000-0000-4000-9000-000000000101"');
    expect(html).toContain('data-testid="notification-mark-read"');
    expect(html).not.toContain('data-testid="notification-detail-sheet"');
  });

  it('syncs selected single item on desktop with CoworkerAttribution, money formatting in en, and no dead Mark unread button', () => {
    state.desktop = true;
    state.search = { selected: '00000000-0000-4000-8000-000000000102' };
    const html = page({ items: [richProposal(), meetingSummary(true)] }, 'en');
    expect(html).toContain('data-testid="coworker-attribution"');
    expect(html).toContain('Vy');
    expect(html).toContain('Minutes draft ready');
    expect(html).toContain('href="/hoa-mai/meetings/00000000-0000-4000-9000-000000000102"');
    // Read single notification hides Mark read and never renders a dead Mark unread button.
    expect(html).not.toContain('data-testid="notification-mark-read"');
    expect(html).not.toContain('Mark unread');

    // English money format uses format.ts (`₫32,832,000`).
    state.search = { selected: '00000000-0000-4000-8000-000000000101' };
    const proposalEn = page({ items: [richProposal(), meetingSummary()] }, 'en');
    expect(proposalEn).toContain('₫32,832,000');
    expect(proposalEn).toContain('data-testid="notification-detail-metadata"');
  });

  it('uses SegmentedControl for All/Unread and shows optional app filter pills only when notifications span >1 app', () => {
    state.desktop = true;
    const singleAppHtml = page({ items: [richProposal()] }, 'vi');
    expect(singleAppHtml).toContain('role="radiogroup"');
    expect(singleAppHtml).toContain('data-testid="notifications-filter-all"');
    expect(singleAppHtml).toContain('data-testid="notifications-filter-unread"');
    expect(singleAppHtml).not.toContain('data-testid="notifications-app-filters"');

    const multiAppHtml = page({ items: [richProposal(), meetingSummary(), portalNotice()] }, 'vi');
    expect(multiAppHtml).toContain('data-testid="notifications-app-filters"');
    expect(multiAppHtml).toContain('data-testid="notifications-app-finance"');
    expect(multiAppHtml).toContain('data-testid="notifications-app-teamwork"');
    expect(multiAppHtml).toContain('Finance');
    expect(multiAppHtml).toContain('Teamwork');
  });

  it('filters by unread and app search params and offers Show all when filtered feed is empty', () => {
    state.desktop = true;
    state.search = { filter: 'unread', app: 'teamwork' };
    const filteredHtml = page({ items: [richProposal(false), meetingSummary(false), portalNotice()] }, 'vi');
    expect(filteredHtml.match(/data-testid="notification-row"/g)).toHaveLength(1);
    expect(filteredHtml).toContain('Bản nháp biên bản');
    expect(filteredHtml).not.toContain('1C26TPT-00001284');

    state.search = { filter: 'unread', app: 'crm' };
    const emptyFiltered = page({ items: [richProposal(false)] }, 'en');
    expect(emptyFiltered).toContain(catalog('en').notifications.filters.filteredEmpty);
    expect(emptyFiltered).toContain(catalog('en').notifications.filters.showAll);
  });

  it('displays grouped unread runs in the desktop detail pane with item links and Mark group read', () => {
    state.desktop = true;
    const html = page({ items: approvals(3) }, 'en');
    expect(html).toContain('data-testid="notification-group"');
    expect(html).toContain('data-testid="notification-group-items"');
    expect(html).toContain('HĐ C26TFA-1185');
    expect(html).toContain('HĐ C26TFA-1186');
    expect(html).toContain('HĐ C26TFA-1187');
    expect(html).toContain('data-testid="notification-mark-group-read"');
    expect(html).toContain('href="/hoa-mai/inbox"');
    expect(html).toContain('href="/hoa-mai/inbox/00000000-0000-4000-9000-000000000000"');
  });

  it('opens detail inside @ludy/ui Sheet on mobile (< lg) with 44px touch targets and keeps Sheet closed when nothing is selected', () => {
    state.desktop = false;
    const closedHtml = page({ items: [richProposal()] }, 'vi');
    expect(closedHtml).toContain('data-testid="notifications-mobile"');
    expect(closedHtml).not.toContain('data-testid="notification-detail-sheet"');
    expect(closedHtml).not.toContain('data-testid="notification-detail-pane"');

    state.search = { selected: '00000000-0000-4000-8000-000000000101' };
    const openHtml = page({ items: [richProposal()] }, 'vi');
    expect(openHtml).toContain('data-testid="notification-detail-sheet"');
    expect(openHtml).toContain('data-slot="sheet-header"');
    expect(openHtml).toContain('data-slot="sheet-body"');
    expect(openHtml).toContain('data-slot="sheet-footer"');
    expect(openHtml).toContain(`data-close-label="${catalog('vi').common.close}"`);
    expect(openHtml).toContain('max-md:min-h-11');
  });

  it('restores focus to the triggering feed row on mobile Sheet close and blocks J/K inside inputs/dialogs/sheets', () => {
    const fakeTrigger = {
      focused: false,
      isConnected: true,
      tabIndex: 0,
      focus() {
        this.focused = true;
      },
    };
    const fakeFeed = {
      querySelector: (selector: string) =>
        selector === '[data-notification-row="00000000-0000-4000-8000-000000000101"]' ? fakeTrigger : null,
    };
    expect(restoreNotificationRowFocus(fakeFeed, '00000000-0000-4000-8000-000000000101', false)).toBe(true);
    expect(fakeTrigger.focused).toBe(true);

    // Input, textarea, select, and open dialog/sheet guards block J/K shortcuts.
    const makeEl = (tag: string, attrs: Record<string, string> = {}) =>
      ({
        tagName: tag.toUpperCase(),
        isContentEditable: false,
        getAttribute: (name: string) => attrs[name] ?? null,
        closest: (sel: string) =>
          sel.split(',').some((tok) => {
            const t = tok.trim();
            if (t === tag.toLowerCase()) return true;
            const m = t.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
            return m ? (m[2] ? attrs[m[1]!] === m[2] : attrs[m[1]!] !== undefined) : false;
          })
            ? ({} as Element)
            : null,
      }) as unknown as Element;
    expect(isPeekNavInputTarget(makeEl('input'))).toBe(true);
    expect(isPeekNavInputTarget(makeEl('textarea'))).toBe(true);
    expect(isPeekNavInputTarget(makeEl('select'))).toBe(true);
    const openSheetDoc = {
      querySelectorAll: () => [makeEl('section', { 'data-slot': 'sheet-content' })] as unknown as NodeListOf<Element>,
    };
    expect(hasBlockingOverlayForPeek('', openSheetDoc)).toBe(true);
    expect(
      notificationFeedStepFromKey(
        { key: 'j', metaKey: false, ctrlKey: false, altKey: false },
        { blocked: true, insideFeed: true, plainPageFocus: false },
      ),
    ).toBeNull();
    expect(
      notificationFeedStepFromKey(
        { key: 'j', metaKey: false, ctrlKey: false, altKey: false },
        { blocked: false, insideFeed: true, plainPageFocus: false },
      ),
    ).toBe(1);
    expect(
      notificationFeedStepFromKey(
        { key: 'k', metaKey: false, ctrlKey: false, altKey: false },
        { blocked: false, insideFeed: true, plainPageFocus: false },
      ),
    ).toBe(-1);
  });

  it('validates search params cleanly and renders zero forbidden elements (<select>, <details>, border+shadow, em dashes)', () => {
    expect(parseNotificationsSearch({ selected: '00000000-0000-4000-8000-000000000101', filter: 'unread', app: 'finance' })).toEqual({
      selected: '00000000-0000-4000-8000-000000000101',
      filter: 'unread',
      app: 'finance',
    });
    expect(parseNotificationsSearch({ filter: 'other', app: 'unknown', selected: '   ' })).toEqual({});

    for (const desktop of [true, false]) {
      for (const locale of ['vi', 'en'] as const) {
        state.desktop = desktop;
        state.search = desktop ? {} : { selected: '00000000-0000-4000-8000-000000000101' };
        const html = page({ items: [richProposal(), meetingSummary(), portalNotice()] }, locale);
        expect(html, `${desktop}-${locale}`).not.toContain('<select');
        expect(html, `${desktop}-${locale}`).not.toContain('<details');
        expect(html, `${desktop}-${locale}`).not.toMatch(/shadow-(md|lg|xl|2xl)/);
        expect(html, `${desktop}-${locale}`).not.toMatch(/[\u2013\u2014]/);
      }
    }
  });

  it('renders portal voidInLudy notifications in vi and en for both sales and purchases and stays backward-compatible without detail.voidInLudy (#2152)', () => {
    state.desktop = true;
    const saleVoid = portalVoidNotice('sale', { missing: '0', amountMismatch: '0', voidInLudy: '2' });
    const purchaseVoid = portalVoidNotice('purchase', { missing: '0', amountMismatch: '0', voidInLudy: '1' });
    const legacy = portalNotice();

    state.search = { selected: saleVoid.id };
    const saleVi = page({ items: [saleVoid] }, 'vi');
    expect(saleVi).toContain('2 hóa đơn đã hủy hoặc thay thế trên cổng thuế nhưng vẫn còn trong Ludy');
    expect(saleVi).toContain(catalog('vi').notifications.detail.fields.voidInLudy);
    expect(saleVi).toContain('href="/hoa-mai/portal-invoices?direction=sale&amp;period=2026-09"');
    expect(saleVi).not.toContain('NaN');
    expect(saleVi).not.toContain('undefined');

    const saleEn = page({ items: [saleVoid] }, 'en');
    expect(saleEn).toContain('2 sales cancelled or replaced on the portal but still in Ludy');
    expect(saleEn).toContain(catalog('en').notifications.detail.fields.voidInLudy);
    expect(saleEn).not.toContain('NaN');

    state.search = { selected: purchaseVoid.id };
    const purchaseVi = page({ items: [purchaseVoid] }, 'vi');
    expect(purchaseVi).toContain('1 hóa đơn đã hủy hoặc thay thế trên cổng thuế nhưng vẫn còn trong Ludy');
    expect(purchaseVi).toContain('href="/hoa-mai/portal-invoices?period=2026-09"');

    const purchaseEn = page({ items: [purchaseVoid] }, 'en');
    expect(purchaseEn).toContain('1 invoice cancelled or replaced on the portal but still in Ludy');
    expect(purchaseEn).toContain(catalog('en').notifications.detail.fields.voidInLudy);

    // Older stored notification without voidInLudy renders missing + mismatch cleanly with no voidInLudy field, NaN, or undefined.
    state.search = { selected: legacy.id };
    const legacyEn = page({ items: [legacy] }, 'en');
    expect(legacyEn).toContain('2 sales not in Ludy, 1 sale with a different amount');
    expect(legacyEn).not.toContain(catalog('en').notifications.detail.fields.voidInLudy);
    expect(legacyEn).not.toContain('NaN');
    expect(legacyEn).not.toContain('undefined');

    const legacyVi = page({ items: [legacy] }, 'vi');
    expect(legacyVi).toContain('2 hóa đơn chưa có trong Ludy, 1 hóa đơn lệch số tiền');
    expect(legacyVi).not.toContain(catalog('vi').notifications.detail.fields.voidInLudy);
    expect(legacyVi).not.toContain('NaN');
    expect(legacyVi).not.toContain('undefined');

    // Mixed counts and malformed detail.voidInLudy stay clean without NaN/undefined.
    const mixedPurchase = portalVoidNotice('purchase', { missing: '1', amountMismatch: '2', voidInLudy: '3' });
    state.search = { selected: mixedPurchase.id };
    const mixedEn = page({ items: [mixedPurchase] }, 'en');
    expect(mixedEn).toContain('1 invoice not in Ludy, 2 invoices with a different amount, 3 invoices cancelled or replaced on the portal but still in Ludy');

    const malformed = portalVoidNotice('purchase', { voidInLudy: 'not-a-number' });
    state.search = { selected: malformed.id };
    const malformedEn = page({ items: [malformed] }, 'en');
    expect(malformedEn).toContain('Tax portal check for month 09/2026 needs review');
    expect(malformedEn).not.toContain(catalog('en').notifications.detail.fields.voidInLudy);
    expect(malformedEn).not.toContain('NaN');
    expect(malformedEn).not.toContain('undefined');
  });

  it('targets the portal notification link to the notification legalEntityId (#2157)', () => {
    state.desktop = true;
    const entityB = '00000000-0000-4000-8000-0000000000e2';
    const notice: Item = {
      id: '00000000-0000-4000-8000-000000000106',
      kind: 'finance.portal_attention',
      subjectId: '00000000-0000-4000-9000-000000000106',
      legalEntityId: entityB,
      detail: { period: '2026-09', direction: 'sale', missing: '1', amountMismatch: '0', voidInLudy: '0' },
      read: false,
      createdAt: '2026-11-24T14:20:00.000Z',
    };
    state.search = { selected: notice.id };
    const html = page({ items: [notice] }, 'vi');
    expect(html).toContain(`href="/hoa-mai/portal-invoices?direction=sale&amp;period=2026-09&amp;legalEntityId=${entityB}"`);
  });

  it('caps unread badge at 99+ when server returns 100 and includes focus-visible ring classes on desktop detail pane (#4936)', () => {
    state.desktop = true;
    const cappedHtml = page({ items: approvals(1), unread: 100 }, 'en');
    expect(cappedHtml).toContain('data-testid="notifications-unread-count">99+<');
    expect(cappedHtml).not.toContain('data-testid="notifications-unread-count">100<');
    expect(cappedHtml).toContain('focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset');
    expect(cappedHtml).toContain('href="/hoa-mai/settings/notifications#notification-settings"');

    const exactHtml = page({ items: approvals(1), unread: 99 }, 'vi');
    expect(exactHtml).toContain('data-testid="notifications-unread-count">99<');

    const zeroHtml = page({ items: approvals(1, true), unread: 0 }, 'vi');
    expect(zeroHtml).not.toContain('data-testid="notifications-unread-count"');
  });
});

describe('Notifications polish: markGroupRead race and mobile Sheet focus return (#4936)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mountNotifications(initialItems: Item[], initialSearch: Record<string, unknown>, desktop = false) {
    state.desktop = desktop;
    state.search = initialSearch;
    state.qc.clear();
    state.listData = {
      items: initialItems,
      unread: initialItems.filter((n) => !n.read).length,
      unreadWork: 0,
      muted: [],
    };
    state.qc.setQueryData(['notifications', 'list', {}], state.listData);
    state.qc.setQueryData(['today', 'mail', 'get'], { enabled: false });

    vi.stubGlobal('addEventListener', () => undefined);
    vi.stubGlobal('removeEventListener', () => undefined);
    vi.stubGlobal('location', { search: '' });
    setActiveLocale('en');

    const body = domHarness.installScopedDom();
    const doc = globalThis.document as unknown as {
      querySelector: (selector: string) => FakeDomNode | null;
      querySelectorAll: (selector: string) => FakeDomNode[];
      activeElement: unknown;
    };
    doc.querySelector = (selector: string) => body.querySelector(selector);
    doc.querySelectorAll = (selector: string) => body.querySelectorAll(selector);

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let forceUpdate: (() => void) | null = null;
    function Host() {
      const [, setTick] = useState(0);
      forceUpdate = () => setTick((n) => n + 1);
      state.onNavigate = (opts) => {
        state.search = (opts.search as Record<string, unknown> | undefined) ?? {};
        setTick((n) => n + 1);
      };
      return (
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <NotificationsPage />
          </I18nProvider>
        </QueryClientProvider>
      );
    }

    await act(async () => {
      root.render(<Host />);
    });

    return {
      container,
      doc,
      root,
      rerender: async () => {
        await act(async () => {
          forceUpdate?.();
        });
      },
    };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function flushMicrotasksAndTimers() {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  it('routes mobile Mark group read cleanup through closeMobileSheet and restores focus to the next feed item', async () => {
    const groupItems = approvals(2);
    const nextItem = bank(1);
    const def = deferred<{ read: number }>();
    state.readImpl = () => def.promise;

    const { container, doc } = await mountNotifications(
      [...groupItems, nextItem],
      { filter: 'unread', selected: `group:${groupItems[0]!.id}` },
      false,
    );

    const markGroupBtn = container.querySelector('[data-testid="notification-mark-group-read"]')!;
    expect(markGroupBtn).not.toBeNull();

    await act(async () => {
      markGroupBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    // Mark group read completes and the feed refreshes with only nextItem still unread.
    const nextItems = [...approvals(2, true), nextItem];
    state.listData = { items: nextItems, unread: 1, unreadWork: 0, muted: [] };
    await act(async () => {
      def.resolve({ read: 2 });
    });
    await flushMicrotasksAndTimers();

    expect(state.navigated.at(-1)?.search).toEqual({ filter: 'unread' });
    expect(container.querySelector('[data-testid="notification-detail-sheet"]')).toBeNull();
    const expectedNextRow = container.querySelector(`[data-notification-row="${nextItem.id}"]`);
    expect(expectedNextRow).not.toBeNull();
    expect(doc.activeElement).toBe(expectedNextRow);
  });

  it('restores focus to [role="radio"][aria-checked="true"] when mobile Mark group read empties the Unread feed', async () => {
    const groupItems = approvals(2);
    const def = deferred<{ read: number }>();
    state.readImpl = () => def.promise;

    const { container, doc } = await mountNotifications(
      groupItems,
      { filter: 'unread', selected: `group:${groupItems[0]!.id}` },
      false,
    );

    const allRadio = container.querySelector('[data-testid="notifications-filter-all"]')!;
    const unreadRadio = container.querySelector('[data-testid="notifications-filter-unread"]')!;
    expect(allRadio.tabIndex).toBe(-1);
    expect(unreadRadio.getAttribute('aria-checked')).toBe('true');
    expect(unreadRadio.tabIndex).toBe(0);

    const markGroupBtn = container.querySelector('[data-testid="notification-mark-group-read"]')!;
    await act(async () => {
      markGroupBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const readItems = approvals(2, true);
    state.listData = { items: readItems, unread: 0, unreadWork: 0, muted: [] };
    await act(async () => {
      def.resolve({ read: 2 });
    });
    await flushMicrotasksAndTimers();

    expect(container.querySelector('[data-testid="notification-detail-sheet"]')).toBeNull();
    expect(doc.activeElement).toBe(unreadRadio);
    expect(doc.activeElement).not.toBe(allRadio);
  });

  it('ignores stale filter state after mid-flight filter change and skips updates after unmount', async () => {
    const groupItems = approvals(2);
    const def1 = deferred<{ read: number }>();
    state.readImpl = () => def1.promise;

    const first = await mountNotifications(
      groupItems,
      { filter: 'unread', selected: `group:${groupItems[0]!.id}` },
      false,
    );

    const markGroupBtn = first.container.querySelector('[data-testid="notification-mark-group-read"]')!;
    await act(async () => {
      markGroupBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    // Mid-flight: user switches filter from 'unread' to 'all' while keeping the detail open.
    state.search = { selected: `group:${groupItems[0]!.id}` };
    await first.rerender();

    await act(async () => {
      def1.resolve({ read: 2 });
    });
    await flushMicrotasksAndTimers();

    // Latest activeFilter is 'all', so markGroupRead must not clear selected or close the sheet.
    expect(state.navigated).toHaveLength(0);

    await domHarness.teardownScopedDom();

    // Unmount mid-flight: resolving read.mutateAsync after unmount must not call navigate.
    const def2 = deferred<{ read: number }>();
    state.navigated = [];
    state.readImpl = () => def2.promise;
    const second = await mountNotifications(
      groupItems,
      { filter: 'unread', selected: `group:${groupItems[0]!.id}` },
      true,
    );
    const desktopBtn = second.container.querySelector('[data-testid="notification-mark-group-read"]')!;
    await act(async () => {
      desktopBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    await act(async () => {
      second.root.unmount();
    });
    await act(async () => {
      def2.resolve({ read: 2 });
    });
    await flushMicrotasksAndTimers();

    expect(state.navigated).toHaveLength(0);
  });
});

describe('sender domain failing notification rendering (#6612)', () => {
  const domainNotice = (reason: string, domain = 'congty.vn'): Item => ({
    id: '00000000-0000-4000-8000-000000000661',
    kind: 'email.domain_failing',
    subjectId: '00000000-0000-4000-9000-000000000661',
    detail: { domain, reason },
    read: false,
    createdAt: '2026-12-05T10:00:00.000Z',
  });

  it('renders localized title, message, metadata, and Email link in vi and en without exposing raw DNS errors', () => {
    state.desktop = true;
    const viHtml = page({ items: [domainNotice('dns_unavailable')] }, 'vi');
    expect(viHtml).toContain(catalog('vi').notifications.detail.titles.email_domain_failing);
    expect(viHtml).toContain('congty.vn');
    expect(viHtml).toContain('24 giờ');
    expect(viHtml).toContain(catalog('vi').notifications.detail.fields.domainFailingReason_dns_unavailable);
    expect(viHtml).toContain('href="/hoa-mai/email"');

    const enMismatch = page({ items: [domainNotice('dns_mismatch')] }, 'en');
    expect(enMismatch).toContain(catalog('en').notifications.detail.titles.email_domain_failing);
    expect(enMismatch).toContain('congty.vn');
    expect(enMismatch).toContain(catalog('en').notifications.detail.fields.domainFailingReason_dns_mismatch);
    expect(enMismatch).toContain('href="/hoa-mai/email"');

    const heldElsewhere = page({ items: [domainNotice('held_elsewhere')] }, 'vi');
    expect(heldElsewhere).toContain(catalog('vi').notifications.detail.fields.domainFailingReason_held_elsewhere);

    // Unknown/raw reason falls back to closed generic message and never leaks raw resolver string.
    const unknownReason = page({ items: [domainNotice('SERVFAIL: raw resolver dump')] }, 'en');
    expect(unknownReason).toContain(catalog('en').notifications.detail.fields.domainFailingReason_other);
    expect(unknownReason).not.toContain('SERVFAIL: raw resolver dump');
  });

  it('filters email.domain_failing under the marketing app filter', () => {
    state.desktop = true;
    state.search = { app: 'marketing' };
    const html = page({ items: [domainNotice('dns_mismatch'), bank(1)] }, 'vi');
    expect(html.match(/data-testid="notification-row"/g)).toHaveLength(1);
    expect(html).toContain('congty.vn');
    expect(html).not.toContain('1121');
  });
});

describe('projects.automation_alert notification rendering (#7592)', () => {
  const projectId = '00000000-0000-4000-8000-000000007592';
  const taskId = '00000000-0000-4000-8000-000000007593';
  const ruleId = '00000000-0000-4000-8000-000000007594';

  const projectAlert = (triggerEvent: string): Item => ({
    id: '00000000-0000-4000-8000-000000007595',
    kind: 'projects.automation_alert',
    subjectType: 'projects.project',
    subjectId: projectId,
    detail: { projectId, ruleId, triggerEvent },
    read: false,
    createdAt: '2026-12-08T10:00:00.000Z',
  });

  const taskAlert = (triggerEvent: string): Item => ({
    id: '00000000-0000-4000-8000-000000007596',
    kind: 'projects.automation_alert',
    subjectType: 'kernel.task',
    subjectId: taskId,
    detail: { projectId, ruleId, triggerEvent },
    read: false,
    createdAt: '2026-12-08T10:05:00.000Z',
  });

  it('renders projects.automation_alert in vi and en without filtering it out or leaking unknown trigger text', () => {
    state.desktop = true;
    const viHtml = page({ items: [projectAlert('meeting.action_item_overdue')] }, 'vi');
    expect(viHtml.match(/data-testid="notification-row"/g)).toHaveLength(1);
    expect(viHtml).toContain(catalog('vi').notifications.detail.titles.projects_automation_alert);
    expect(viHtml).toContain(catalog('vi').notifications.text.projects_automation_alert_meeting_action_item_overdue);
    expect(viHtml).toContain(catalog('vi').notifications.detail.fields.automationTrigger_meeting_action_item_overdue);
    expect(viHtml).toContain(`href="/hoa-mai/projects/${projectId}"`);

    const enHtml = page({ items: [taskAlert('task.overdue')] }, 'en');
    expect(enHtml.match(/data-testid="notification-row"/g)).toHaveLength(1);
    expect(enHtml).toContain(catalog('en').notifications.detail.titles.projects_automation_alert);
    expect(enHtml).toContain(catalog('en').notifications.text.projects_automation_alert_task_overdue);
    expect(enHtml).toContain(catalog('en').notifications.detail.fields.automationTrigger_task_overdue);
    expect(enHtml).toContain(`href="/hoa-mai/tasks/${taskId}"`);

    // Unknown/raw trigger falls back to closed generic copy and never renders raw text.
    const unknownHtml = page({ items: [projectAlert('raw secret meeting transcript line')] }, 'en');
    expect(unknownHtml).toContain(catalog('en').notifications.text.projects_automation_alert_other);
    expect(unknownHtml).toContain(catalog('en').notifications.detail.fields.automationTrigger_other);
    expect(unknownHtml).not.toContain('raw secret meeting transcript line');
  });

  it('shows projects.automation_alert under teamwork filter and in NotificationPreferences when projects is installed', () => {
    state.desktop = true;
    state.search = { app: 'teamwork' };
    const filteredHtml = page({ items: [projectAlert('meeting.minutes_published'), bank(1)] }, 'vi');
    expect(filteredHtml.match(/data-testid="notification-row"/g)).toHaveLength(1);
    expect(filteredHtml).toContain(catalog('vi').notifications.text.projects_automation_alert_meeting_minutes_published);
    expect(filteredHtml).not.toContain('1121');

    state.modules = ['kernel', 'projects'];
    const prefsHtml = render(<NotificationPreferences />, {}, 'vi');
    expect(prefsHtml).toContain(catalog('vi').notifications.kinds.projects_automation_alert);
  });
});
