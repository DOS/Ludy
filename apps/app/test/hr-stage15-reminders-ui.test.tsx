// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15B (S15-2, #7127): UI SSR and i18n parity tests for admin attendance/approval reminder preview & trigger controls.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HrChatChannelListResult, HrChatRemindersResult } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';

const cache = { current: null as unknown as import('@tanstack/react-query').QueryClient };

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-router')>('@tanstack/react-router');
  return {
    ...actual,
    Link: ({ children }: { children?: React.ReactNode }) => <a>{children}</a>,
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

describe('HR Stage 15B attendance & approval reminder controls UI (#7127)', () => {
  it('maintains vi/en i18n parity for Stage 15B reminder keys and command labels', () => {
    expect(Object.keys(viMessages.hrAttendance.chatNotifications).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.chatNotifications).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.chat).sort()).toEqual(
      Object.keys(enMessages.commands.hr.chat).sort(),
    );
  });

  it('renders reminder preview counts, trigger button, and 44px mobile touch targets in vi and en', () => {
    const channelData: HrChatChannelListResult = {
      channels: [
        {
          id: '00000000-0000-0000-0000-000000000001',
          kind: 'telegram',
          label: 'HR Bot',
          enabled: true,
          savedBy: '00000000-0000-0000-0000-000000000002',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      deliveries: [],
    };
    const previewData: HrChatRemindersResult = {
      dryRun: true,
      evaluatedAt: '2026-12-07T02:30:00.000Z',
      dateVn: '2026-12-07',
      quietHours: false,
      workday: true,
      attendanceCandidates: 3,
      attendanceQueued: 0,
      approvalDigestCandidates: 2,
      approvalDigestQueued: 0,
      deduplicated: 1,
      skippedNoChannel: 0,
    };
    cache.current.setQueryData(['hr', 'chat', 'channels', {}], channelData);
    cache.current.setQueryData(['hr', 'chat', 'remindersPreview', {}], previewData);

    const htmlVi = wrap(<HrChatSettingsPanel canManage={true} />, 'vi');
    expect(htmlVi).toContain('Nhắc chấm công &amp; tổng hợp đơn chờ duyệt');
    expect(htmlVi).toContain('Kiểm tra &amp; gửi nhắc chấm công / chờ duyệt ngay');
    expect(htmlVi).toContain('3 nhắc chấm công thiếu, 2 thông báo chờ duyệt (đã chống trùng 1)');
    expect(htmlVi).toContain('max-md:min-h-11');

    const htmlEn = wrap(<HrChatSettingsPanel canManage={true} />, 'en');
    expect(htmlEn).toContain('Attendance &amp; approval digest reminders');
    expect(htmlEn).toContain('Check &amp; send attendance / approval reminders now');
    expect(htmlEn).toContain('3 missing-punch reminder(s), 2 pending approval digest(s) (1 already queued/sent)');

    const hiddenHtml = wrap(<HrChatSettingsPanel canManage={false} />, 'vi');
    expect(hiddenHtml).toBe('');
  });
});
