// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 81 (#8503): the scheduled send sweep. Each due draft runs sign.envelope.scheduled_send_run;
// a refused send is recorded once through sign.envelope.scheduled_send_fail with a mapped code, a
// transient error (RETRY, MODULE_OFF, 429, 5xx or non-domain) leaves the schedule for the next tick
// until it is past the grace window.
import { beforeEach, describe, expect, it } from 'vitest';
import { DomainError } from '@ludy/kernel-runtime';
import { resolveScheduledSendNow } from '@ludy/mod-sign';
import {
  SIGN_SCHEDULED_SEND_BATCH,
  SIGN_SCHEDULED_SEND_CANDIDATE_LIMIT,
  isTransientScheduledSendError,
  orderScheduledSendCandidates,
  resetScheduledSendTransientFailures,
  scheduledSendFailureCode,
  sweepSignScheduledSends,
  type SignSweepDeps,
} from '../src/sign-worker.ts';

const ORG_A = '11111111-2222-4333-8444-5555555555a1';
const ORG_B = '11111111-2222-4333-8444-5555555555b2';
const ENV_1 = '22222222-3333-4444-8555-666666666601';
const ENV_2 = '22222222-3333-4444-8555-666666666602';

const NOW = new Date('2027-05-24T02:00:00.000Z');

interface DueRow {
  org_id: string;
  envelope_id: string;
  scheduled_send_at: string;
}

function fakeWorkerDb(rows: DueRow[], seen: unknown[] = []): SignSweepDeps['workerDb'] {
  const fakeExecutor = {
    executeQuery: async (query: unknown) => {
      seen.push(query);
      return { rows };
    },
    compileQuery: (q: unknown) => q,
    transformQuery: (q: unknown) => q,
    withPlugins: () => fakeExecutor,
    withPlugin: () => fakeExecutor,
    withoutPlugins: () => fakeExecutor,
  };
  return { getExecutor: () => fakeExecutor } as unknown as SignSweepDeps['workerDb'];
}

interface Call {
  name: string;
  input: Record<string, unknown>;
  orgId: string;
}

function fakeRuntime(opts: {
  appOn?: (orgId: string) => boolean;
  run?: (input: Record<string, unknown>) => unknown;
  fail?: (input: Record<string, unknown>) => unknown;
}) {
  const calls: Call[] = [];
  const appOnCalls: string[] = [];
  const runtime = {
    appOn: async (orgId: string) => {
      appOnCalls.push(orgId);
      return opts.appOn ? opts.appOn(orgId) : true;
    },
    execute: async (name: string, input: Record<string, unknown>, options: { orgId: string }) => {
      calls.push({ name, input, orgId: options.orgId });
      if (name === 'sign.envelope.scheduled_send_run') {
        return opts.run ? opts.run(input) : { envelopeId: input.envelopeId, status: 'sent' };
      }
      if (name === 'sign.envelope.scheduled_send_fail') {
        return opts.fail ? opts.fail(input) : { envelopeId: input.envelopeId, status: 'failed' };
      }
      throw new Error(`unexpected command ${name}`);
    },
  };
  return { runtime: runtime as unknown as SignSweepDeps['runtime'], calls, appOnCalls };
}

const silentLog = { error: () => {} };

describe('scheduledSendFailureCode (#8503)', () => {
  it('keeps the known failure codes and maps every other refusal to SIGN_SEND_REJECTED', () => {
    expect(scheduledSendFailureCode(new DomainError('SIGN_SCHEDULE_CONTENT_CHANGED', 409, 'x'))).toBe(
      'SIGN_SCHEDULE_CONTENT_CHANGED',
    );
    expect(scheduledSendFailureCode(new DomainError('SIGN_SCHEDULE_SENDER_INVALID', 409, 'x'))).toBe(
      'SIGN_SCHEDULE_SENDER_INVALID',
    );
    expect(scheduledSendFailureCode(new DomainError('SIGN_APPROVAL_STALE', 409, 'x'))).toBe('SIGN_APPROVAL_STALE');
    expect(scheduledSendFailureCode(new DomainError('SIGN_APPROVAL_THRESHOLD_REQUIRED', 409, 'x'))).toBe(
      'SIGN_APPROVAL_THRESHOLD_REQUIRED',
    );
    expect(scheduledSendFailureCode(new DomainError('SIGN_NO_SIGNERS', 409, 'x'))).toBe('SIGN_SEND_REJECTED');
    expect(scheduledSendFailureCode(new DomainError('SIGN_FIELD_REQUIRED', 409, 'x'))).toBe('SIGN_SEND_REJECTED');
  });

  it('treats RETRY, MODULE_OFF, 429 and 5xx (and non-domain errors) as transient, other refusals as final', () => {
    expect(isTransientScheduledSendError(new Error('connection reset'))).toBe(true);
    expect(isTransientScheduledSendError(new DomainError('RETRY', 409, 'x'))).toBe(true);
    expect(isTransientScheduledSendError(new DomainError('OVERLOADED', 503, 'x'))).toBe(true);
    expect(isTransientScheduledSendError(new DomainError('INTERNAL', 500, 'x'))).toBe(true);
    expect(isTransientScheduledSendError(new DomainError('MODULE_OFF', 404, 'x'))).toBe(true);
    expect(isTransientScheduledSendError(new DomainError('RATE_LIMITED', 429, 'x'))).toBe(true);
    expect(isTransientScheduledSendError(new DomainError('SIGN_SCHEDULE_CONTENT_CHANGED', 409, 'x'))).toBe(false);
    expect(isTransientScheduledSendError(new DomainError('SIGN_NO_SIGNERS', 409, 'x'))).toBe(false);
    expect(isTransientScheduledSendError(new DomainError('NOT_FOUND', 404, 'x'))).toBe(false);
  });

  it('bounds one tick to 50 executions while scanning up to 200 due candidates', () => {
    expect(SIGN_SCHEDULED_SEND_BATCH).toBe(50);
    expect(SIGN_SCHEDULED_SEND_CANDIDATE_LIMIT).toBe(200);
  });
});

