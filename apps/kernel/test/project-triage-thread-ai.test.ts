// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for apps/kernel/src/project-triage-thread-ai.ts (Wave 35B Slice 3 / #10908):
//   - permission, AI-off, conversationAutoDraft=false, kill-switch, monthly budget, and DraftBudget concurrency gates
//   - refund on AiBudgetExhaustedError / 'budget' / 'off'
//   - AiMeterMissingError propagation (fail-closed)
//   - deterministic fallback on model error ('unavailable')
//   - happy path always sets tainted: true and humanApprovalRequired: true
import { describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  type ProjectTriageResolutionDraftAgentOutput,
  type ProjectTriageThreadExtractAgentOutput,
} from '@ludy/agent';
import type {
  ProjectTriageResolutionDraftSource,
  ProjectTriageThreadExtractSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectTriageDraftResolutionReply,
  prepareProjectTriageExtractFromThread,
  projectTriageThreadAi,
} from '../src/project-triage-thread-ai.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000002';
const CONV_ID = '00000000-0000-4000-8000-000000000601';
const PROJECT_ID = '00000000-0000-4000-8000-000000000011';
const TRIAGE_ID = '00000000-0000-4000-8000-000000000101';
const TASK_ID = '00000000-0000-4000-8000-000000000301';

function makeExtractSource(
  overrides: Partial<ProjectTriageThreadExtractSource> = {},
): ProjectTriageThreadExtractSource {
  return {
    conversationId: CONV_ID,
    channelProvider: 'zalo_oa',
    conversationKind: 'direct',
    sourceChannel: 'zalo',
    senderUnverified: false,
    subject: null,
    contactLabel: 'Chi Lan',
    messages: [
      {
        direction: 'in',
        authorKind: 'contact',
        sentAt: '2026-12-20T09:00:00.000Z',
        body: 'Shop kiem tra giup em don hang Q4 bi giao cham.',
      },
    ],
    projects: [{ projectId: PROJECT_ID, name: 'Kho van Q4' }],
    assignees: [{ positionId: '00000000-0000-4000-8000-000000000099', label: 'CSKH (An)' }],
    todayVn: '2026-12-20',
    aiAllowed: true,
    aiStopped: false,
    aiBudgetSpent: false,
    ...overrides,
  };
}

function makeResolutionSource(
  overrides: Partial<ProjectTriageResolutionDraftSource> = {},
): ProjectTriageResolutionDraftSource {
  return {
    triageItemId: TRIAGE_ID,
    projectId: PROJECT_ID,
    projectName: 'Kho van Q4',
    conversationId: CONV_ID,
    conversationKind: 'direct',
    channelProvider: 'zalo_oa',
    sourceChannel: 'zalo',
    replyAllowed: true,
    replyMaxLength: 2000,
    senderUnverified: false,
    conversationSubject: null,
    contactLabel: 'Chi Lan',
    triageTitle: 'Kiem tra giao hang don Q4',
    task: {
      id: TASK_ID,
      title: 'Cap nhat lich giao hang don Q4',
      description: 'Da xac nhan lich giao voi nha van chuyen.',
      status: 'done',
      tainted: true,
    },
    completionNotes: ['Da hen giao vao buoi chieu nay.'],
    recentMessages: [
      {
        direction: 'in',
        authorKind: 'contact',
        sentAt: '2026-12-20T09:00:00.000Z',
        body: 'Khi nao ben em giao hang vay shop?',
      },
    ],
    todayVn: '2026-12-20',
    aiAllowed: true,
    aiStopped: false,
    aiBudgetSpent: false,
    ...overrides,
  };
}

