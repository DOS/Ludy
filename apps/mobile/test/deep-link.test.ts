// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { parseNativePushRoute } from '../src/push/deep-link.ts';

const MEETING_ID = '01950000-0000-7000-8000-000000000042';
const PERIOD_ID = '01950000-0000-7000-8000-000000000101';
const RUN_ID = '01950000-0000-7000-8000-000000000202';
const EMPLOYEE_ID = '01950000-0000-7000-8000-000000000303';

describe('parseNativePushRoute for /<slug>/meetings/<uuid>', () => {
  it('parses valid meeting deep-link paths with normalized orgSlug and lowercase UUID', () => {
    expect(parseNativePushRoute({ path: `/Cong-Ty-A/meetings/${MEETING_ID.toUpperCase()}` })).toEqual({
      kind: 'meeting',
      orgSlug: 'cong-ty-a',
      meetingId: MEETING_ID,
    });

    expect(parseNativePushRoute({ path: `  /o/acme-co/meetings/${MEETING_ID}?tab=minutes  ` })).toEqual({
      kind: 'meeting',
      orgSlug: 'acme-co',
      meetingId: MEETING_ID,
    });
  });

  it('rejects malformed meeting UUIDs, extra path segments, external URLs, and path traversal/injection attempts', () => {
    expect(parseNativePushRoute({ path: '/acme/meetings' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/meetings/not-a-uuid' })).toBeNull();
    expect(parseNativePushRoute({ path: `/acme/meetings/${MEETING_ID}/transcript` })).toBeNull();
    expect(parseNativePushRoute({ path: `https://evil.example/acme/meetings/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `//evil.example/o/acme/meetings/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `/acme/../other/meetings/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `/acme/%2e%2e/other/meetings/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `/acme\\other/meetings/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `/acme/meetings\n/${MEETING_ID}` })).toBeNull();
    expect(parseNativePushRoute({ path: `/acme/meetings/${MEETING_ID}\r\nfoo` })).toBeNull();
  });
});

describe('parseNativePushRoute for safe HR deep-links (issue #9617)', () => {
  it('parses /(o/)?<slug>/hr/my tabs, timesheetPeriodId, and runId', () => {
    expect(parseNativePushRoute({ path: '/Cong-Ty-A/hr/my' })).toEqual({
      kind: 'hr',
      orgSlug: 'cong-ty-a',
      tab: 'attendance',
      attendanceSection: 'checkin',
    });

    expect(parseNativePushRoute({ path: '/o/acme-co/hr/my?tab=checkin' })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'attendance',
      attendanceSection: 'checkin',
    });

    expect(parseNativePushRoute({ path: '/acme-co/hr/my?tab=shifts' })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'attendance',
      attendanceSection: 'checkin',
    });

    expect(parseNativePushRoute({ path: '/acme-co/hr/my?tab=corrections' })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'attendance',
      attendanceSection: 'corrections',
    });

    expect(parseNativePushRoute({ path: '/acme-co/hr/my?tab=timesheet' })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'attendance',
      attendanceSection: 'timesheet',
    });

    expect(parseNativePushRoute({ path: `/o/acme-co/hr/my?timesheetPeriodId=${PERIOD_ID.toUpperCase()}` })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'attendance',
      attendanceSection: 'timesheet',
      timesheetPeriodId: PERIOD_ID,
    });

    expect(parseNativePushRoute({ path: `/acme-co/hr/my?runId=${RUN_ID.toUpperCase()}` })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'payslips',
      runId: RUN_ID,
    });
  });

  it('parses /hr/attendance, /hr/payroll, and /hr/employees routes', () => {
    expect(parseNativePushRoute({ path: '/acme-co/hr/attendance' })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'attendance',
      attendanceSection: 'checkin',
    });

    expect(parseNativePushRoute({ path: '/o/acme-co/hr/attendance?tab=approvals' })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'team',
    });

    expect(
      parseNativePushRoute({
        path: `/acme-co/hr/attendance?tab=timesheet&timesheetPeriodId=${PERIOD_ID}`,
      }),
    ).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'attendance',
      attendanceSection: 'timesheet',
      timesheetPeriodId: PERIOD_ID,
    });

    expect(parseNativePushRoute({ path: '/acme-co/hr/payroll' })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'payslips',
    });

    expect(parseNativePushRoute({ path: `/o/acme-co/hr/payroll?runId=${RUN_ID}` })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'payslips',
      runId: RUN_ID,
    });

    expect(parseNativePushRoute({ path: '/acme-co/hr/employees' })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'team',
    });

    expect(
      parseNativePushRoute({
        path: `/acme-co/hr/employees?employeeId=${EMPLOYEE_ID.toUpperCase()}&tab=contracts`,
      }),
    ).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'team',
      employeeId: EMPLOYEE_ID,
    });
  });

  it('strictly rejects unknown /hr paths, invalid UUIDs, external URLs, traversal, backslashes, and control chars', () => {
    expect(parseNativePushRoute({ path: '/acme/hr' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/unknown' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/settings' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/my/extra' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/my?tab=unknown' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/attendance?tab=admin' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/my?timesheetPeriodId=not-a-uuid' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/my?timesheetPeriodId=' })).toBeNull();
    expect(
      parseNativePushRoute({
        path: `/acme/hr/my?timesheetPeriodId=${PERIOD_ID}&timesheetPeriodId=bad`,
      }),
    ).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/my?runId=12345' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/payroll?runId=bad' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/employees?employeeId=1' })).toBeNull();
    expect(parseNativePushRoute({ path: 'https://evil.example/acme/hr/my' })).toBeNull();
    expect(parseNativePushRoute({ path: '//evil.example/o/acme/hr/my' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme//hr/my' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/./hr/my' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/../other/hr/my' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/%2e%2e/other/hr/my' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/%2fother/hr/my' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme\\other/hr/my' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/my\r\n' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr/my\t' })).toBeNull();
    expect(parseNativePushRoute({ path: '/acme/hr\u0000/my' })).toBeNull();
  });

  it('supports explicit hr.* kind fallbacks when path is absent while remaining fail-closed on malformed path (#9727)', () => {
    expect(parseNativePushRoute({ kind: 'hr.approval_waiting', orgSlug: 'Cong-Ty-A' })).toEqual({
      kind: 'hr',
      orgSlug: 'cong-ty-a',
      tab: 'team',
    });

    expect(parseNativePushRoute({ kind: 'hr.attendance_reminder', orgSlug: 'acme-co' })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'attendance',
      attendanceSection: 'checkin',
    });

    expect(parseNativePushRoute({ kind: 'hr.shift_published', orgSlug: 'acme-co' })).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'attendance',
      attendanceSection: 'checkin',
    });

    expect(
      parseNativePushRoute({
        kind: 'hr.timesheet_published',
        orgSlug: 'acme-co',
        subjectId: PERIOD_ID.toUpperCase(),
      }),
    ).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'attendance',
      attendanceSection: 'timesheet',
      timesheetPeriodId: PERIOD_ID,
    });

    expect(
      parseNativePushRoute({
        kind: 'hr.payslip_published',
        orgSlug: 'acme-co',
        subjectId: RUN_ID.toUpperCase(),
      }),
    ).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'payslips',
      runId: RUN_ID,
    });

    expect(
      parseNativePushRoute({
        kind: 'hr.payslip_published',
        orgSlug: 'acme-co',
        subjectId: 'not-a-uuid',
      }),
    ).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'payslips',
    });

    // When path is present, routeFromPath takes precedence and rejects tampered/malformed paths.
    expect(
      parseNativePushRoute({
        kind: 'hr.payslip_published',
        orgSlug: 'acme-co',
        subjectId: RUN_ID,
        path: `/acme-co/hr/my?tab=payslips&runId=${RUN_ID}`,
      }),
    ).toEqual({
      kind: 'hr',
      orgSlug: 'acme-co',
      tab: 'payslips',
      runId: RUN_ID,
    });

    expect(
      parseNativePushRoute({
        kind: 'hr.payslip_published',
        orgSlug: 'acme-co',
        subjectId: RUN_ID,
        path: 'https://evil.example/acme-co/hr/my?tab=payslips',
      }),
    ).toBeNull();
  });
});