describe('sweepSignScheduledSends (#8503)', () => {
  beforeEach(() => {
    resetScheduledSendTransientFailures();
  });

  it('sends each due draft through its own run command in its org and checks the app once per org', async () => {
    const seen: unknown[] = [];
    const seenClock: Date[] = [];
    const { runtime, calls, appOnCalls } = fakeRuntime({
      run: (input) => {
        seenClock.push(resolveScheduledSendNow(new Date(0)));
        return { envelopeId: input.envelopeId, status: 'sent' };
      },
    });
    const totals = await sweepSignScheduledSends({
      workerDb: fakeWorkerDb(
        [
          { org_id: ORG_A, envelope_id: ENV_1, scheduled_send_at: '2027-05-24T01:59:00.000Z' },
          { org_id: ORG_A, envelope_id: ENV_2, scheduled_send_at: '2027-05-24T01:59:30.000Z' },
        ],
        seen,
      ),
      runtime,
      now: NOW,
      log: silentLog,
    });
    expect(seen).toHaveLength(1);
    expect(totals).toEqual({ due: 2, sent: 2, failed: 0, skipped: 0, errors: 0 });
    expect(appOnCalls).toEqual([ORG_A]);
    expect(seenClock).toEqual([NOW, NOW]);
    expect(calls).toEqual([
      { name: 'sign.envelope.scheduled_send_run', input: { envelopeId: ENV_1 }, orgId: ORG_A },
      { name: 'sign.envelope.scheduled_send_run', input: { envelopeId: ENV_2 }, orgId: ORG_A },
    ]);
  });

  it('counts a run another sweep already handled as skipped', async () => {
    const { runtime } = fakeRuntime({ run: (input) => ({ envelopeId: input.envelopeId, status: 'skipped' }) });
    const totals = await sweepSignScheduledSends({
      workerDb: fakeWorkerDb([{ org_id: ORG_A, envelope_id: ENV_1, scheduled_send_at: '2027-05-24T01:59:00.000Z' }]),
      runtime,
      now: NOW,
      log: silentLog,
    });
    expect(totals).toEqual({ due: 1, sent: 0, failed: 0, skipped: 1, errors: 0 });
  });

  it('records a refused send once with the mapped code and the exact scheduled time', async () => {
    const { runtime, calls } = fakeRuntime({
      run: () => {
        throw new DomainError('SIGN_SCHEDULE_CONTENT_CHANGED', 409, 'changed');
      },
    });
    const totals = await sweepSignScheduledSends({
      workerDb: fakeWorkerDb([{ org_id: ORG_B, envelope_id: ENV_1, scheduled_send_at: '2027-05-24T01:30:00+00:00' }]),
      runtime,
      now: NOW,
      log: silentLog,
    });
    expect(totals).toEqual({ due: 1, sent: 0, failed: 1, skipped: 0, errors: 0 });
    expect(calls[1]).toEqual({
      name: 'sign.envelope.scheduled_send_fail',
      input: { envelopeId: ENV_1, scheduledSendAt: '2027-05-24T01:30:00.000Z', errorCode: 'SIGN_SCHEDULE_CONTENT_CHANGED' },
      orgId: ORG_B,
    });
  });

  it('maps an unknown refusal to SIGN_SEND_REJECTED and counts a stale fail as skipped', async () => {
    const { runtime, calls } = fakeRuntime({
      run: () => {
        throw new DomainError('SIGN_NO_SIGNERS', 409, 'no signers');
      },
      fail: (input) => ({ envelopeId: input.envelopeId, status: 'skipped' }),
    });
    const totals = await sweepSignScheduledSends({
      workerDb: fakeWorkerDb([{ org_id: ORG_A, envelope_id: ENV_1, scheduled_send_at: '2027-05-24T01:30:00.000Z' }]),
      runtime,
      now: NOW,
      log: silentLog,
    });
    expect(totals).toEqual({ due: 1, sent: 0, failed: 0, skipped: 1, errors: 0 });
    expect(calls[1]?.input.errorCode).toBe('SIGN_SEND_REJECTED');
  });

  it.each([
    ['a plain error', () => new Error('connection reset')],
    ['a RETRY domain error', () => new DomainError('RETRY', 409, 'serialization')],
    ['an INTERNAL domain error', () => new DomainError('INTERNAL', 500, 'db blip')],
    ['an OVERLOADED domain error', () => new DomainError('OVERLOADED', 503, 'overloaded')],
  ])('leaves the schedule for the next tick on %s inside the grace window', async (_label, makeError) => {
    const errors: unknown[][] = [];
    const { runtime, calls } = fakeRuntime({
      run: () => {
        throw makeError();
      },
    });
    const totals = await sweepSignScheduledSends({
      workerDb: fakeWorkerDb([{ org_id: ORG_A, envelope_id: ENV_1, scheduled_send_at: '2027-05-24T01:00:00.000Z' }]),
      runtime,
      now: NOW,
      log: { error: (...args: unknown[]) => errors.push(args) },
    });
    expect(totals).toEqual({ due: 1, sent: 0, failed: 0, skipped: 0, errors: 1 });
    expect(calls.map((c) => c.name)).toEqual(['sign.envelope.scheduled_send_run']);
    expect(errors).toHaveLength(1);
    // The log line names only a short envelope prefix, never content.
    expect(String(errors[0]?.[0])).toContain(ENV_1.slice(0, 8));
    expect(String(errors[0]?.[0])).not.toContain(ENV_1);
  });

  it.each([
    ['a plain error', () => new Error('timeout')],
    ['a RETRY domain error', () => new DomainError('RETRY', 409, 'deadlock')],
  ])('records %s past the grace window as missed', async (_label, makeError) => {
    const { runtime, calls } = fakeRuntime({
      run: () => {
        throw makeError();
      },
    });
    const totals = await sweepSignScheduledSends({
      workerDb: fakeWorkerDb([{ org_id: ORG_A, envelope_id: ENV_1, scheduled_send_at: '2027-05-22T23:00:00.000Z' }]),
      runtime,
      now: NOW,
      log: silentLog,
    });
    expect(totals).toEqual({ due: 1, sent: 0, failed: 1, skipped: 0, errors: 1 });
    expect(calls[1]).toMatchObject({
      name: 'sign.envelope.scheduled_send_fail',
      input: { envelopeId: ENV_1, errorCode: 'SIGN_SCHEDULE_MISSED' },
    });
  });

  it('skips drafts of an org whose sign app is off without running any command', async () => {
    const { runtime, calls, appOnCalls } = fakeRuntime({ appOn: (orgId) => orgId !== ORG_B });
    const totals = await sweepSignScheduledSends({
      workerDb: fakeWorkerDb([
        { org_id: ORG_B, envelope_id: ENV_1, scheduled_send_at: '2027-05-24T01:59:00.000Z' },
        { org_id: ORG_B, envelope_id: ENV_2, scheduled_send_at: '2027-05-24T01:59:10.000Z' },
        { org_id: ORG_A, envelope_id: ENV_2, scheduled_send_at: '2027-05-24T01:59:20.000Z' },
      ]),
      runtime,
      now: NOW,
      log: silentLog,
    });
    expect(totals).toEqual({ due: 3, sent: 1, failed: 0, skipped: 2, errors: 0 });
    expect(appOnCalls).toEqual([ORG_B, ORG_A]);
    expect(calls).toEqual([
      { name: 'sign.envelope.scheduled_send_run', input: { envelopeId: ENV_2 }, orgId: ORG_A },
    ]);
  });

  it('keeps sweeping when recording a failure itself fails', async () => {
    const { runtime } = fakeRuntime({
      run: (input) => {
        if (input.envelopeId === ENV_1) throw new DomainError('SIGN_APPROVAL_STALE', 409, 'stale');
        return { envelopeId: input.envelopeId, status: 'sent' };
      },
      fail: () => {
        throw new Error('db down');
      },
    });
    const totals = await sweepSignScheduledSends({
      workerDb: fakeWorkerDb([
        { org_id: ORG_A, envelope_id: ENV_1, scheduled_send_at: '2027-05-24T01:59:00.000Z' },
        { org_id: ORG_A, envelope_id: ENV_2, scheduled_send_at: '2027-05-24T01:59:10.000Z' },
      ]),
      runtime,
      now: NOW,
      log: silentLog,
    });
    expect(totals).toEqual({ due: 2, sent: 1, failed: 0, skipped: 0, errors: 1 });
  });

  it('prevents 50 transiently failing envelopes from starving newly due envelopes on subsequent ticks (#8588)', async () => {
    const failingIds = Array.from(
      { length: SIGN_SCHEDULED_SEND_BATCH },
      (_, idx) => `22222222-3333-4444-8555-${String(idx + 1).padStart(12, '0')}`,
    );
    const failingSet = new Set(failingIds);
    const freshIds = Array.from(
      { length: 5 },
      (_, idx) => `33333333-4444-4555-8666-${String(idx + 1).padStart(12, '0')}`,
    );

    const failingRows: DueRow[] = failingIds.map((id, idx) => ({
      org_id: ORG_A,
      envelope_id: id,
      scheduled_send_at: new Date(NOW.getTime() - (60 - idx) * 1000).toISOString(),
    }));

    // Tick 1: all 50 earlier due rows fail transiently inside the 24 h grace window.
    const tick1Runtime = fakeRuntime({
      run: (input) => {
        if (failingSet.has(String(input.envelopeId))) {
          throw new DomainError('RETRY', 409, 'transient contention');
        }
        return { envelopeId: input.envelopeId, status: 'sent' };
      },
    });
    const tick1 = await sweepSignScheduledSends({
      workerDb: fakeWorkerDb(failingRows),
      runtime: tick1Runtime.runtime,
      now: NOW,
      log: silentLog,
    });
    expect(tick1).toEqual({ due: 50, sent: 0, failed: 0, skipped: 0, errors: 50 });

    // Tick 2 (5 minutes later): 5 newly due envelopes arrive behind the 50 failing ones in SQL order.
    const tick2Now = new Date(NOW.getTime() + 5 * 60_000);
    const freshRows: DueRow[] = freshIds.map((id, idx) => ({
      org_id: ORG_B,
      envelope_id: id,
      scheduled_send_at: new Date(tick2Now.getTime() - (10 - idx) * 1000).toISOString(),
    }));
    const tick2Runtime = fakeRuntime({
      run: (input) => {
        if (failingSet.has(String(input.envelopeId))) {
          throw new DomainError('OVERLOADED', 503, 'still overloaded');
        }
        return { envelopeId: input.envelopeId, status: 'sent' };
      },
    });
    const tick2 = await sweepSignScheduledSends({
      workerDb: fakeWorkerDb([...failingRows, ...freshRows]),
      runtime: tick2Runtime.runtime,
      now: tick2Now,
      log: silentLog,
    });
    // Capped at 50 runs total: all 5 newly due envelopes run first and succeed, plus 45 retries.
    expect(tick2).toEqual({ due: 55, sent: 5, failed: 0, skipped: 0, errors: 45 });
    expect(tick2Runtime.calls).toHaveLength(SIGN_SCHEDULED_SEND_BATCH);
    expect(tick2Runtime.calls.slice(0, 5).map((c) => c.input.envelopeId)).toEqual(freshIds);

    // Tick 3: the 5 failing rows that waited on tick 2 (count = 1) retry ahead of the 45 that just failed twice (count = 2).
    const tick3Now = new Date(NOW.getTime() + 10 * 60_000);
    const tick3Runtime = fakeRuntime({
      run: (input) => ({ envelopeId: input.envelopeId, status: 'sent' }),
    });
    const tick3 = await sweepSignScheduledSends({
      workerDb: fakeWorkerDb(failingRows),
      runtime: tick3Runtime.runtime,
      now: tick3Now,
      log: silentLog,
    });
    expect(tick3).toEqual({ due: 50, sent: 50, failed: 0, skipped: 0, errors: 0 });
    expect(tick3Runtime.calls.slice(0, 5).map((c) => c.input.envelopeId)).toEqual(failingIds.slice(45));

    // Also check pure ordering stability on equal failure counts.
    const tracker = new Map([
      [`${ORG_A}:${ENV_1}`, { count: 2, lastFailedAtMs: NOW.getTime() }],
    ]);
    expect(
      orderScheduledSendCandidates(
        [
          { org_id: ORG_A, envelope_id: ENV_1 },
          { org_id: ORG_A, envelope_id: ENV_2 },
        ],
        tracker,
      ),
    ).toEqual([
      { org_id: ORG_A, envelope_id: ENV_2 },
      { org_id: ORG_A, envelope_id: ENV_1 },
    ]);
  });
});
