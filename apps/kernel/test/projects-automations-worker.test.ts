// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import type { Kysely } from 'kysely';
import type { Database } from '@ludy/db';
import type { Runtime } from '@ludy/kernel-runtime';
import { sweepProjectsAutomationOverdue } from '../src/projects-automations-worker.ts';

function fakeOverdueDb(rows: Array<{ org_id: string; project_id: string; task_id: string; due: Date }>): Kysely<Database> {
  return {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: () => ({ query: {}, sql: 'SELECT 1', parameters: [] }),
      executeQuery: async () => ({ rows }),
    }),
  } as unknown as Kysely<Database>;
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
