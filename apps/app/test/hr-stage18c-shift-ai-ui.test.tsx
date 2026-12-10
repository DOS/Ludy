// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI & i18n parity tests for Stage 18 S18-3 (#7866): Ly weekly shift schedule check panel.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HrShiftScheduleAiResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'org-18c' }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  const qc = new QueryClient();
  const makeOrpcProxy = (path: readonly string[] = []): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: async () => null,
          });
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: vi.fn() });
        }
        if (prop === 'key') return () => [...path];
        return makeOrpcProxy([...path, prop]);
      },
    });
  return {
    queryClient: qc,
    orpc: makeOrpcProxy(),
    client: {
      hr: {
        shifts: {
          aiScheduleCheck: vi.fn(),
        },
      },
    },
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    isStepUpRequired: () => false,
  };
});

const { HrShiftScheduleAiPanel } = await import('../src/components/hr-shift-schedule-ai-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { queryClient } = await import('../src/lib/api.ts');

const SAMPLE_RESULT: HrShiftScheduleAiResult = {
  status: 'off',
  usedAi: false,
  tainted: true,
  legalEntityId: '00000000-0000-7000-8000-000000000001',
  weekStart: '2026-12-07',
  weekEnd: '2026-12-13',
  summary:
    'Tuần 2026-12-07 đến 2026-12-13: 5 ca phân công (2 nháp, 3 đã phát hành), 1 ca trống chưa đủ (1 chờ duyệt), 1 lỗi nghỉ < 12 giờ, 2 ca đêm, 1 nhân sự gần/vượt trần OT năm.',
  highlights: [
    'E1: có 1 lần nghỉ giữa ca dưới 12 giờ.',
    'E1: làm thêm năm đạt 170/200 giờ (85% trần năm).',
  ],
  nextActions: ['Kiểm tra 1 ca nghỉ giữa ca dưới 12 giờ và điều chỉnh trước khi phát hành.'],
  deterministicSummary:
    'Tuần 2026-12-07 đến 2026-12-13: 5 ca phân công (2 nháp, 3 đã phát hành).',
  counts: {
    weekStart: '2026-12-07',
    weekEnd: '2026-12-13',
    totalEmployees: 2,
    totalMatchingEmployees: 2,
    truncated: false,
    totalAssignments: 5,
    draftCount: 2,
    publishedCount: 3,
    openSlotsCount: 1,
    unfilledSlotsCount: 1,
    pendingOpenClaimsCount: 1,
    restConflictCount: 1,
    nightShiftCount: 2,
    nightImbalanceCount: 1,
    nearOtCapCount: 1,
    exceedsOtCapCount: 0,
  },
  employees: [
    {
      alias: 'E1',
      employeeId: '00000000-0000-7000-8000-000000000101',
      displayName: 'Nguyễn Văn An',
      departmentName: 'Vận hành',
      shiftCount: 4,
      draftCount: 2,
      nightShiftCount: 2,
      restConflictCount: 1,
      annualOtHoursUsed: 170,
      annualOtLimitHours: 200,
      otCapPercent: 85,
      nearOtCap: true,
      exceedsOtCap: false,
      shiftCodes: ['CA_CHIEU', 'CA_SANG', 'CA_DEM'],
      dates: ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'],
    },
    {
      alias: 'E2',
      employeeId: '00000000-0000-7000-8000-000000000102',
      displayName: 'Trần Thị Bình',
      departmentName: 'Vận hành',
      shiftCount: 1,
      draftCount: 0,
      nightShiftCount: 0,
      restConflictCount: 0,
      annualOtHoursUsed: 20,
      annualOtLimitHours: 200,
      otCapPercent: 10,
      nearOtCap: false,
      exceedsOtCap: false,
      shiftCodes: ['CA_HC'],
      dates: ['2026-12-07'],
    },
  ],
  openSlots: [
    {
      workDate: '2026-12-11',
      shiftCode: 'CA_SANG',
      slotsNeeded: 1,
      remainingSlots: 1,
      pendingClaimsCount: 1,
    },
  ],
  totalCount: 2,
  truncated: false,
  promptTruncated: false,
};

function renderWithLocale(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 18 S18-3 Ly shift schedule check UI (#7866)', () => {
  it('maintains vi/en parity for hrAttendance.shifts.scheduleAi, aiMeter, and commands.hr.shift', () => {
    expect(Object.keys(viMessages.hrAttendance.shifts.scheduleAi).sort()).toEqual(
      Object.keys(en.hrAttendance.shifts.scheduleAi).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.shifts.scheduleAi.status).sort()).toEqual(
      Object.keys(en.hrAttendance.shifts.scheduleAi.status).sort(),
    );
    expect(Object.keys(viMessages.hrAttendance.shifts.scheduleAi.counts).sort()).toEqual(
      Object.keys(en.hrAttendance.shifts.scheduleAi.counts).sort(),
    );

    expect(viMessages.aiMeter.features.hr_shift_schedule_check).toBeTruthy();
    expect(en.aiMeter.features.hr_shift_schedule_check).toBeTruthy();

    expect(viMessages.commands.hr.shift.schedule_ai).toBeTruthy();
    expect(en.commands.hr.shift.schedule_ai).toBeTruthy();
    expect(viMessages.commands.hr.shift.schedule_ai_source).toBeTruthy();
    expect(en.commands.hr.shift.schedule_ai_source).toBeTruthy();
  });

  it('renders HrShiftScheduleAiPanel with E1..En local alias badges, 44px touch targets, and truncation notices', () => {
    queryClient.clear();
    const viHtml = renderWithLocale(
      'vi',
      <HrShiftScheduleAiPanel weekStart="2026-12-07" initialResultOverride={SAMPLE_RESULT} />,
    ).replaceAll('&amp;', '&');
    expect(viHtml).toContain('hr-shift-schedule-ai-panel');
    expect(viHtml).toContain('hr-shift-schedule-ai-btn');
    expect(viHtml).toContain('hr-shift-schedule-ai-result');
    expect(viHtml).toContain('hr-shift-schedule-ai-next-actions');
    expect(viHtml).toContain('max-md:min-h-11');
    expect(viHtml).toContain('E1: Nguyễn Văn An');
    expect(viHtml).toContain('E2: Trần Thị Bình');
    expect(viHtml).toContain(viMessages.hrAttendance.shifts.scheduleAi.advisoryNote);

    const enHtml = renderWithLocale(
      'en',
      <HrShiftScheduleAiPanel
        weekStart="2026-12-07"
        initialResultOverride={{
          ...SAMPLE_RESULT,
          truncated: true,
          promptTruncated: true,
          totalCount: 250,
          counts: { ...SAMPLE_RESULT.counts, totalMatchingEmployees: 250, truncated: true },
        }}
      />,
    ).replaceAll('&amp;', '&');
    expect(enHtml).toContain(en.hrAttendance.shifts.scheduleAi.title);
    expect(enHtml).toContain(en.hrAttendance.shifts.scheduleAi.advisoryNote);
    expect(enHtml).toContain('hr-shift-schedule-ai-truncated');
    expect(enHtml).toContain('hr-shift-schedule-ai-prompt-truncated');
  });
});
