// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C): Contract schema tests for HR minutes-copy attachment,
// separate consent notice validation, XOR target scoping, and owner O1 empty-allowlist gate.
import { describe, expect, it } from 'vitest';
import {
  HR_MINUTES_APPROVED_NOTICE_VERSIONS,
  HR_MINUTES_COPY_NOTICE_VERSION,
  contract,
  zHrMinutesAttachSwitch,
  zHrMinutesAttachSwitchState,
  zHrMinutesCopyListInput,
  zHrMinutesCopyView,
  zMeetingsAttachHrInput,
  zMeetingsDetachHrInput,
  zMeetingsHrLinksResult,
  zMeetingsHrStatusInput,
} from '../src/index.ts';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const HASH_A = 'a'.repeat(64);

describe('HR minutes copy contract (#5914)', () => {
  it('exposes org, meetings, and hr RPC routes and locks O1 approved versions empty by default', () => {
    expect(contract.org.hrMinutesAttach.get).toBeDefined();
    expect(contract.org.hrMinutesAttach.set).toBeDefined();
    expect(contract.meetings.minutesHr.list).toBeDefined();
    expect(contract.meetings.minutesHr.attach).toBeDefined();
    expect(contract.meetings.minutesHr.detach).toBeDefined();
    expect(contract.hr.minutesCopy.list).toBeDefined();
    expect(contract.hr.minutesCopy.get).toBeDefined();
    expect(contract.hr.minutesCopy.delete).toBeDefined();
    expect(HR_MINUTES_APPROVED_NOTICE_VERSIONS).toEqual([]);
    expect(Object.isFrozen(HR_MINUTES_APPROVED_NOTICE_VERSIONS)).toBe(true);
    expect(HR_MINUTES_COPY_NOTICE_VERSION).toBe('2026-12-hrm-v1');
  });

  it('validates switch payloads strictly', () => {
    expect(zHrMinutesAttachSwitchState.parse({ enabled: false, legalSignOffReady: false })).toEqual({
      enabled: false,
      legalSignOffReady: false,
    });
    expect(zHrMinutesAttachSwitch.parse({ enabled: true })).toEqual({ enabled: true });
    expect(() => zHrMinutesAttachSwitch.parse({ enabled: true, extra: 1 })).toThrow();
  });

  it('requires explicit confirmation, non-empty subject without NUL bytes, and valid consent metadata on attach', () => {
    const valid = zMeetingsAttachHrInput.parse({
      meetingId: ID_A,
      kind: 'interview',
      targetId: ID_B,
      consentMethod: 'told_at_start',
      consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
      consentSubjectName: 'Nguyen Thi Mai',
      confirmed: true,
    });
    expect(valid.confirmRepeat).toBeUndefined();

    expect(() =>
      zMeetingsAttachHrInput.parse({
        ...valid,
        confirmed: false,
      }),
    ).toThrow();
    expect(() =>
      zMeetingsAttachHrInput.parse({
        ...valid,
        consentSubjectName: 'Mai\u0000',
      }),
    ).toThrow();
    expect(() =>
      zMeetingsAttachHrInput.parse({
        ...valid,
        consentNoticeVersion: ' ',
      }),
    ).toThrow();
    expect(zMeetingsDetachHrInput.parse({ meetingId: ID_A, copyId: ID_B })).toEqual({
      meetingId: ID_A,
      copyId: ID_B,
    });
  });

  it('enforces exact XOR candidateId/employeeId on hr.minutes_copy.list', () => {
    expect(zHrMinutesCopyListInput.parse({ candidateId: ID_A })).toEqual({ candidateId: ID_A });
    expect(zHrMinutesCopyListInput.parse({ employeeId: ID_B })).toEqual({ employeeId: ID_B });
    expect(() => zHrMinutesCopyListInput.parse({})).toThrow();
    expect(() => zHrMinutesCopyListInput.parse({ candidateId: ID_A, employeeId: ID_B })).toThrow();
  });

  it('keeps id-only markers on meetings.minutes.hr_links and validates status/view schemas', () => {
    expect(
      zMeetingsHrLinksResult.parse({
        enabled: true,
        legalSignOffReady: true,
        items: [{ id: ID_A, copyId: ID_B, createdAt: '2026-12-03T01:00:00.000Z' }],
      }).items,
    ).toHaveLength(1);
    expect(() =>
      zMeetingsHrLinksResult.parse({
        enabled: true,
        legalSignOffReady: true,
        items: [{ id: ID_A, copyId: ID_B, createdAt: '2026-12-03T01:00:00.000Z', candidateId: ID_A }],
      }),
    ).toThrow();

    expect(
      zMeetingsHrStatusInput.parse({
        items: [{ copyId: ID_B, meetingId: ID_A, minutesKey: HASH_A, attachedAt: '2026-12-03T01:00:00.000Z' }],
      }).items,
    ).toHaveLength(1);
    expect(
      zHrMinutesCopyView.parse({
        id: ID_A,
        kind: 'interview',
        candidateId: ID_B,
        employeeId: null,
        meetingId: ID_A,
        language: 'vi',
        minutesKey: HASH_A,
        summary: 'Tom tat phong van',
        decisions: ['Chon ung vien'],
        actionItems: [{ title: 'Gui thu moi', who: 'HR', when: 'Thu 6' }],
        feature: 'meetings.summary',
        consentMethod: 'told_at_start',
        consentConfirmedBy: ID_B,
        consentConfirmedByName: 'Lan',
        consentConfirmedAt: '2026-12-03T01:00:00.000Z',
        consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
        consentSubjectName: 'Mai',
        erasedAt: null,
        createdAt: '2026-12-03T01:00:00.000Z',
        updatedAt: '2026-12-03T01:00:00.000Z',
        sourceStatus: 'current',
      }).sourceStatus,
    ).toBe('current');
  });
});
