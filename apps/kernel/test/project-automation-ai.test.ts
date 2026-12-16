// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for prepareProjectAutomationRuleDraft deterministic fallback paths (#8596, Refs #8593).
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, type ProjectAutomationRuleDraft } from '@ludy/agent';
import type { ProjectAutomationDraftSource } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { prepareProjectAutomationRuleDraft, projectAutomationAi } from '../src/project-automation-ai.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000001';
const USER_ID = '01900000-0000-7000-8000-000000000002';
const PROJECT_ID = '01900000-0000-7000-8000-000000000003';
const LABEL_URGENT_ID = '01900000-0000-7000-8000-000000000020';
const MEMBER_AN_ID = '01900000-0000-7000-8000-000000000030';

const BASE_SOURCE: ProjectAutomationDraftSource = {
  aiStopped: false,
  aiBudgetSpent: false,
  projectId: PROJECT_ID,
  projectName: 'Dự án Khách hàng SME',
  columns: [{ id: '01900000-0000-7000-8000-000000000010', name: 'Chờ duyệt', taskStatus: 'in_review' }],
  labels: [{ id: LABEL_URGENT_ID, name: 'Gấp' }],
  members: [{ userId: MEMBER_AN_ID, displayName: 'Nguyễn Văn An' }],
  cycles: [],
  customFields: [],
  templates: [],
  milestones: [],
  companyGrants: [],
};

const VALID_VI_PROMPT = 'Khi công việc quá hạn 2 ngày thì nâng ưu tiên khẩn cấp và báo chủ dự án';

