// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { PayrollPromptLeakError, reviewAttendanceAnomalies } from '../src/index.ts';

const SAMPLE_ANOMALIES = [
  {
    logId: '00000000-0000-7000-8000-000000000001',
    employeeId: '00000000-0000-7000-8000-000000000101',
    employeeName: 'Nguyễn Thị Lan',
    workDate: '2026-11-20',
    kind: 'missing_checkout' as const,
    workedMinutes: null,
  },
  {
    logId: '00000000-0000-7000-8000-000000000002',
    employeeId: '00000000-0000-7000-8000-000000000102',
    employeeName: 'Trần Văn Minh',
    workDate: '2026-11-22',
    kind: 'weekend_work' as const,
    workedMinutes: 480,
  },
];

describe('HR Stage 5C attendance coworker Ly (#4447)', () => {
  it('returns deterministic Vietnamese summary without calling AI when off or budget exhausted', async () => {
    let called = false;
    const offRes = await reviewAttendanceAnomalies(
      { month: '2026-11', language: 'vi', anomalies: SAMPLE_ANOMALIES },
      { generate: null, aiDisabledReason: 'off' },
    );
    expect(offRes.ai).toEqual({ ok: false, reason: 'off' });
    expect(offRes.summary).toContain('2026-11');
    expect(offRes.highlights.length).toBe(2);
    expect(called).toBe(false);

    const emptyRes = await reviewAttendanceAnomalies(
      { month: '2026-11', language: 'en', anomalies: [] },
      {
        generate: async () => {
          called = true;
          return { output: null };
        },
      },
    );
    expect(called).toBe(false);
    expect(emptyRes.summary).toContain('No attendance anomalies');
  });

  it('pseudonymizes employee names into E1..En before sending prompt and restores names cleanly', async () => {
    let seenPrompt = '';
    const res = await reviewAttendanceAnomalies(
      { month: '2026-11', language: 'vi', anomalies: SAMPLE_ANOMALIES },
      {
        generate: async ({ prompt }) => {
          seenPrompt = prompt;
          const parsed = JSON.parse(prompt) as { items: Array<{ alias: string; kind: string }> };
          const missingAlias = parsed.items.find((i) => i.kind === 'missing_checkout')?.alias ?? 'E1';
          const weekendAlias = parsed.items.find((i) => i.kind === 'weekend_work')?.alias ?? 'E2';
          return {
            output: {
              summary: 'Tháng 2026-11 có 2 bất thường cần rà soát trước khi chốt công.',
              highlights: [
                `${missingAlias} cần bổ sung giờ check-out ngày 2026-11-20.`,
                `${weekendAlias} có ca làm Chủ nhật 2026-11-22.`,
              ],
            },
          };
        },
      },
    );

    expect(seenPrompt).not.toContain('Nguyễn Thị Lan');
    expect(seenPrompt).not.toContain('Trần Văn Minh');
    expect(seenPrompt).toContain('E1');
    expect(seenPrompt).toContain('E2');
    expect(res.ai).toEqual({ ok: true, reason: 'ok' });
    expect(res.highlights.join('\n')).toContain('Nguyễn Thị Lan');
    expect(res.highlights.join('\n')).toContain('Trần Văn Minh');
  });

  it('refuses ungrounded invented numbers or markdown noise and degrades cleanly', async () => {
    const res = await reviewAttendanceAnomalies(
      { month: '2026-11', language: 'en', anomalies: SAMPLE_ANOMALIES },
      {
        generate: async () => ({
          output: {
            summary: 'There are 999 anomalies costing 5000000 VND this month.',
            highlights: [],
          },
        }),
      },
    );
    expect(res.ai).toEqual({ ok: false, reason: 'refused' });
    expect(res.summary).not.toContain('999');
  });

  it('never leaks raw PII into prompt and guards via PayrollPromptLeakError', async () => {
    const sneaky = [
      {
        logId: '00000000-0000-7000-8000-000000000009',
        employeeId: '00000000-0000-7000-8000-000000000109',
        employeeName: 'Alice Secret',
        workDate: 'Alice Secret 2026-11-20',
        kind: 'short_day' as const,
        workedMinutes: 60,
      },
    ];
    await expect(
      reviewAttendanceAnomalies(
        { month: '2026-11', language: 'en', anomalies: sneaky },
        { generate: async () => ({ output: null }) },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    // Accentless / NFKD leak in model output is refused cleanly
    const accentLeak = await reviewAttendanceAnomalies(
      { month: '2026-11', language: 'vi', anomalies: SAMPLE_ANOMALIES },
      {
        generate: async () => ({
          output: {
            summary: 'Nguyen Thi Lan thiếu check-out trong tháng 2026-11.',
            highlights: [],
          },
        }),
      },
    );
    expect(accentLeak.ai).toEqual({ ok: false, reason: 'refused' });
    expect(accentLeak.summary).not.toContain('Nguyen Thi Lan');
  });

  it('summarizes out_of_zone anomalies deterministically when AI is off and pseudonymizes distanceMeters when AI is on (#5423)', async () => {
    const outOfZoneAnomalies = [
      {
        logId: '00000000-0000-7000-8000-000000000010',
        employeeId: '00000000-0000-7000-8000-000000000110',
        employeeName: 'Lê Hoàng Phúc',
        workDate: '2026-11-25',
        kind: 'out_of_zone' as const,
        workedMinutes: 480,
        distanceMeters: 640,
        exceptionStatus: 'pending' as const,
      },
    ];

    const fallback = await reviewAttendanceAnomalies(
      { month: '2026-11', language: 'vi', anomalies: outOfZoneAnomalies },
      { generate: null, aiDisabledReason: 'off' },
    );
    expect(fallback.ai).toEqual({ ok: false, reason: 'off' });
    expect(fallback.summary).toContain('1 lượt ngoài vùng chấm công quy định chờ duyệt');
    expect(fallback.highlights[0]).toContain('Lê Hoàng Phúc');
    expect(fallback.highlights[0]).toContain('640m');

    let capturedPrompt = '';
    const aiRes = await reviewAttendanceAnomalies(
      { month: '2026-11', language: 'vi', anomalies: outOfZoneAnomalies },
      {
        generate: async ({ prompt }) => {
          capturedPrompt = prompt;
          return {
            output: {
              summary: 'Tháng 2026-11 có 1 bất thường ngoài vùng chấm công cần quản lý xem xét duyệt ngoại lệ.',
              highlights: ['E1 chấm công ngày 2026-11-25 cách văn phòng 640m, đang chờ duyệt ngoại lệ.'],
            },
          };
        },
      },
    );
    expect(capturedPrompt).not.toContain('Lê Hoàng Phúc');
    expect(capturedPrompt).toContain('"distanceMeters":640');
    expect(aiRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiRes.highlights[0]).toContain('Lê Hoàng Phúc');
  });

  it('triages pending attendance corrections with clean-match counts and strict P1 pseudonymization (#6009)', async () => {
    const pendingCorrections = [
      {
        requestId: '00000000-0000-7000-8000-000000000201',
        employeeId: '00000000-0000-7000-8000-000000000101',
        employeeName: 'Nguyễn Thị Lan',
        attendanceDate: '2026-11-20',
        kind: 'client_visit' as const,
        status: 'pending_final',
        matchesApprovedShift: true,
        matchesApprovedTrip: true,
        cleanMatch: true,
      },
      {
        requestId: '00000000-0000-7000-8000-000000000202',
        employeeId: '00000000-0000-7000-8000-000000000102',
        employeeName: 'Trần Văn Minh',
        attendanceDate: '2026-11-21',
        kind: 'missed_checkout' as const,
        status: 'pending_l1',
        matchesApprovedShift: false,
        matchesApprovedTrip: false,
        cleanMatch: false,
      },
    ];

    const fallback = await reviewAttendanceAnomalies(
      { month: '2026-11', language: 'vi', anomalies: [], pendingCorrections },
      { generate: null, aiDisabledReason: 'off' },
    );
    expect(fallback.ai).toEqual({ ok: false, reason: 'off' });
    expect(fallback.summary).toContain('2');
    expect(fallback.summary).toContain('1');
    expect(fallback.highlights.join('\n')).toContain('Nhóm đơn sạch (1)');
    expect(fallback.highlights.join('\n')).toContain('Nhóm cần đối chiếu thêm (1)');

    let capturedPrompt = '';
    const aiOut = await reviewAttendanceAnomalies(
      { month: '2026-11', language: 'en', anomalies: [], pendingCorrections },
      {
        generate: async ({ prompt }) => {
          capturedPrompt = prompt;
          return {
            output: {
              summary: '2 pending attendance corrections for 2026-11 (1 matches approved shift/trip).',
              highlights: [
                'E1 client_visit on 2026-11-20 matches approved trip and shift.',
                'E2 missed_checkout on 2026-11-21 needs manual verification.',
              ],
            },
          };
        },
      },
    );
    expect(capturedPrompt).not.toContain('Nguyễn Thị Lan');
    expect(capturedPrompt).not.toContain('Trần Văn Minh');
    expect(capturedPrompt).toContain('"cleanMatch":true');
    expect(aiOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiOut.highlights.join('\n')).not.toContain('E1');
    expect(aiOut.highlights.join('\n')).not.toContain('E2');
    expect(aiOut.highlights.join('\n')).toContain('Nguyễn Thị Lan');
    expect(aiOut.highlights.join('\n')).toContain('Trần Văn Minh');
  });

  it('narrates annual YTD OT cap alerts and compensatory workday overlaps with strict P1 pseudonymization (#6513)', async () => {
    const ytdOvertimeAlerts = [
      {
        employeeId: '00000000-0000-7000-8000-000000000301',
        employeeName: 'Phạm Quốc Bảo',
        ytdHours: '175',
        annualCapHours: 200 as const,
        percentOfCap: 87.5,
        level: 'near_cap' as const,
      },
    ];
    const compensatoryWorkdayOverlaps = [
      {
        employeeId: '00000000-0000-7000-8000-000000000302',
        employeeName: 'Hoàng Ngọc Diệp',
        workDate: '2026-11-22',
        label: 'Làm bù lễ',
        source: 'leave_request' as const,
      },
    ];

    const fallback = await reviewAttendanceAnomalies(
      {
        month: '2026-11',
        language: 'vi',
        anomalies: [],
        annualCapHours: 200,
        ytdOvertimeAlerts,
        compensatoryWorkdayOverlaps,
      },
      { generate: null, aiDisabledReason: 'off' },
    );
    expect(fallback.ai).toEqual({ ok: false, reason: 'off' });
    expect(fallback.summary).toContain('200h');
    expect(fallback.highlights.join('\n')).toContain('Phạm Quốc Bảo');
    expect(fallback.highlights.join('\n')).toContain('Hoàng Ngọc Diệp');

    let capturedPrompt = '';
    const aiOut = await reviewAttendanceAnomalies(
      {
        month: '2026-11',
        language: 'en',
        anomalies: [],
        annualCapHours: 200,
        ytdOvertimeAlerts,
        compensatoryWorkdayOverlaps,
      },
      {
        generate: async ({ prompt }) => {
          capturedPrompt = prompt;
          return {
            output: {
              summary: '1 employee at 87.5% of 200h annual OT cap and 1 compensatory workday overlap on 2026-11-22.',
              highlights: [
                'E1 YTD overtime reached 175h/200h (87.5%).',
                'E2 has a leave overlap on 2026-11-22.',
              ],
            },
          };
        },
      },
    );
    expect(capturedPrompt).not.toContain('Phạm Quốc Bảo');
    expect(capturedPrompt).not.toContain('Hoàng Ngọc Diệp');
    expect(capturedPrompt).toContain('"annualCapHours":200');
    expect(aiOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiOut.highlights.join('\n')).not.toContain('E1');
    expect(aiOut.highlights.join('\n')).not.toContain('E2');
    expect(aiOut.highlights.join('\n')).toContain('Phạm Quốc Bảo');
    expect(aiOut.highlights.join('\n')).toContain('Hoàng Ngọc Diệp');
  });

  it('summarizes Stage 12D attendance machine import anomaly clusters with strict E1..En pseudonymization (#6673)', async () => {
    const importAnomalies = [
      {
        rowNumber: 2,
        employeeId: '00000000-0000-7000-8000-000000000401',
        employeeName: 'Nguyễn Thị Mai',
        workDate: '2026-11-20',
        kind: 'missing_checkout' as const,
      },
      {
        rowNumber: 3,
        employeeId: null,
        employeeName: null,
        workDate: '2026-11-20',
        kind: 'unmatched_code' as const,
      },
      {
        rowNumber: 4,
        employeeId: '00000000-0000-7000-8000-000000000402',
        employeeName: 'Trần Hữu Lộc',
        workDate: '2026-11-21',
        kind: 'exceeds_24h' as const,
      },
      {
        rowNumber: 5,
        employeeId: '00000000-0000-7000-8000-000000000402',
        employeeName: 'Trần Hữu Lộc',
        workDate: '2026-10-15',
        kind: 'locked_period' as const,
      },
    ];

    const fallback = await reviewAttendanceAnomalies(
      { month: '2026-11', language: 'vi', anomalies: [], importAnomalies },
      { generate: null, aiDisabledReason: 'off' },
    );
    expect(fallback.ai).toEqual({ ok: false, reason: 'off' });
    expect(fallback.summary).toContain('thiếu check-out');
    expect(fallback.summary).toContain('chưa khớp');
    expect(fallback.summary).toContain('24 giờ');
    expect(fallback.summary).toContain('kỳ lương đã khóa');
    expect(fallback.highlights.join('\n')).toContain('Nguyễn Thị Mai');
    expect(fallback.highlights.join('\n')).toContain('Trần Hữu Lộc');

    let capturedPrompt = '';
    const aiOut = await reviewAttendanceAnomalies(
      { month: '2026-11', language: 'vi', anomalies: [], importAnomalies },
      {
        generate: async ({ prompt }) => {
          capturedPrompt = prompt;
          const parsed = JSON.parse(prompt) as {
            importAnomalies: Array<{ alias?: string; kind: string; rowNumber: number }>;
          };
          const missingAlias = parsed.importAnomalies.find((i) => i.kind === 'missing_checkout')?.alias ?? 'E1';
          const over24Alias = parsed.importAnomalies.find((i) => i.kind === 'exceeds_24h')?.alias ?? 'E2';
          return {
            output: {
              summary: 'Tệp chấm công tháng 2026-11 có 4 cảnh báo cần rà soát trước khi ghi nhận.',
              highlights: [
                `${missingAlias} thiếu check-out ngày 2026-11-20.`,
                `${over24Alias} có dòng vượt 24 giờ và 1 dòng kỳ lương đã khóa.`,
              ],
            },
          };
        },
      },
    );
    expect(capturedPrompt).not.toContain('Nguyễn Thị Mai');
    expect(capturedPrompt).not.toContain('Trần Hữu Lộc');
    expect(capturedPrompt).toContain('"importAnomaliesTotal":4');
    expect(aiOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiOut.highlights.join('\n')).toContain('Nguyễn Thị Mai');
    expect(aiOut.highlights.join('\n')).toContain('Trần Hữu Lộc');
  });
});
