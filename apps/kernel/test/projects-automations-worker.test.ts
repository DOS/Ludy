// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import type { Db } from '@ludy/db';
import type { Runtime } from '@ludy/kernel-runtime';
import {
  esignAcceptanceRecoveryEventId,
  recoverProjectsEsignAcceptances,
  runProjectsAutomationDispatchJob,
  sweepProjectsAutomationDueSoon,
  sweepProjectsAutomationOverdue,
  type ProjectsAutomationEsignAcceptanceJob,
} from '../src/projects-automations-worker.ts';

function fakeOverdueDb(rows: Array<{ org_id: string; project_id: string; task_id: string; due: Date }>): Db {
  return {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: () => ({ query: {}, sql: 'SELECT 1', parameters: [] }),
      executeQuery: async () => ({ rows }),
    }),
  } as unknown as Db;
}

describe('sweepProjectsAutomationOverdue', () => {
  it('derives an identical triggerEventId across multiple days for the same due timestamp and rotates only when due changes', async () => {
    const dispatchedIds: string[] = [];
    const runtime = {
      appOn: vi.fn(async () => true),
      execute: vi.fn(async (_cmd: string, payload: { triggerEventId: string }) => {
        dispatchedIds.push(payload.triggerEventId);
        return {
          evaluated: 1,
          applied: 1,
          deferredLocked: 0,
          skipped: 0,
          pendingWebhooks: [],
          pendingWakes: [],
          pendingVyActions: [],
        };
      }),
    } as unknown as Runtime;

    const baseRow = {
      org_id: '11111111-1111-4111-8111-111111111111',
      project_id: '22222222-2222-4222-8222-222222222222',
      task_id: '33333333-3333-4333-8333-333333333333',
      due: new Date('2027-05-30T00:00:00.000Z'),
    };

    await sweepProjectsAutomationOverdue({
      runtime,
      workerDb: fakeOverdueDb([baseRow]),
      now: () => new Date('2027-06-01T09:00:00.000Z'),
    });

    await sweepProjectsAutomationOverdue({
      runtime,
      workerDb: fakeOverdueDb([baseRow]),
      now: () => new Date('2027-06-05T09:00:00.000Z'),
    });

    await sweepProjectsAutomationOverdue({
      runtime,
      workerDb: fakeOverdueDb([{ ...baseRow, due: new Date('2027-06-03T00:00:00.000Z') }]),
      now: () => new Date('2027-06-06T09:00:00.000Z'),
    });

    expect(dispatchedIds).toHaveLength(3);
    expect(dispatchedIds[0]).toBe(dispatchedIds[1]);
    expect(dispatchedIds[2]).not.toBe(dispatchedIds[0]);
  });
});

