// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18C Slice 2 (Refs #8595, Refs #8593, #9408): Pure unit tests for the 16 categorized Vietnamese SME
// automation recipes, category filtering, and plain-language KHI/NEU/THI rule sentence formatter.
import { describe, expect, it } from 'vitest';
import {
  zProjectAutomationRuleCreateFields,
  type ProjectAutomationAction,
  type ProjectAutomationCondition,
  type ProjectColumn,
  type ProjectLabel,
} from '@ludy/kernel-contract';
import {
  AUTOMATION_RECIPE_CATEGORIES,
  AUTOMATION_RECIPE_CATEGORY_FILTERS,
  MEETING_ACTION_TYPE_OPTIONS,
  PROJECT_AUTOMATION_STARTER_TEMPLATES,
  PROJECT_LEVEL_ACTION_TYPE_OPTIONS,
  actionTier,
  buildStarterRuleInput,
  filterStarterTemplatesByCategory,
  formatAutomationRuleSentence,
  type AutomationRuleSentenceLookup,
  type StarterTemplateId,
} from '../src/lib/project-automation-templates.ts';

const PROJECT_ID = '00000000-0000-4000-8000-000000008595';
const COLUMN_ID = '10000000-0000-4000-8000-000000000001';
const LABEL_ID = '20000000-0000-4000-8000-000000000001';
const USER_ID = '30000000-0000-4000-8000-000000000001';
const CYCLE_ID = '40000000-0000-4000-8000-000000000001';
const MILESTONE_ID = '50000000-0000-4000-8000-000000000001';
const CUSTOM_FIELD_ID = '60000000-0000-4000-8000-000000000001';
const MISSING_ID = '99999999-9999-4999-8999-999999999999';

const COLUMNS: readonly ProjectColumn[] = [
  {
    id: COLUMN_ID,
    projectId: PROJECT_ID,
    name: 'Chờ nghiệm thu',
    taskStatus: 'in_review',
    color: 'primary',
    wipLimit: null,
    sortKey: 'a1',
    createdAt: '2027-06-01T00:00:00.000Z',
    updatedAt: '2027-06-01T00:00:00.000Z',
  },
];

const LABELS: readonly ProjectLabel[] = [
  {
    id: LABEL_ID,
    projectId: PROJECT_ID,
    name: 'Khẩn cấp',
    colorToken: 'destructive',
    description: null,
    createdAt: '2027-06-01T00:00:00.000Z',
  },
];

const LOOKUP: AutomationRuleSentenceLookup = {
  columns: [{ id: COLUMN_ID, name: 'Chờ nghiệm thu' }],
  labels: [{ id: LABEL_ID, name: 'Khẩn cấp' }],
  members: [{ userId: USER_ID, displayName: 'Lan Trần', email: 'lan@example.com' }],
  cycles: [{ id: CYCLE_ID, name: 'Tuần 24' }],
  milestones: [{ id: MILESTONE_ID, name: 'Bàn giao Giai đoạn 1' }],
  customFields: [{ id: CUSTOM_FIELD_ID, name: 'Hợp đồng khách hàng' }],
};

