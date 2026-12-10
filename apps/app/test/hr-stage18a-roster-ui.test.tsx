// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrShiftRosterResult } from '@ludy/kernel-contract';
import { HrShiftsPanel } from '../src/components/hr-shifts-panel.tsx';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: vi.fn() });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
  };
});

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 18 S18-1 Weekly Copy & Publish Roster UI & i18n (#7864)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('maintains vi/en parity for Stage 18 roster copy/publish commands, audit objects, and UI keys', () => {
    expect(Object.keys(viMessages.hrAttendance.shifts).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.shifts).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.shifts.publishStatuses).sort()).toEqual(
      Object.keys(enMessages.hrAttendance.shifts.publishStatuses).sort(),
    );
    for (const msg of [viMessages, enMessages]) {
      expect(msg.commands.hr.shift.roster.copy_week).toBeTruthy();
      expect(msg.commands.hr.shift.roster.publish).toBeTruthy();
      expect(msg.audit.objects.hr.shift_open_slot).toBeTruthy();
      expect(msg.audit.objects.hr.shift_open_claim).toBeTruthy();
      expect(msg.hrAttendance.shifts.copyWeekOpenBtn).toBeTruthy();
      expect(msg.hrAttendance.shifts.publishWeekOpenBtn).toBeTruthy();
      expect(msg.hrAttendance.shifts.publishStatuses.draft).toBeTruthy();
      expect(msg.hrAttendance.shifts.publishStatuses.published).toBeTruthy();
    }
  });

  it('renders draft/published badges and copy/publish triggers in vi and en', () => {
    const monday = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
    const [y, m, d] = monday.split('-').map(Number);
    const dow = new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
    const weekStartNow = new Date(Date.UTC(y!, m! - 1, d! - ((dow + 6) % 7))).toISOString().slice(0, 10);

    const rosterData: HrShiftRosterResult = {
      legalEntityId: '00000000-0000-7000-8000-000000000001',
      weekStart: weekStartNow,
      weekEnd: weekStartNow,
      canManageOrgRoster: true,
      manageableDepartmentIds: [],
      templates: [
        {
          id: '00000000-0000-7000-8000-000000000010',
          legalEntityId: '00000000-0000-7000-8000-000000000001',
          code: 'CA_HC',
          name: 'Ca hành chính',
          startMinute: 480,
          endMinute: 1020,
          breakMinutes: 60,
          graceLateMinutes: 15,
          graceEarlyMinutes: 15,
          crossesMidnight: false,
          durationMinutes: 540,
          archivedAt: null,
          updatedAt: '2027-04-05T00:00:00.000Z',
        },
      ],
      employees: [
        {
          id: '00000000-0000-7000-8000-000000000020',
          displayName: 'Nguyễn Văn An',
          departmentId: null,
          departmentName: null,
        },
      ],
      assignments: [
        {
          id: '00000000-0000-7000-8000-000000000030',
          legalEntityId: '00000000-0000-7000-8000-000000000001',
          employeeId: '00000000-0000-7000-8000-000000000020',
          employeeName: 'Nguyễn Văn An',
          departmentId: null,
          departmentName: null,
          shiftTemplateId: '00000000-0000-7000-8000-000000000010',
          shiftCode: 'CA_HC',
          shiftName: 'Ca hành chính',
          startMinute: 480,
          endMinute: 1020,
          breakMinutes: 60,
          graceLateMinutes: 15,
          graceEarlyMinutes: 15,
          crossesMidnight: false,
          workDate: weekStartNow,
          note: null,
          publishStatus: 'draft',
          publishedAt: null,
          updatedAt: '2027-04-05T00:00:00.000Z',
        },
      ],
      draftCount: 1,
      publishedCount: 0,
      pendingSwapsCount: 0,
    };

    cache.current.setQueryData(
      ['hr', 'shifts', 'roster', 'get', { legalEntityId: '00000000-0000-7000-8000-000000000001', weekStart: weekStartNow }],
      rosterData,
    );
    cache.current.setQueryData(
      ['hr', 'shifts', 'swaps', 'list', { legalEntityId: '00000000-0000-7000-8000-000000000001' }],
      { legalEntityId: '00000000-0000-7000-8000-000000000001', swaps: [] },
    );

    const viHtml = wrap(
      <HrShiftsPanel legalEntityId="00000000-0000-7000-8000-000000000001" canManageOrgRoster={true} />,
      'vi',
    );
    expect(viHtml).toContain('data-testid="hr-shifts-copy-open"');
    expect(viHtml).toContain('data-testid="hr-shifts-publish-open"');
    expect(viHtml).toContain('data-testid="hr-shifts-publish-counts"');
    expect(viHtml).toContain('Nháp');

    const enHtml = wrap(
      <HrShiftsPanel legalEntityId="00000000-0000-7000-8000-000000000001" canManageOrgRoster={true} />,
      'en',
    );
    expect(enHtml).toContain('Copy week');
    expect(enHtml).toContain('Publish week');
    expect(enHtml).toContain('Draft');
  });
});