describe('sweepProjectsAutomationDueSoon & bulk custom_field.changed dispatch (#9408)', () => {
  it('derives an identical triggerEventId per due_on calendar day and rotates when due_on changes', async () => {
    const calls: Array<{ triggerEvent: string; dueOn?: string; triggerEventId: string }> = [];
    const runtime = {
      appOn: vi.fn(async () => true),
      execute: vi.fn(async (_cmd: string, payload: { triggerEvent: string; dueOn?: string; triggerEventId: string }) => {
        calls.push(payload);
        return {
          evaluated: 1,
          applied: 1,
          deferredLocked: 0,
          skipped: 0,
          pendingWebhooks: [],
          pendingWakes: [],
          pendingVyActions: [],
        };
      }),
    } as unknown as Runtime;

    const fakeDueSoonDb = (rows: Array<{ org_id: string; project_id: string; task_id: string; due_on: string }>) =>
      ({
        getExecutor: () => ({
          transformQuery: (node: unknown) => node,
          compileQuery: () => ({ query: {}, sql: 'SELECT 1', parameters: [] }),
          executeQuery: async () => ({ rows }),
        }),
      }) as unknown as Db;

    const baseRow = {
      org_id: '11111111-1111-4111-8111-111111111111',
      project_id: '22222222-2222-4222-8222-222222222222',
      task_id: '33333333-3333-4333-8333-333333333333',
      due_on: '2027-06-05',
    };

    const r1 = await sweepProjectsAutomationDueSoon({
      runtime,
      workerDb: fakeDueSoonDb([baseRow, { ...baseRow, task_id: '44444444-4444-4444-8444-444444444444' }]),
      now: () => new Date('2027-06-03T08:00:00.000Z'),
    });
    const r2 = await sweepProjectsAutomationDueSoon({
      runtime,
      workerDb: fakeDueSoonDb([baseRow]),
      now: () => new Date('2027-06-04T08:00:00.000Z'),
    });
    const r3 = await sweepProjectsAutomationDueSoon({
      runtime,
      workerDb: fakeDueSoonDb([{ ...baseRow, due_on: '2027-06-08' }]),
      now: () => new Date('2027-06-06T08:00:00.000Z'),
    });

    // Each sweep call only invokes appOn ONCE per org even when multiple rows share the same org_id.
    expect((runtime.appOn as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(3);
    expect(r1).toEqual({ checked: 2, applied: 2, deferredLocked: 0 });
    expect(r2).toEqual({ checked: 1, applied: 1, deferredLocked: 0 });
    expect(r3).toEqual({ checked: 1, applied: 1, deferredLocked: 0 });
    expect(calls).toHaveLength(4);
    expect(calls[0]?.triggerEvent).toBe('task.due_soon');
    expect(calls[0]?.dueOn).toBe('2027-06-05');
    expect(calls[0]?.triggerEventId).toBe(calls[2]?.triggerEventId);
    expect(calls[3]?.dueOn).toBe('2027-06-08');
    expect(calls[3]?.triggerEventId).not.toBe(calls[0]?.triggerEventId);
  });

  it('fans out bulk customFieldUpdates using exact per-field taskIds pairs without Cartesian cross-product', async () => {
    const dispatches: Array<{ triggerEvent: string; taskId?: string; fieldId?: string }> = [];
    const runtime = {
      appOn: vi.fn(async () => true),
      execute: vi.fn(async (_cmd: string, payload: { triggerEvent: string; taskId?: string; fieldId?: string }) => {
        dispatches.push(payload);
        return {
          evaluated: 1,
          applied: 1,
          deferredLocked: 0,
          skipped: 0,
          pendingWebhooks: [],
          pendingWakes: [],
          pendingVyActions: [],
        };
      }),
    } as unknown as Runtime;

    const taskA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
    const taskB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
    const field1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
    const field2 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2';

    const res = await runProjectsAutomationDispatchJob(
      { runtime },
      {
        orgId: '11111111-1111-4111-8111-111111111111',
        eventId: '22222222-2222-4222-8222-222222222222',
        projectId: '33333333-3333-4333-8333-333333333333',
        triggerEvent: 'custom_field.changed',
        taskIds: [taskA, taskB],
        changedFields: ['customFieldUpdates'],
        customFieldIds: [field1, field2],
        customFieldTaskIds: [taskA, taskB],
        customFieldUpdates: [
          { fieldId: field1, taskIds: [taskB] },
          { fieldId: field2, taskIds: [taskA] },
        ],
      },
    );

    expect(res).toEqual({ applied: 2, deferredLocked: 0 });
    expect(dispatches).toEqual([
      expect.objectContaining({ triggerEvent: 'custom_field.changed', taskId: taskB, fieldId: field1 }),
      expect.objectContaining({ triggerEvent: 'custom_field.changed', taskId: taskA, fieldId: field2 }),
    ]);
  });
});

describe('runProjectsAutomationDispatchJob eSign acceptance bridge (#8594)', () => {
  it('invokes projects.automation.record_esign_completed when projects app is on and skips when off', async () => {
    const execute = vi.fn(async () => ({
      recorded: true,
      deduplicated: false,
      notified: 1,
      channelId: '11111111-1111-4111-8111-111111111111',
      threadId: '22222222-2222-4222-8222-222222222222',
      messageId: '33333333-3333-4333-8333-333333333333',
    }));
    const appOn = vi.fn(async () => true);
    const runtime = { appOn, execute } as unknown as Runtime;

    const job = {
      kind: 'esign_acceptance_completed' as const,
      orgId: '11111111-1111-4111-8111-111111111111',
      eventId: '44444444-4444-4444-8444-444444444444',
      projectId: '22222222-2222-4222-8222-222222222222',
      envelopeId: '33333333-3333-4333-8333-333333333333',
      certificateCode: 'SIGN-2027-0001',
    };

    const resOn = await runProjectsAutomationDispatchJob({ runtime }, job);
    expect(resOn).toEqual({ applied: 1, deferredLocked: 0 });
    expect(appOn).toHaveBeenCalledWith(job.orgId, 'projects', { fresh: true });
    expect(execute).toHaveBeenCalledWith(
      'projects.automation.record_esign_completed',
      {
        projectId: job.projectId,
        envelopeId: job.envelopeId,
        eventId: job.eventId,
        certificateCode: job.certificateCode,
      },
      { actor: { type: 'system', component: 'projects.automations' }, orgId: job.orgId },
    );

    execute.mockClear();
    appOn.mockResolvedValueOnce(false);
    const resOff = await runProjectsAutomationDispatchJob({ runtime }, job);
    expect(resOff).toEqual({ applied: 0, deferredLocked: 0 });
    expect(execute).not.toHaveBeenCalled();
  });

  it('recovers recent completed eSign acceptance envelopes on Projects re-enablement with deterministic singletonKey (#8640)', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const projectId = '22222222-2222-4222-8222-222222222222';
    const envelopeId1 = '33333333-3333-4333-8333-333333333333';
    const envelopeId2 = '44444444-4444-4444-8444-444444444444';

    const appOn = vi.fn(async () => true);
    const query = vi.fn(async () => [
      { envelopeId: envelopeId1, projectId, certificateCode: 'SIGN-2027-REC-01' },
      { envelopeId: envelopeId2, projectId, certificateCode: '   ' },
    ]);
    const runtime = { appOn, query } as unknown as Runtime;
    const enqueued: ProjectsAutomationEsignAcceptanceJob[] = [];

    const res = await recoverProjectsEsignAcceptances({
      runtime,
      orgId,
      enqueue: async (job) => {
        enqueued.push(job);
      },
    });

    expect(res).toEqual({ checked: 2, enqueued: 2 });
    expect(appOn).toHaveBeenCalledWith(orgId, 'projects', { fresh: true });
    expect(appOn).toHaveBeenCalledWith(orgId, 'sign', { fresh: true });
    expect(query).toHaveBeenCalledWith(
      'sign.acceptance.completed_recent',
      {},
      { actor: { type: 'system', component: 'projects.automations' }, orgId },
    );

    const expectedEventId1 = esignAcceptanceRecoveryEventId(envelopeId1);
    const expectedEventId2 = esignAcceptanceRecoveryEventId(envelopeId2);
    expect(expectedEventId1).toBe(esignAcceptanceRecoveryEventId(envelopeId1));
    expect(expectedEventId1).not.toBe(expectedEventId2);
    expect(enqueued).toEqual([
      {
        kind: 'esign_acceptance_completed',
        orgId,
        eventId: expectedEventId1,
        projectId,
        envelopeId: envelopeId1,
        certificateCode: 'SIGN-2027-REC-01',
      },
      {
        kind: 'esign_acceptance_completed',
        orgId,
        eventId: expectedEventId2,
        projectId,
        envelopeId: envelopeId2,
      },
    ]);

    // Skips cleanly when either projects or sign is disabled for the org.
    query.mockClear();
    appOn.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const skippedSignOff = await recoverProjectsEsignAcceptances({
      runtime,
      orgId,
      enqueue: async () => undefined,
    });
    expect(skippedSignOff).toEqual({ checked: 0, enqueued: 0 });
    expect(query).not.toHaveBeenCalled();
  });
});
