// SPDX-License-Identifier: AGPL-3.0-only
// Stage 37 (S37-2, #9728): UI SSR, Messenger route mapping, contract guard, and i18n parity tests
// for Ludy Messenger native HR channel settings and salary-free HR object-linked threads.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  HR_CHAT_CHANNEL_KINDS,
  MESSENGER_OBJECT_TYPES,
  zMessengerObjectType,
  type HrChatChannelListResult,
  type MessengerChannelView,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { messengerObjectThreadPath, objectRecordPath } from '../src/lib/messenger.ts';

const cache = { current: null as unknown as import('@tanstack/react-query').QueryClient };

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return {
    ...actual,
    Link: ({ children, to }: { children?: React.ReactNode; to?: string }) => <a href={to}>{children}</a>,
    useNavigate: () => () => Promise.resolve(),
    useParams: () => ({ slug: 'demo-org' }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in SSR')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    getCurrentOrg: () => 'demo-org',
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const { HrChatSettingsPanel } = await import('../src/components/hr-chat-settings-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function wrap(node: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 37 S37-2 Ludy Messenger native HR channel & object threads UI (#9728)', () => {
  it('enforces contract unions and rejects salary/payroll object types', () => {
    expect(HR_CHAT_CHANNEL_KINDS).toContain('ludy_messenger');
    expect(MESSENGER_OBJECT_TYPES).toEqual(
      expect.arrayContaining(['hr_opening', 'hr_shift_roster', 'hr_leave_request']),
    );
    for (const forbidden of ['hr_payslip', 'hr_payroll_run', 'hr_salary', 'hr_contract']) {
      expect(MESSENGER_OBJECT_TYPES).not.toContain(forbidden);
      expect(zMessengerObjectType.safeParse(forbidden).success).toBe(false);
    }
  });

  it('maintains 100% vi/en i18n parity for Messenger HR object types, HR chat settings, error codes, and deep links', () => {
    expect(Object.keys(viMessages.messenger.objectTypes).sort()).toEqual(
      Object.keys(enMessages.messenger.objectTypes).sort(),
    );
    expect(viMessages.messenger.objectTypes.hr_opening).toBe('Tin tuyển dụng');
    expect(viMessages.messenger.objectTypes.hr_shift_roster).toBe('Lịch phân ca');
    expect(viMessages.messenger.objectTypes.hr_leave_request).toBe('Đơn xin nghỉ phép');

    expect(Object.keys(viMessages.hrAttendance.chatNotifications).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.chatNotifications).sort(),
    );
    expect(viMessages.hrRecruiting.discussInMessenger).toBe('Thảo luận trên Messenger');
    expect(enMessages.hrRecruiting.discussInMessenger).toBe('Discuss in Messenger');
    expect(viMessages.hrAttendance.shifts.discussInMessenger).toBe('Thảo luận trên Messenger');
    expect(enMessages.hrAttendance.shifts.discussInMessenger).toBe('Discuss in Messenger');
    expect(viMessages.hrEmployees.leaveQueue.discussInMessenger).toBe('Thảo luận trên Messenger');
    expect(enMessages.hrEmployees.leaveQueue.discussInMessenger).toBe('Discuss in Messenger');

    const viHrChatErrors = Object.keys(viMessages.kernelErrors.codes)
      .filter((k) => k.startsWith('HR_CHAT_'))
      .sort();
    const enHrChatErrors = Object.keys(enMessages.kernelErrors.codes)
      .filter((k) => k.startsWith('HR_CHAT_'))
      .sort();
    expect(viHrChatErrors).toEqual(enHrChatErrors);
    expect(viHrChatErrors).toContain('HR_CHAT_MESSENGER_CHANNEL_NOT_FOUND');
    expect(viHrChatErrors).toContain('HR_CHAT_MESSENGER_CHANNEL_ARCHIVED');
    expect(viHrChatErrors).toContain('HR_CHAT_MESSENGER_CHANNEL_KIND_INVALID');
    expect(viHrChatErrors).toContain('HR_CHAT_PDPL_FORBIDDEN_FIELD');
  });

  it('maps salary-free HR object types cleanly in objectRecordPath and messengerObjectThreadPath', () => {
    const id = '01950000-0000-7000-8000-000000000777';
    expect(objectRecordPath('acme', 'hr_opening', id)).toBe('/acme/hr/recruiting');
    expect(objectRecordPath('acme', 'hr_shift_roster', id)).toBe('/acme/hr/attendance?tab=shifts');
    expect(objectRecordPath('acme', 'hr_leave_request', id)).toBe('/acme/hr/employees');

    expect(messengerObjectThreadPath('acme', 'hr_opening', id)).toBe(
      `/acme/messenger?objectType=hr_opening&objectId=${id}`,
    );
    expect(messengerObjectThreadPath('acme', 'hr_shift_roster', id)).toBe(
      `/acme/messenger?objectType=hr_shift_roster&objectId=${id}`,
    );
    expect(messengerObjectThreadPath('acme', 'hr_leave_request', id)).toBe(
      `/acme/messenger?objectType=hr_leave_request&objectId=${id}`,
    );
  });

  it('renders 1-click Ludy Messenger channel picker in HrChatSettingsPanel with zero bot tokens and 44px mobile touch targets', () => {
    const messengerChannels: MessengerChannelView[] = [
      {
        id: '01950000-0000-7000-8000-000000003701',
        kind: 'public',
        slug: 'hr-team',
        name: 'hr-team',
        description: 'HR updates',
        objectType: null,
        objectId: null,
        isDefault: false,
        createdBy: null,
        lastMessageAt: '2026-12-18T00:00:00.000Z',
        messageCount: 3,
        archivedAt: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
        isMember: true,
        memberRole: 'owner',
        unreadCount: 0,
      },
      {
        id: '01950000-0000-7000-8000-000000003702',
        kind: 'dm',
        slug: null,
        name: 'Private DM',
        description: '',
        objectType: null,
        objectId: null,
        isDefault: false,
        createdBy: null,
        lastMessageAt: '2026-12-18T00:00:00.000Z',
        messageCount: 1,
        archivedAt: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
        isMember: true,
        memberRole: 'owner',
        unreadCount: 0,
      },
    ];
    const data: HrChatChannelListResult = {
      channels: [
        {
          id: '01950000-0000-7000-8000-000000003710',
          kind: 'ludy_messenger',
          label: '#hr-team',
          enabled: true,
          savedBy: '01950000-0000-7000-8000-000000003799',
          messengerChannelId: '01950000-0000-7000-8000-000000003701',
          createdAt: '2026-12-18T00:00:00.000Z',
          updatedAt: '2026-12-18T00:00:00.000Z',
        },
      ],
      deliveries: [],
    };
    cache.current.setQueryData(['hr', 'chat', 'channels', {}], data);
    cache.current.setQueryData(['messenger', 'channelList', { limit: 100 }], messengerChannels);

    const htmlVi = wrap(<HrChatSettingsPanel canManage={true} />, 'vi');
    expect(htmlVi).toContain('value="ludy_messenger"');
    expect(htmlVi).toContain('hr-chat-messenger-select');
    expect(htmlVi).toContain('#hr-team');
    expect(htmlVi).not.toContain('Private DM');
    expect(htmlVi).not.toContain('hr-chat-bot-token');
    expect(htmlVi).toContain('max-md:min-h-11');

    const htmlEn = wrap(<HrChatSettingsPanel canManage={true} />, 'en');
    expect(htmlEn).toContain('Select Ludy Messenger channel');
    expect(htmlEn).toContain('Ludy Messenger');
  });
});