describe('prepareProjectAutomationRuleDraft deterministic AI-off fallback (#8596)', () => {
  it('returns deterministic draft on off, paused, budget, refused, and failed paths', async () => {
    // 1. off (reader is null)
    const offRes = await prepareProjectAutomationRuleDraft(
      projectAutomationAi(null, new DraftBudget()),
      ORG_ID,
      USER_ID,
      BASE_SOURCE,
      VALID_VI_PROMPT,
      'vi',
    );
    expect(offRes.ai).toBe('off');
    expect(offRes.draft?.tainted).toBe(true);
    expect(offRes.draft?.triggerEvent).toBe('task.overdue');
    expect(offRes.draft?.conditions).toEqual([{ field: 'overdue_days', op: 'gte', value: 2 }]);
    expect(offRes.draft?.actions).toEqual([
      { type: 'set_priority', priority: 'urgent' },
      { type: 'notify_member', target: 'project_owner' },
    ]);

    // 2. paused (source.aiStopped)
    const pausedRes = await prepareProjectAutomationRuleDraft(
      projectAutomationAi(
        { projectAutomationRuleDraft: async () => ({ kind: 'none', code: 'EMPTY' }) },
        new DraftBudget(),
      ),
      ORG_ID,
      USER_ID,
      { ...BASE_SOURCE, aiStopped: true },
      VALID_VI_PROMPT,
      'vi',
    );
    expect(pausedRes.ai).toBe('paused');
    expect(pausedRes.draft?.triggerEvent).toBe('task.overdue');

    // 3a. budget (source.aiBudgetSpent)
    const budgetFlagRes = await prepareProjectAutomationRuleDraft(
      projectAutomationAi(
        { projectAutomationRuleDraft: async () => ({ kind: 'none', code: 'EMPTY' }) },
        new DraftBudget(),
      ),
      ORG_ID,
      USER_ID,
      { ...BASE_SOURCE, aiBudgetSpent: true },
      VALID_VI_PROMPT,
      'vi',
    );
    expect(budgetFlagRes.ai).toBe('budget');
    expect(budgetFlagRes.draft?.triggerEvent).toBe('task.overdue');

    // 3b. budget (runtime AiBudgetExhaustedError)
    const budgetErrRes = await prepareProjectAutomationRuleDraft(
      projectAutomationAi(
        {
          projectAutomationRuleDraft: async () => {
            throw new AiBudgetExhaustedError('module', null);
          },
        },
        new DraftBudget(),
      ),
      ORG_ID,
      USER_ID,
      BASE_SOURCE,
      VALID_VI_PROMPT,
      'vi',
    );
    expect(budgetErrRes.ai).toBe('budget');
    expect(budgetErrRes.draft?.triggerEvent).toBe('task.overdue');

    // 4. refused (LLM hallucinated unknown ID)
    const refusedRes = await prepareProjectAutomationRuleDraft(
      projectAutomationAi(
        { projectAutomationRuleDraft: async () => ({ kind: 'none', code: 'UNKNOWN_ID' }) },
        new DraftBudget(),
      ),
      ORG_ID,
      USER_ID,
      BASE_SOURCE,
      VALID_VI_PROMPT,
      'vi',
    );
    expect(refusedRes.ai).toBe('refused');
    expect(refusedRes.draft?.triggerEvent).toBe('task.overdue');

    // 5. failed (LLM threw transient error)
    const failedRes = await prepareProjectAutomationRuleDraft(
      projectAutomationAi(
        {
          projectAutomationRuleDraft: async () => {
            throw new Error('upstream timeout');
          },
        },
        new DraftBudget(),
      ),
      ORG_ID,
      USER_ID,
      BASE_SOURCE,
      VALID_VI_PROMPT,
      'vi',
    );
    expect(failedRes.ai).toBe('failed');
    expect(failedRes.draft?.triggerEvent).toBe('task.overdue');
  });

  it('stays fail-closed on busy and returns draft: null for short or gibberish prompts', async () => {
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = budget.take(ORG_ID, USER_ID);
    expect(held.allowed).toBe(true);
    try {
      const busyRes = await prepareProjectAutomationRuleDraft(
        projectAutomationAi(
          { projectAutomationRuleDraft: async () => ({ kind: 'none', code: 'EMPTY' }) },
          budget,
        ),
        ORG_ID,
        USER_ID,
        BASE_SOURCE,
        VALID_VI_PROMPT,
        'vi',
      );
      expect(busyRes).toEqual({ ai: 'busy', draft: null });
    } finally {
      if (held.allowed) held.release();
    }

    const shortRes = await prepareProjectAutomationRuleDraft(
      projectAutomationAi(null, new DraftBudget()),
      ORG_ID,
      USER_ID,
      BASE_SOURCE,
      'ab',
      'vi',
    );
    expect(shortRes).toEqual({ ai: 'off', draft: null });

    const gibberishRes = await prepareProjectAutomationRuleDraft(
      projectAutomationAi(null, new DraftBudget()),
      ORG_ID,
      USER_ID,
      BASE_SOURCE,
      'xyz abc 12345 nonsense',
      'vi',
    );
    expect(gibberishRes).toEqual({ ai: 'off', draft: null });
  });

  it('returns LLM draft directly when AI succeeds (ai: used)', async () => {
    const llmDraft: ProjectAutomationRuleDraft = {
      name: 'Gán nhãn Gấp cho An',
      description: 'Bản nháp từ Vy',
      triggerEvent: 'task.priority_changed',
      conditions: [{ field: 'priority', op: 'eq', value: 'urgent' }],
      actions: [
        { type: 'add_label', labelId: LABEL_URGENT_ID },
        { type: 'assign_member', userId: MEMBER_AN_ID },
      ],
      reason: 'Vy đề xuất',
      tainted: true,
    };

    const usedRes = await prepareProjectAutomationRuleDraft(
      projectAutomationAi(
        { projectAutomationRuleDraft: async () => ({ kind: 'draft', draft: llmDraft }) },
        new DraftBudget(),
      ),
      ORG_ID,
      USER_ID,
      BASE_SOURCE,
      'Khi việc chuyển sang khẩn cấp thì gán nhãn Gấp và giao cho An',
      'vi',
    );
    expect(usedRes).toEqual({ ai: 'used', draft: llmDraft });
  });

  it('returns triggerConfig in deterministic AI-off fallback for task.due_soon and custom_field.changed (#9408)', async () => {
    const cfId = '01900000-0000-7000-8000-000000000099';
    const srcWithCf: ProjectAutomationDraftSource = {
      ...BASE_SOURCE,
      customFields: [
        {
          id: cfId,
          key: 'approval_stage',
          name: 'Hợp đồng khách hàng',
          fieldType: 'text',
          optionKeys: [],
        },
      ],
    };

    const dueSoonOff = await prepareProjectAutomationRuleDraft(
      projectAutomationAi(null, new DraftBudget()),
      ORG_ID,
      USER_ID,
      srcWithCf,
      'Nhắc trước hạn 2 ngày cho việc ưu tiên cao thì báo người thực hiện',
      'vi',
    );
    expect(dueSoonOff.ai).toBe('off');
    expect(dueSoonOff.draft?.triggerEvent).toBe('task.due_soon');
    expect(dueSoonOff.draft?.triggerConfig).toEqual({ daysBefore: 2 });
    expect(dueSoonOff.draft?.conditions).toEqual([{ field: 'priority', op: 'eq', value: 'high' }]);

    const cfOff = await prepareProjectAutomationRuleDraft(
      projectAutomationAi(null, new DraftBudget()),
      ORG_ID,
      USER_ID,
      srcWithCf,
      'Khi trường Hợp đồng khách hàng thay đổi thì báo chủ dự án',
      'vi',
    );
    expect(cfOff.ai).toBe('off');
    expect(cfOff.draft?.triggerEvent).toBe('custom_field.changed');
    expect(cfOff.draft?.triggerConfig).toEqual({ fieldId: cfId });
  });
});