describe('Wave 18C Slice 2 categorized SME recipe library (#8595)', () => {
  it('preserves all 9 existing starter templates, 5 Wave 18C recipes, and 2 Wave 23 recipes (16 total)', () => {
    expect(PROJECT_AUTOMATION_STARTER_TEMPLATES).toHaveLength(16);
    const ids = new Set<StarterTemplateId>(PROJECT_AUTOMATION_STARTER_TEMPLATES.map((tpl) => tpl.id));
    expect(ids.size).toBe(16);

    const expectedExisting: StarterTemplateId[] = [
      'pr_merged_done',
      'subtasks_done_complete',
      'overdue_escalate',
      'triage_vy_suggest',
      'urgent_bug_alert',
      'cycle_release_notes',
      'goal_at_risk_alert',
      'cycle_started_kickoff',
      'milestone_completed_notify',
    ];
    const expectedNew: StarterTemplateId[] = [
      'triage_sla_alert',
      'overdue_2d_escalate',
      'subtasks_done_in_review',
      'milestone_done_acceptance_handoff',
      'urgent_unassigned_alert',
    ];
    const expectedWave23: StarterTemplateId[] = [
      'due_soon_2d_high_priority_remind',
      'custom_field_changed_notify',
    ];
    for (const id of [...expectedExisting, ...expectedNew, ...expectedWave23]) {
      expect(ids.has(id)).toBe(true);
    }

    for (const locale of ['vi', 'en'] as const) {
      for (const tpl of PROJECT_AUTOMATION_STARTER_TEMPLATES) {
        expect(AUTOMATION_RECIPE_CATEGORIES).toContain(tpl.category);
        const input = buildStarterRuleInput(tpl.id, {
          projectId: PROJECT_ID,
          locale,
          columns: COLUMNS,
          labels: LABELS,
          ownerUserId: USER_ID,
        });
        const parsed = zProjectAutomationRuleCreateFields.safeParse(input);
        expect(parsed.success, `Recipe ${tpl.id} (${locale}) must be schema-valid`).toBe(true);
        const maxTier = input.actions.some((a) => actionTier(a.type) === 2) ? 2 : 1;
        expect(tpl.tier).toBe(maxTier);
      }
    }
  });

  it('builds exact triggers, conditions, and actions for all 5 new Vietnamese SME recipes', () => {
    const triageSla = buildStarterRuleInput('triage_sla_alert', { projectId: PROJECT_ID, locale: 'vi' });
    expect(triageSla.triggerEvent).toBe('triage.received');
    expect(triageSla.conditions).toEqual([]);
    expect(triageSla.actions).toEqual([
      { type: 'notify_member', target: 'project_owner' },
      {
        type: 'post_comms_message',
        messageTemplate: 'Yêu cầu tiếp nhận mới tại {{project.name}}: {{task.title}}.',
      },
      { type: 'vy_triage_suggest' },
    ]);

    const overdue2d = buildStarterRuleInput('overdue_2d_escalate', { projectId: PROJECT_ID, locale: 'vi' });
    expect(overdue2d.triggerEvent).toBe('task.overdue');
    expect(overdue2d.conditions).toEqual([{ field: 'overdue_days', op: 'gte', value: 2 }]);
    expect(overdue2d.actions).toEqual([
      { type: 'set_priority', priority: 'high' },
      { type: 'notify_member', target: 'project_owner' },
      {
        type: 'post_comms_message',
        messageTemplate: 'Cảnh báo quá hạn: {{task.title}} đã quá hạn {{overdue.days}} ngày tại {{project.name}}.',
      },
    ]);

    const subtasksInReview = buildStarterRuleInput('subtasks_done_in_review', { projectId: PROJECT_ID, locale: 'vi' });
    expect(subtasksInReview.triggerEvent).toBe('task.subtasks_all_done');
    expect(subtasksInReview.conditions).toEqual([]);
    expect(subtasksInReview.actions).toEqual([
      { type: 'set_status', status: 'in_review' },
      { type: 'notify_member', target: 'project_owner' },
    ]);

    const milestoneAcceptanceVi = buildStarterRuleInput('milestone_done_acceptance_handoff', {
      projectId: PROJECT_ID,
      locale: 'vi',
    });
    expect(milestoneAcceptanceVi.triggerEvent).toBe('milestone.completed');
    expect(milestoneAcceptanceVi.conditions).toEqual([]);
    expect(milestoneAcceptanceVi.actions).toEqual([
      {
        type: 'create_task',
        title: 'Lập biên bản nghiệm thu & gửi khách ký eSign',
        priority: 'high',
      },
      { type: 'notify_member', target: 'project_owner' },
    ]);

    const urgentUnassigned = buildStarterRuleInput('urgent_unassigned_alert', { projectId: PROJECT_ID, locale: 'vi' });
    expect(urgentUnassigned.triggerEvent).toBe('task.created');
    expect(urgentUnassigned.conditions).toEqual([
      { field: 'priority', op: 'in', value: ['urgent', 'high'] },
      { field: 'assignee_user_id', op: 'is_empty' },
    ]);
    expect(urgentUnassigned.actions).toEqual([{ type: 'notify_member', target: 'project_owner' }]);

    const dueSoonRemind = buildStarterRuleInput('due_soon_2d_high_priority_remind', {
      projectId: PROJECT_ID,
      locale: 'vi',
    });
    expect(dueSoonRemind.triggerEvent).toBe('task.due_soon');
    expect(dueSoonRemind.triggerConfig).toEqual({ daysBefore: 2 });
    expect(dueSoonRemind.conditions).toEqual([{ field: 'priority', op: 'in', value: ['high', 'urgent'] }]);
    expect(dueSoonRemind.actions).toEqual([
      { type: 'notify_member', target: 'assignee' },
      {
        type: 'post_comms_message',
        messageTemplate: 'Nhắc việc sắp đến hạn: {{task.title}} tại {{project.name}}.',
      },
    ]);

    const cfChangedNotify = buildStarterRuleInput('custom_field_changed_notify', {
      projectId: PROJECT_ID,
      locale: 'en',
    });
    expect(cfChangedNotify.triggerEvent).toBe('custom_field.changed');
    expect(cfChangedNotify.conditions).toEqual([]);
    expect(cfChangedNotify.actions).toEqual([{ type: 'notify_member', target: 'project_owner' }]);
  });

  it('partitions all 16 recipes cleanly across the 4 categories without overlap or loss', () => {
    expect(AUTOMATION_RECIPE_CATEGORY_FILTERS).toEqual([
      'all',
      'sla_alerts',
      'client_intake',
      'team_milestones',
      'software_git',
    ]);
    expect(filterStarterTemplatesByCategory('all')).toHaveLength(16);

    let total = 0;
    for (const cat of AUTOMATION_RECIPE_CATEGORIES) {
      const items = filterStarterTemplatesByCategory(cat);
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        expect(item.category).toBe(cat);
      }
      total += items.length;
    }
    expect(total).toBe(16);
  });

  it('formats plain-language KHI/NEU/THI sentences in vi and en with entity resolution', () => {
    const conditions: ProjectAutomationCondition[] = [
      { field: 'column_id', op: 'eq', value: COLUMN_ID },
      { field: 'label_id', op: 'in', value: [LABEL_ID] },
      { field: 'assignee_user_id', op: 'eq', value: USER_ID },
      { field: 'custom_field', op: 'eq', customFieldId: CUSTOM_FIELD_ID, value: 'HD-2027' },
    ];
    const actions: ProjectAutomationAction[] = [
      { type: 'set_column', columnId: COLUMN_ID },
      { type: 'add_label', labelId: LABEL_ID },
      { type: 'assign_member', userId: USER_ID },
      { type: 'set_custom_field', fieldId: CUSTOM_FIELD_ID, textValue: 'Đã duyệt' },
    ];

    const viParts = formatAutomationRuleSentence(
      { triggerEvent: 'task.status_changed', conditions, actions },
      LOOKUP,
      'vi',
    );
    expect(viParts.whenText).toBe('đổi trạng thái hoặc cột bảng');
    expect(viParts.ifText).toContain('Cột bảng là "Chờ nghiệm thu"');
    expect(viParts.ifText).toContain('Nhãn thuộc "Khẩn cấp"');
    expect(viParts.ifText).toContain('Người thực hiện là Lan Trần');
    expect(viParts.ifText).toContain('Hợp đồng khách hàng là "HD-2027"');
    expect(viParts.thenText).toContain('chuyển sang cột "Chờ nghiệm thu"');
    expect(viParts.thenText).toContain('gắn nhãn "Khẩn cấp"');
    expect(viParts.thenText).toContain('giao cho Lan Trần');
    expect(viParts.thenText).toContain('cập nhật trường "Hợp đồng khách hàng" = "Đã duyệt"');
    expect(viParts.fullSentence).toBe(`KHI ${viParts.whenText} · NẾU ${viParts.ifText} · THÌ ${viParts.thenText}`);

    const enParts = formatAutomationRuleSentence(
      { triggerEvent: 'task.status_changed', conditions, actions },
      LOOKUP,
      'en',
    );
    expect(enParts.whenText).toBe('task status or column changes');
    expect(enParts.ifText).toContain('Board column is "Chờ nghiệm thu"');
    expect(enParts.ifText).toContain('Assignee is Lan Trần');
    expect(enParts.thenText).toContain('move to column "Chờ nghiệm thu"');
    expect(enParts.thenText).toContain('assign to Lan Trần');
    expect(enParts.fullSentence).toBe(`WHEN ${enParts.whenText} · IF ${enParts.ifText} · THEN ${enParts.thenText}`);
  });

  it('uses safe human-readable fallbacks when referenced entities are deleted or unknown', () => {
    const conditions: ProjectAutomationCondition[] = [
      { field: 'column_id', op: 'eq', value: MISSING_ID },
      { field: 'label_id', op: 'eq', value: MISSING_ID },
      { field: 'assignee_user_id', op: 'eq', value: MISSING_ID },
      { field: 'cycle_id', op: 'eq', value: MISSING_ID },
      { field: 'milestone_id', op: 'eq', value: MISSING_ID },
      { field: 'custom_field', op: 'is_set', customFieldId: MISSING_ID },
    ];
    const actions: ProjectAutomationAction[] = [
      { type: 'set_column', columnId: MISSING_ID },
      { type: 'remove_label', labelId: MISSING_ID },
      { type: 'notify_member', target: 'specific_member', userId: MISSING_ID },
      { type: 'set_custom_field', fieldId: MISSING_ID, textValue: null },
      { type: 'emit_webhook', url: 'https://hooks.example.com/secret?token=abc' },
    ];

    const viResult = formatAutomationRuleSentence(
      { triggerEvent: 'task.overdue', conditions, actions },
      {},
      'vi',
    );
    expect(viResult.fullSentence).not.toContain(MISSING_ID);
    expect(viResult.fullSentence).not.toContain('token=abc');
    expect(viResult.ifText).toContain('cột đã xóa');
    expect(viResult.ifText).toContain('nhãn đã xóa');
    expect(viResult.ifText).toContain('thành viên đã xóa');
    expect(viResult.ifText).toContain('chu kỳ đã xóa');
    expect(viResult.ifText).toContain('cột mốc đã xóa');
    expect(viResult.ifText).toContain('trường đã xóa');
    expect(viResult.thenText).toContain('gửi webhook tới hooks.example.com');

    const enResult = formatAutomationRuleSentence(
      { triggerEvent: 'task.overdue', conditions, actions },
      {},
      'en',
    );
    expect(enResult.fullSentence).not.toContain(MISSING_ID);
    expect(enResult.ifText).toContain('deleted column');
    expect(enResult.ifText).toContain('deleted label');
    expect(enResult.ifText).toContain('removed member');
    expect(enResult.ifText).toContain('deleted cycle');
    expect(enResult.ifText).toContain('deleted milestone');
    expect(enResult.ifText).toContain('deleted custom field');
    expect(enResult.thenText).toContain('send webhook to hooks.example.com');
  });

  it('omits NEU/IF cleanly when a rule has no conditions and formats all 5 new SME recipes crisply', () => {
    const subtasksInReview = buildStarterRuleInput('subtasks_done_in_review', {
      projectId: PROJECT_ID,
      locale: 'vi',
    });
    const sentence = formatAutomationRuleSentence(subtasksInReview, LOOKUP, 'vi');
    expect(sentence.ifText).toBeNull();
    expect(sentence.fullSentence).toBe(
      'KHI tất cả việc con hoàn thành · THÌ đổi trạng thái sang Chờ duyệt và báo chủ dự án',
    );

    const overdue2d = buildStarterRuleInput('overdue_2d_escalate', {
      projectId: PROJECT_ID,
      locale: 'vi',
    });
    const overdueSentence = formatAutomationRuleSentence(overdue2d, LOOKUP, 'vi');
    expect(overdueSentence.fullSentence).toBe(
      'KHI công việc quá hạn · NẾU Số ngày quá hạn >= 2 ngày · THÌ đổi mức ưu tiên thành Cao, báo chủ dự án và đăng tin vào Thảo luận dự án',
    );

    const overdue2dEn = buildStarterRuleInput('overdue_2d_escalate', {
      projectId: PROJECT_ID,
      locale: 'en',
    });
    expect(formatAutomationRuleSentence(overdue2dEn, LOOKUP, 'en').thenText).toContain('post to Project Comms');
    expect(MEETING_ACTION_TYPE_OPTIONS).toContain('post_comms_message');
    expect(PROJECT_LEVEL_ACTION_TYPE_OPTIONS).toContain('post_comms_message');

    const zeroMoney = formatAutomationRuleSentence(
      {
        triggerEvent: 'task.status_changed',
        conditions: [],
        actions: [{ type: 'set_custom_field', fieldId: CUSTOM_FIELD_ID, numericValue: '0', currencyCode: 'VND' }],
      },
      LOOKUP,
      'vi',
    );
    expect(zeroMoney.thenText).toBe('cập nhật trường "Hợp đồng khách hàng" = "0 VND"');

    const dueSoonVi = formatAutomationRuleSentence(
      {
        triggerEvent: 'task.due_soon',
        triggerConfig: { daysBefore: 3 },
        conditions: [{ field: 'priority', op: 'in', value: ['high', 'urgent'] }],
        actions: [{ type: 'notify_member', target: 'assignee' }],
      },
      LOOKUP,
      'vi',
    );
    expect(dueSoonVi.whenText).toBe('công việc sắp đến hạn (trước hạn 3 ngày)');
    expect(dueSoonVi.fullSentence).toContain('KHI công việc sắp đến hạn (trước hạn 3 ngày)');

    const dueSoonEn = formatAutomationRuleSentence(
      {
        triggerEvent: 'task.due_soon',
        triggerConfig: { daysBefore: 1 },
        conditions: [],
        actions: [{ type: 'notify_member', target: 'assignee' }],
      },
      LOOKUP,
      'en',
    );
    expect(dueSoonEn.whenText).toBe('a task is due soon (within 1 day)');

    const cfSpecificVi = formatAutomationRuleSentence(
      {
        triggerEvent: 'custom_field.changed',
        triggerConfig: { fieldId: CUSTOM_FIELD_ID },
        conditions: [],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
      },
      LOOKUP,
      'vi',
    );
    expect(cfSpecificVi.whenText).toBe('trường "Hợp đồng khách hàng" thay đổi');

    const cfMissingEn = formatAutomationRuleSentence(
      {
        triggerEvent: 'custom_field.changed',
        triggerConfig: { fieldId: MISSING_ID },
        conditions: [],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
      },
      {},
      'en',
    );
    expect(cfMissingEn.whenText).toBe('field "deleted custom field" changes');
    expect(cfMissingEn.fullSentence).not.toContain(MISSING_ID);
  });
});
