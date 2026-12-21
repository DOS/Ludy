// SPDX-License-Identifier: AGPL-3.0-only
// Unit checks for the kernel's pushed notification registry (#3736, #4082): event-driven kinds populate PUSH_EVENTS, while cron-triggered kinds (meetings.morning) register their fixed line and app path without an outbox event.
import { describe, expect, it } from 'vitest';
import {
  HR_APPROVAL_WAITING_EVENT,
  HR_APPROVAL_WAITING_KIND,
  HR_ATTENDANCE_REMINDER_EVENT,
  HR_ATTENDANCE_REMINDER_KIND,
  HR_NOTIFYING_EVENTS,
  HR_PAYSLIP_PUBLISHED_EVENT,
  HR_PAYSLIP_PUBLISHED_KIND,
  HR_SHIFT_PUBLISHED_EVENT,
  HR_SHIFT_PUBLISHED_KIND,
  HR_TIMESHEET_PUBLISHED_EVENT,
  HR_TIMESHEET_PUBLISHED_KIND,
  MORNING_KIND,
  SUMMARY_READY_EVENT,
  SUMMARY_READY_KIND,
  TRACKER_ALERT_EVENT,
  TRACKER_ALERT_KIND,
  WEEKLY_KIND,
} from '@ludy/kernel-contract';
import { PUSH_EVENTS, PUSH_KINDS } from '../src/push.ts';

describe('kernel push kinds and events', () => {
  it('registers meetings.summary_ready with its outbox event and meeting path', () => {
    const summary = PUSH_KINDS.get(SUMMARY_READY_KIND);
    expect(summary).toBeDefined();
    expect(summary?.event).toBe(SUMMARY_READY_EVENT);
    expect(summary?.meetingSubject).toBe(true);
    expect(summary?.line).toBe('Bản nháp biên bản đã sẵn sàng để bạn xem');
    expect(summary?.path('acme', { type: 'meetings.meeting', id: '0193b3a0-1c2d-7e4f-8a9b-0c1d2e3f4a5b' })).toBe(
      '/acme/meetings/0193b3a0-1c2d-7e4f-8a9b-0c1d2e3f4a5b',
    );
    expect(summary?.path('acme', { type: null, id: null })).toBe('/acme/meetings');
  });

  it('registers meetings.tracker_alert with its outbox event, a fixed line with no word or count, and the meeting path (#4873)', () => {
    const alert = PUSH_KINDS.get(TRACKER_ALERT_KIND);
    expect(alert).toBeDefined();
    expect(alert?.event).toBe(TRACKER_ALERT_EVENT);
    expect(alert?.meetingSubject).toBe(true);
    expect(alert?.line).toBe('Từ khóa bạn theo dõi có trong biên bản một cuộc họp mới');
    expect(alert?.path('acme', { type: 'meetings.meeting', id: '0193b3a0-1c2d-7e4f-8a9b-0c1d2e3f4a5b' })).toBe('/acme/meetings/0193b3a0-1c2d-7e4f-8a9b-0c1d2e3f4a5b');
    expect(alert?.path('acme', { type: null, id: null })).toBe('/acme/meetings');
  });

  it('registers meetings.morning with a fixed privacy-safe line and meetings path without an outbox event', () => {
    const morning = PUSH_KINDS.get(MORNING_KIND);
    expect(morning).toBeDefined();
    expect(morning?.event).toBeUndefined();
    expect(morning?.line).toBe('Hôm nay bạn có sự kiện trong lịch');
    expect(morning?.path('acme', { type: null, id: null })).toBe('/acme/meetings');
    expect(morning?.path('acme', { type: 'meetings.meeting', id: '0193b3a0-1c2d-7e4f-8a9b-0c1d2e3f4a5b' })).toBe('/acme/meetings');
  });

  it('registers meetings.weekly with a fixed privacy-safe line (no number, no title) and the "this week" card path without an outbox event', () => {
    const weekly = PUSH_KINDS.get(WEEKLY_KIND);
    expect(weekly).toBeDefined();
    expect(weekly?.event).toBeUndefined();
    expect(weekly?.line).toBe('Tổng kết các cuộc họp tuần qua đã sẵn sàng');
    expect(weekly?.line).not.toMatch(/\d/);
    expect(weekly?.path('acme', { type: null, id: null })).toBe('/acme/meetings?tool=digest');
    expect(weekly?.path('acme', { type: 'meetings.meeting', id: '0193b3a0-1c2d-7e4f-8a9b-0c1d2e3f4a5b' })).toBe('/acme/meetings?tool=digest');
  });

  it('registers all 5 content-free hr.* push kinds with static lines, hr app gate, and safe paths (#9727)', () => {
    const id = '0193b3a0-1c2d-7e4f-8a9b-0c1d2e3f4a5b';
    const approval = PUSH_KINDS.get(HR_APPROVAL_WAITING_KIND);
    expect(approval?.event).toBe(HR_APPROVAL_WAITING_EVENT);
    expect(approval?.app).toBe('hr');
    expect(approval?.path('acme', { type: 'hr.leave_request', id })).toBe('/acme/hr/attendance?tab=approvals');

    const reminder = PUSH_KINDS.get(HR_ATTENDANCE_REMINDER_KIND);
    expect(reminder?.event).toBe(HR_ATTENDANCE_REMINDER_EVENT);
    expect(reminder?.app).toBe('hr');
    expect(reminder?.path('acme', { type: null, id: null })).toBe('/acme/hr/my?tab=checkin');

    const timesheet = PUSH_KINDS.get(HR_TIMESHEET_PUBLISHED_KIND);
    expect(timesheet?.event).toBe(HR_TIMESHEET_PUBLISHED_EVENT);
    expect(timesheet?.app).toBe('hr');
    expect(timesheet?.path('acme', { type: 'hr.timesheet_period', id })).toBe(`/acme/hr/my?tab=timesheet&timesheetPeriodId=${id}`);
    expect(timesheet?.path('acme', { type: null, id: null })).toBe('/acme/hr/my?tab=timesheet');

    const shift = PUSH_KINDS.get(HR_SHIFT_PUBLISHED_KIND);
    expect(shift?.event).toBe(HR_SHIFT_PUBLISHED_EVENT);
    expect(shift?.app).toBe('hr');
    expect(shift?.path('acme', { type: null, id: null })).toBe('/acme/hr/my?tab=shifts');

    const payslip = PUSH_KINDS.get(HR_PAYSLIP_PUBLISHED_KIND);
    expect(payslip?.event).toBe(HR_PAYSLIP_PUBLISHED_EVENT);
    expect(payslip?.app).toBe('hr');
    expect(payslip?.path('acme', { type: 'hr.payroll_run', id })).toBe(`/acme/hr/my?tab=payslips&runId=${id}`);
    expect(payslip?.path('acme', { type: null, id: null })).toBe('/acme/hr/my?tab=payslips');
  });

  it('collects only defined outbox event strings in PUSH_EVENTS', () => {
    expect([...PUSH_EVENTS]).toEqual([SUMMARY_READY_EVENT, TRACKER_ALERT_EVENT, ...HR_NOTIFYING_EVENTS]);
    expect(PUSH_EVENTS.has(MORNING_KIND)).toBe(false);
    expect(PUSH_EVENTS.has(WEEKLY_KIND)).toBe(false);
    expect(PUSH_EVENTS.has(undefined as unknown as string)).toBe(false);
  });
});
