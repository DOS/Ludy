// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for prepareProjectIssueTriageSuggest orchestrator (#6341, ADR-0064):
// AI-off / paused / budget / busy states, DraftBudget refund on AiBudgetExhaustedError,
// allowlist hydration (label colorToken + duplicate taskKey/tainted), and fail-closed refusal handling.
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import type { ProjectIssueTriageSuggestSource } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { prepareProjectIssueTriageSuggest, projectIssueTriageAi } from '../src/project-issue-triage-ai.ts';

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROJECT_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '22222222-2222-4222-8222-222222222200';
const DUP_TASK_ID = '22222222-2222-4222-8222-222222222201';
const LABEL_ID = '33333333-3333-4333-8333-333333333301';

function baseSource(overrides: Partial<ProjectIssueTriageSuggestSource> = {}): ProjectIssueTriageSuggestSource {
  return {
    projectId: PROJECT_ID,
    projectName: 'Core Platform',
    aiStopped: false,
    aiBudgetSpent: false,
    issue: {
      source: 'task',
      taskId: TASK_ID,
      title: 'Sua loi xuat hoa don XML',
      description: 'Loi khi ten khach hang dai.',
      tainted: false,
    },
    labels: [{ id: LABEL_ID, name: 'Hoa don', colorToken: 'label-red' }],
    candidateTasks: [
      {
        taskId: DUP_TASK_ID,
        taskKey: 'CORE-7',
        title: 'Kiem tra xuat XML bang ke',
        status: 'in_progress',
        tainted: true,
      },
    ],
    ...overrides,
  };
}

describe('prepareProjectIssueTriageSuggest (#6341)', () => {
  it('handles off, paused, budget, busy, empty, refused, and failed states deterministically', async () => {
    const idleBudget = new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 10 });

    expect(await prepareProjectIssueTriageSuggest(projectIssueTriageAi(null, idleBudget), ORG_ID, USER_ID, baseSource())).toEqual({
      ai: 'off',
      proposal: null,
    });

    expect(
      await prepareProjectIssueTriageSuggest(
        projectIssueTriageAi({ projectIssueTriageSuggest: async () => ({ kind: 'none', code: 'EMPTY' }) }, idleBudget),
        ORG_ID,
        USER_ID,
        baseSource({ aiStopped: true }),
      ),
    ).toEqual({ ai: 'paused', proposal: null });

    expect(
      await prepareProjectIssueTriageSuggest(
        projectIssueTriageAi({ projectIssueTriageSuggest: async () => ({ kind: 'none', code: 'EMPTY' }) }, idleBudget),
        ORG_ID,
        USER_ID,
        baseSource({ aiBudgetSpent: true }),
      ),
    ).toEqual({ ai: 'budget', proposal: null });

    expect(
      await prepareProjectIssueTriageSuggest(
        projectIssueTriageAi({ projectIssueTriageSuggest: async () => ({ kind: 'none', code: 'EMPTY' }) }, idleBudget),
        ORG_ID,
        USER_ID,
        baseSource(),
      ),
    ).toEqual({ ai: 'empty', proposal: null });

    expect(
      await prepareProjectIssueTriageSuggest(
        projectIssueTriageAi({ projectIssueTriageSuggest: async () => ({ kind: 'none', code: 'AI_OUTPUT_UNSAFE' }) }, idleBudget),
        ORG_ID,
        USER_ID,
        baseSource(),
      ),
    ).toEqual({ ai: 'refused', proposal: null });

    expect(
      await prepareProjectIssueTriageSuggest(
        projectIssueTriageAi(
          {
            projectIssueTriageSuggest: async () => {
              throw new Error('upstream timeout');
            },
          },
          idleBudget,
        ),
        ORG_ID,
        USER_ID,
        baseSource(),
      ),
    ).toEqual({ ai: 'failed', proposal: null });

    const exhaustedBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = exhaustedBudget.take(ORG_ID, USER_ID);
    expect(held.allowed).toBe(true);
    expect(
      await prepareProjectIssueTriageSuggest(
        projectIssueTriageAi({ projectIssueTriageSuggest: async () => ({ kind: 'none', code: 'EMPTY' }) }, exhaustedBudget),
        ORG_ID,
        USER_ID,
        baseSource(),
      ),
    ).toEqual({ ai: 'busy', proposal: null });
    if (held.allowed) held.release();
  });

  it('refunds DraftBudget ticket on AiBudgetExhaustedError and hydrates validated proposal labels & duplicate metadata', async () => {
    let attempt = 0;
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const ai = projectIssueTriageAi(
      {
        projectIssueTriageSuggest: async (facts) => {
          attempt += 1;
          expect(facts.language).toBe('en');
          expect(facts.candidates.labels).toEqual([{ labelId: LABEL_ID, name: 'Hoa don' }]);
          if (attempt === 1) {
            throw new AiBudgetExhaustedError('org', '2027-01-01T00:00:00.000Z');
          }
          return {
            kind: 'proposal',
            proposal: {
              issueType: 'bug',
              priority: 'high',
              labelIds: [LABEL_ID],
              possibleDuplicateTaskIds: [DUP_TASK_ID],
              reason: 'Matches existing XML export bug in CORE-7.',
            },
          };
        },
      },
      budget,
    );

    const first = await prepareProjectIssueTriageSuggest(ai, ORG_ID, USER_ID, baseSource(), 'en');
    expect(first).toEqual({ ai: 'budget', proposal: null });

    const second = await prepareProjectIssueTriageSuggest(ai, ORG_ID, USER_ID, baseSource(), 'en');
    expect(second).toEqual({
      ai: 'used',
      proposal: {
        issueType: 'bug',
        priority: 'high',
        labels: [{ id: LABEL_ID, name: 'Hoa don', colorToken: 'label-red' }],
        possibleDuplicates: [
          {
            taskId: DUP_TASK_ID,
            taskKey: 'CORE-7',
            title: 'Kiem tra xuat XML bang ke',
            status: 'in_progress',
            tainted: true,
          },
        ],
        reason: 'Matches existing XML export bug in CORE-7.',
      },
    });
  });

  it('fails closed if an unallowlisted labelId or taskId survives into hydration', async () => {
    const budget = new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 5 });
    const ai = projectIssueTriageAi(
      {
        projectIssueTriageSuggest: async () => ({
          kind: 'proposal',
          proposal: {
            issueType: 'bug',
            priority: 'high',
            labelIds: ['99999999-9999-4999-8999-999999999999'],
            possibleDuplicateTaskIds: [],
            reason: null,
          },
        }),
      },
      budget,
    );

    expect(await prepareProjectIssueTriageSuggest(ai, ORG_ID, USER_ID, baseSource())).toEqual({
      ai: 'refused',
      proposal: null,
    });
  });
});