describe('project-triage-thread-ai kernel orchestrator (#10908)', () => {
  it('prepareProjectTriageExtractFromThread enforces all pre-model gates and never calls the port when gated', async () => {
    const extractFromThread = vi.fn<() => Promise<ProjectTriageThreadExtractAgentOutput>>();
    const ai = projectTriageThreadAi({ extractFromThread }, new DraftBudget());

    const forbidden = await prepareProjectTriageExtractFromThread(
      ai,
      ORG_ID,
      USER_ID,
      makeExtractSource({ aiAllowed: false }),
    );
    expect(forbidden.aiState).toBe('forbidden');
    expect(forbidden.usedAi).toBe(false);
    expect(forbidden.tainted).toBe(true);
    expect(forbidden.humanApprovalRequired).toBe(true);

    const noPort = await prepareProjectTriageExtractFromThread(
      projectTriageThreadAi(null, new DraftBudget()),
      ORG_ID,
      USER_ID,
      makeExtractSource(),
    );
    expect(noPort.aiState).toBe('off');
    expect(noPort.usedAi).toBe(false);

    const autoDraftOff = await prepareProjectTriageExtractFromThread(
      ai,
      ORG_ID,
      USER_ID,
      makeExtractSource(),
      { conversationAutoDraft: false },
    );
    expect(autoDraftOff.aiState).toBe('off');

    const paused = await prepareProjectTriageExtractFromThread(
      ai,
      ORG_ID,
      USER_ID,
      makeExtractSource({ aiStopped: true }),
    );
    expect(paused.aiState).toBe('paused');

    const spent = await prepareProjectTriageExtractFromThread(
      ai,
      ORG_ID,
      USER_ID,
      makeExtractSource({ aiBudgetSpent: true }),
    );
    expect(spent.aiState).toBe('budget');

    expect(extractFromThread).not.toHaveBeenCalled();
  });

  it('prepareProjectTriageExtractFromThread returns busy on concurrent in-flight call, refunds on AiBudgetExhaustedError, and rethrows AiMeterMissingError', async () => {
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 5 });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const extractFromThread = vi.fn(async (): Promise<ProjectTriageThreadExtractAgentOutput> => {
      await firstGate;
      return {
        aiState: 'used',
        usedAi: true,
        tainted: true,
        title: 'Xu ly giao hang Q4',
        description: 'Khach hoi tien do giao don Q4.',
        priority: 'high',
        suggestedProjectId: PROJECT_ID,
        suggestedProjectName: 'Kho van Q4',
        suggestedAssigneePositionId: null,
        suggestedAssigneeLabel: null,
        suggestedSlaHours: 8,
        confidenceNote: 'Tin nhan neu ro don Q4.',
        humanApprovalRequired: true,
      };
    });
    const ai = projectTriageThreadAi({ extractFromThread }, budget);

    const p1 = prepareProjectTriageExtractFromThread(ai, ORG_ID, USER_ID, makeExtractSource());
    const busy = await prepareProjectTriageExtractFromThread(ai, ORG_ID, USER_ID, makeExtractSource());
    expect(busy.aiState).toBe('busy');
    expect(busy.usedAi).toBe(false);

    releaseFirst();
    const ok = await p1;
    expect(ok.aiState).toBe('used');
    expect(ok.usedAi).toBe(true);
    expect(ok.tainted).toBe(true);
    expect(ok.humanApprovalRequired).toBe(true);
    expect(ok.suggestedProjectId).toBe(PROJECT_ID);

    // Budget exhausted error must refund the per-user rate limit slot.
    const refundBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 5 });
    let calls = 0;
    const budgetAi = projectTriageThreadAi(
      {
        extractFromThread: async () => {
          calls += 1;
          if (calls === 1) throw new AiBudgetExhaustedError('module', null);
          return {
            aiState: 'used',
            usedAi: true,
            tainted: true,
            title: 'Retry succeeded after refund',
            description: 'Desc',
            priority: 'medium',
            suggestedProjectId: PROJECT_ID,
            suggestedProjectName: 'Kho van Q4',
            suggestedAssigneePositionId: null,
            suggestedAssigneeLabel: null,
            suggestedSlaHours: null,
            confidenceNote: 'OK',
            humanApprovalRequired: true,
          };
        },
      },
      refundBudget,
    );
    const exhausted = await prepareProjectTriageExtractFromThread(
      budgetAi,
      ORG_ID,
      USER_ID,
      makeExtractSource(),
    );
    expect(exhausted.aiState).toBe('budget');
    const afterRefund = await prepareProjectTriageExtractFromThread(
      budgetAi,
      ORG_ID,
      USER_ID,
      makeExtractSource(),
    );
    expect(afterRefund.aiState).toBe('used');

    // AiMeterMissingError must fail closed (rethrow).
    const meterMissingAi = projectTriageThreadAi(
      {
        extractFromThread: async () => {
          throw new AiMeterMissingError('projects.triage_assist');
        },
      },
      new DraftBudget(),
    );
    await expect(
      prepareProjectTriageExtractFromThread(meterMissingAi, ORG_ID, USER_ID, makeExtractSource()),
    ).rejects.toBeInstanceOf(AiMeterMissingError);
  });

  it('prepareProjectTriageDraftResolutionReply enforces gates, falls back to unavailable on unexpected errors, and preserves tainted + humanApprovalRequired', async () => {
    const draftResolutionReply = vi.fn<() => Promise<ProjectTriageResolutionDraftAgentOutput>>();
    const ai = projectTriageThreadAi({ draftResolutionReply }, new DraftBudget());

    const forbidden = await prepareProjectTriageDraftResolutionReply(
      ai,
      ORG_ID,
      USER_ID,
      makeResolutionSource({ aiAllowed: false }),
    );
    expect(forbidden.aiState).toBe('forbidden');
    expect(forbidden.usedAi).toBe(false);
    expect(forbidden.body.length).toBeGreaterThan(0);

    const autoDraftOff = await prepareProjectTriageDraftResolutionReply(
      ai,
      ORG_ID,
      USER_ID,
      makeResolutionSource(),
      { locale: 'en', tone: 'concise', conversationAutoDraft: false },
    );
    expect(autoDraftOff.aiState).toBe('off');
    expect(autoDraftOff.locale).toBe('en');
    expect(autoDraftOff.tone).toBe('concise');

    const paused = await prepareProjectTriageDraftResolutionReply(
      ai,
      ORG_ID,
      USER_ID,
      makeResolutionSource({ aiStopped: true }),
    );
    expect(paused.aiState).toBe('paused');

    const spent = await prepareProjectTriageDraftResolutionReply(
      ai,
      ORG_ID,
      USER_ID,
      makeResolutionSource({ aiBudgetSpent: true }),
    );
    expect(spent.aiState).toBe('budget');
    expect(draftResolutionReply).not.toHaveBeenCalled();

    // Generic error degrades cleanly to deterministic fallback ('unavailable') and refunds the rate-limit slot.
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      let attempt = 0;
      const failingAi = projectTriageThreadAi(
        {
          draftResolutionReply: async () => {
            attempt += 1;
            if (attempt === 1) throw new Error('upstream timeout');
            return {
              aiState: 'used',
              usedAi: true,
              tainted: true,
              subject: null,
              body: 'Recovered after transient error.',
              truncated: false,
              humanApprovalRequired: true,
            };
          },
        },
        new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 5 }),
      );
      const degraded = await prepareProjectTriageDraftResolutionReply(
        failingAi,
        ORG_ID,
        USER_ID,
        makeResolutionSource(),
      );
      expect(degraded.aiState).toBe('unavailable');
      expect(degraded.usedAi).toBe(false);
      expect(degraded.tainted).toBe(true);
      expect(degraded.humanApprovalRequired).toBe(true);
      expect(degraded.body.length).toBeGreaterThan(0);

      const recovered = await prepareProjectTriageDraftResolutionReply(
        failingAi,
        ORG_ID,
        USER_ID,
        makeResolutionSource(),
      );
      expect(recovered.aiState).toBe('used');
    } finally {
      errSpy.mockRestore();
    }

    // Happy path.
    const okAi = projectTriageThreadAi(
      {
        draftResolutionReply: async () => ({
          aiState: 'used',
          usedAi: true,
          tainted: true,
          subject: null,
          body: 'Chao chi Lan, don hang Q4 da duoc xep lich giao chieu nay a.',
          truncated: false,
          humanApprovalRequired: true,
        }),
      },
      new DraftBudget(),
    );
    const ok = await prepareProjectTriageDraftResolutionReply(
      okAi,
      ORG_ID,
      USER_ID,
      makeResolutionSource(),
      { locale: 'vi', tone: 'polite' },
    );
    expect(ok.aiState).toBe('used');
    expect(ok.usedAi).toBe(true);
    expect(ok.tainted).toBe(true);
    expect(ok.humanApprovalRequired).toBe(true);
    expect(ok.replyMaxLength).toBe(2000);
    expect(ok.channel).toBe('zalo');

    // AiMeterMissingError rethrows.
    const missingMeterAi = projectTriageThreadAi(
      {
        draftResolutionReply: async () => {
          throw new AiMeterMissingError('projects.triage_assist');
        },
      },
      new DraftBudget(),
    );
    await expect(
      prepareProjectTriageDraftResolutionReply(missingMeterAi, ORG_ID, USER_ID, makeResolutionSource()),
    ).rejects.toBeInstanceOf(AiMeterMissingError);
  });
});
