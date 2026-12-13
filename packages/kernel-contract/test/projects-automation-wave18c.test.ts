// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18C Slice 1 (#8594, Refs #8593): Contract unit tests for post_comms_message action,
// live SLA watchdog summary schemas, simulate previewMessage, and eSign acceptance bridge schemas.
import { describe, expect, it } from 'vitest';
import {
  PROJECT_AUTOMATION_COMMS_MESSAGE_MAX,
  PROJECT_AUTOMATION_MEETING_TRIGGER_ACTION_TYPES,
  PROJECT_AUTOMATION_PROJECT_LEVEL_TRIGGER_ACTION_TYPES,
  PROJECT_AUTOMATION_SLA_TRIAGE_HOURS_DEFAULT,
  projectAutomationMeetingRuleProblem,
  projectAutomationProjectLevelRuleProblem,
  zProjectAutomationAction,
  zProjectAutomationRecordEsignCompletedInput,
  zProjectAutomationSimulateResult,
  zProjectAutomationSlaSummaryInput,
  zProjectAutomationSlaSummaryResult,
} from '../src/projects-automations.ts';

const ID_A = '01900000-0000-7000-8000-000000000001';
const ID_B = '01900000-0000-7000-8000-000000000002';
const ID_C = '01900000-0000-7000-8000-000000000003';

describe('Wave 18C Slice 1 automation contracts (#8594)', () => {
  it('validates post_comms_message action and allows it on task, project-level, and meeting triggers', () => {
    const parsed = zProjectAutomationAction.safeParse({
      type: 'post_comms_message',
      messageTemplate: '  Cảnh báo {{task.key}} - {{task.title}} quá hạn {{overdue.days}} ngày  ',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.type === 'post_comms_message') {
      expect(parsed.data.messageTemplate).toBe('Cảnh báo {{task.key}} - {{task.title}} quá hạn {{overdue.days}} ngày');
    }

    expect(
      zProjectAutomationAction.safeParse({ type: 'post_comms_message', messageTemplate: '   ' }).success,
    ).toBe(false);
    expect(
      zProjectAutomationAction.safeParse({
        type: 'post_comms_message',
        messageTemplate: 'x'.repeat(PROJECT_AUTOMATION_COMMS_MESSAGE_MAX + 1),
      }).success,
    ).toBe(false);

    expect(PROJECT_AUTOMATION_PROJECT_LEVEL_TRIGGER_ACTION_TYPES).toContain('post_comms_message');
    expect(PROJECT_AUTOMATION_MEETING_TRIGGER_ACTION_TYPES).toContain('post_comms_message');
    expect(
      projectAutomationProjectLevelRuleProblem('milestone.completed', [], [{ type: 'post_comms_message' }]),
    ).toBeNull();
    expect(
      projectAutomationProjectLevelRuleProblem(
        'goal.health_changed',
        [{ field: 'goal_health' }],
        [{ type: 'post_comms_message' }],
      ),
    ).toBeNull();
    expect(
      projectAutomationMeetingRuleProblem('meeting.minutes_published', [], [{ type: 'post_comms_message' }]),
    ).toBeNull();
  });

  it('validates SLA watchdog summary input/output and optional simulate previewMessage', () => {
    const defaultInput = zProjectAutomationSlaSummaryInput.parse({ projectId: ID_A });
    expect(defaultInput).toEqual({
      projectId: ID_A,
      triageSlaHours: PROJECT_AUTOMATION_SLA_TRIAGE_HOURS_DEFAULT,
    });

    expect(zProjectAutomationSlaSummaryInput.safeParse({ projectId: ID_A, triageSlaHours: 0 }).success).toBe(false);
    expect(zProjectAutomationSlaSummaryInput.safeParse({ projectId: ID_A, triageSlaHours: 169 }).success).toBe(false);

    const summary = zProjectAutomationSlaSummaryResult.safeParse({
      projectId: ID_A,
      overdueTasksCount: 3,
      overdue2dCount: 1,
      unassignedUrgentTasksCount: 1,
      pendingTriageCount: 2,
      pendingTriageBreachingSlaCount: 1,
      triageSlaHours: 4,
      activeSlaRulesCount: 2,
      hasCommsEscalationRule: true,
      breachedItems: [
        {
          id: ID_B,
          kind: 'task',
          title: 'Hoàn thiện hồ sơ nghiệm thu',
          priority: 'urgent',
          ageHours: 72,
          overdueDays: 3,
        },
      ],
    });
    expect(summary.success).toBe(true);

    const sim = zProjectAutomationSimulateResult.safeParse({
      evaluatedCount: 1,
      matchedCount: 1,
      truncated: false,
      matches: [{ taskId: ID_B, key: 'PRJ-1', title: 'Kiểm tra SLA', status: 'in_progress', priority: 'urgent' }],
      plannedActions: [
        {
          type: 'post_comms_message',
          tier: 1,
          previewMessage: 'Cảnh báo PRJ-1 Kiểm tra SLA',
        },
      ],
    });
    expect(sim.success).toBe(true);
  });

  it('validates projects.automation.record_esign_completed input', () => {
    const valid = zProjectAutomationRecordEsignCompletedInput.safeParse({
      projectId: ID_A,
      envelopeId: ID_B,
      eventId: ID_C,
      certificateCode: 'SIGN-2027-ACCEPT-01',
    });
    expect(valid.success).toBe(true);

    const withoutCode = zProjectAutomationRecordEsignCompletedInput.safeParse({
      projectId: ID_A,
      envelopeId: ID_B,
      eventId: ID_C,
    });
    expect(withoutCode.success).toBe(true);
  });
});
