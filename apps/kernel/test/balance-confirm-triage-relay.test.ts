// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for relayBalanceConfirmationDispute (#14429): verifies retry-before-exhaustion
// (both attempt count and minimum elapsed retry window), persisting triage_status='failed'
// without an idempotencyKey so redeliveries with changed error codes never trigger
// IDEMPOTENCY_MISMATCH, FORBIDDEN handling (missing grant inside triage vs closed org),
// permanent 4xx handling, MODULE_OFF preservation, safe skips, bounded tracking, and zero PII logs.
import { describe, expect, it } from 'vitest';
import { DomainError } from '@ludy/kernel-runtime';
import {
  BALANCE_CONFIRM_TRIAGE_MIN_RETRY_WINDOW_MS,
  BALANCE_CONFIRM_TRIAGE_RETRY_LIMIT,
  relayBalanceConfirmationDispute,
  type BalanceConfirmTriageAttempt,
} from '../src/worker.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000001';
const EVENT_ID = '01900000-0000-7000-8000-0000000000e1';
const REQUEST_ID = '01900000-0000-7000-8000-0000000000a1';

function makeRow(payload: Record<string, unknown> = { requestId: REQUEST_ID }, eventId = EVENT_ID) {
  return { org_id: ORG_ID, event_id: eventId, payload };
}

describe('relayBalanceConfirmationDispute (#14429)', () => {
  it('runs triage_dispute with system actor and keeps attempt entry until caller confirms commit', async () => {
    const calls: Array<{ name: string; input: unknown; opts: Record<string, unknown> }> = [];
    const attempts = new Map<string, BalanceConfirmTriageAttempt>([
      [EVENT_ID, { count: 2, firstFailedAt: 1_000 }],
    ]);
    const runtime = {
      execute: async (name: string, input: unknown, opts: Record<string, unknown>) => {
        calls.push({ name, input, opts });
        return {};
      },
    } as never;

    const outcome = await relayBalanceConfirmationDispute(runtime, makeRow({ request_id: REQUEST_ID }), attempts);
    expect(outcome).toBe('triaged');
    expect(attempts.has(EVENT_ID)).toBe(true);
    expect(calls).toEqual([
      {
        name: 'finance.balance_confirmation.triage_dispute',
        input: { requestId: REQUEST_ID },
        opts: {
          actor: { type: 'system', component: 'finance.balance_confirmation' },
          orgId: ORG_ID,
          idempotencyKey: `balance_confirm_triage:${EVENT_ID}`,
        },
      },
    ]);
  });

  it('requires both retry limit and minRetryWindowMs before persisting triage_status=failed without idempotencyKey or PII logs', async () => {
    const calls: Array<{ name: string; input: unknown; opts: Record<string, unknown> }> = [];
    const warns: string[] = [];
    const errors: string[] = [];
    const attempts = new Map<string, BalanceConfirmTriageAttempt>();
    const rawSecret = 'SECRET_PARTY_NAME_0109998887';
    let clock = 100_000;
    const runtime = {
      execute: async (name: string, input: unknown, opts: Record<string, unknown>) => {
        calls.push({ name, input, opts });
        if (name === 'finance.balance_confirmation.triage_dispute') {
          throw new Error(`deadlock on ${rawSecret}`);
        }
        return { marked: true };
      },
    } as never;

    expect(BALANCE_CONFIRM_TRIAGE_RETRY_LIMIT).toBe(3);
    expect(BALANCE_CONFIRM_TRIAGE_MIN_RETRY_WINDOW_MS).toBe(30_000);

    // Attempt 1 at t=0s -> retries
    await expect(
      relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
        now: () => clock,
        logWarn: (l) => warns.push(l),
        logError: (l) => errors.push(l),
      }),
    ).rejects.toThrow(`deadlock on ${rawSecret}`);
    expect(attempts.get(EVENT_ID)).toEqual({ count: 1, firstFailedAt: 100_000 });

    // Attempt 2 at t=1s -> retries
    clock = 101_000;
    await expect(
      relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
        now: () => clock,
        logWarn: (l) => warns.push(l),
        logError: (l) => errors.push(l),
      }),
    ).rejects.toThrow(`deadlock on ${rawSecret}`);
    expect(attempts.get(EVENT_ID)).toEqual({ count: 2, firstFailedAt: 100_000 });

    // Attempt 3 at t=2s -> count reached, window NOT reached -> still retries!
    clock = 102_000;
    await expect(
      relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
        now: () => clock,
        logWarn: (l) => warns.push(l),
        logError: (l) => errors.push(l),
      }),
    ).rejects.toThrow(`deadlock on ${rawSecret}`);
    expect(attempts.get(EVENT_ID)).toEqual({ count: 3, firstFailedAt: 100_000 });
    expect(calls.filter((c) => c.name === 'finance.balance_confirmation.mark_triage_failed')).toHaveLength(0);

    // Attempt 4 at t=31s -> count >= 3 AND elapsed >= 30s -> marks failed WITHOUT idempotencyKey!
    clock = 131_000;
    const outcome = await relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
      now: () => clock,
      logWarn: (l) => warns.push(l),
      logError: (l) => errors.push(l),
    });
    expect(outcome).toBe('failed');
    // Exhausted entry stays in map until relayBatch commits (prevents staggered-batch livelock).
    expect(attempts.get(EVENT_ID)).toEqual({ count: 4, firstFailedAt: 100_000 });
    expect(calls[calls.length - 1]).toEqual({
      name: 'finance.balance_confirmation.mark_triage_failed',
      input: { requestId: REQUEST_ID, errorCode: 'TRIAGE_FAILED' },
      opts: {
        actor: { type: 'system', component: 'finance.balance_confirmation' },
        orgId: ORG_ID,
      },
    });
    expect(calls[calls.length - 1]!.opts).not.toHaveProperty('idempotencyKey');
    for (const line of [...warns, ...errors]) {
      expect(line).not.toContain(rawSecret);
    }
  });

  it('handles redelivery with a different errorCode without IDEMPOTENCY_MISMATCH and treats marked=false as skipped', async () => {
    const calls: Array<{ name: string; input: unknown; opts: Record<string, unknown> }> = [];
    let failCode = 'INTERNAL';
    let alreadyMarked = false;
    const attempts = new Map<string, BalanceConfirmTriageAttempt>();
    const runtime = {
      execute: async (name: string, input: unknown, opts: Record<string, unknown>) => {
        calls.push({ name, input, opts });
        if (name === 'finance.balance_confirmation.triage_dispute') {
          throw new DomainError(failCode, 422, failCode);
        }
        expect(opts).not.toHaveProperty('idempotencyKey');
        if (alreadyMarked) return { marked: false };
        alreadyMarked = true;
        return { marked: true };
      },
    } as never;

    const first = await relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
      logWarn: () => {},
      logError: () => {},
    });
    expect(first).toBe('failed');

    // Simulate relayBatch rollback + redelivery where triage fails with a different error code.
    failCode = 'INVALID';
    const second = await relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
      logWarn: () => {},
      logError: () => {},
    });
    expect(second).toBe('skipped');
    expect(calls.filter((c) => c.name === 'finance.balance_confirmation.mark_triage_failed').map((c) => c.input)).toEqual([
      { requestId: REQUEST_ID, errorCode: 'INTERNAL' },
      { requestId: REQUEST_ID, errorCode: 'INVALID' },
    ]);
  });

  it('retries 409/429 DomainErrors, marks permanent 4xx and triage FORBIDDEN as failed, and skips closed-org FORBIDDEN from mark', async () => {
    for (const status of [409, 429] as const) {
      const calls: string[] = [];
      const attempts = new Map<string, BalanceConfirmTriageAttempt>();
      const runtime = {
        execute: async (name: string) => {
          calls.push(name);
          if (name === 'finance.balance_confirmation.triage_dispute') {
            throw new DomainError('TRANSIENT_ERR', status, 'retry me');
          }
          return { marked: true };
        },
      } as never;
      await expect(
        relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
          now: () => 1_000,
          logWarn: () => {},
          logError: () => {},
        }),
      ).rejects.toMatchObject({ status });
      expect(calls).toEqual(['finance.balance_confirmation.triage_dispute']);
      expect(attempts.get(EVENT_ID)).toEqual({ count: 1, firstFailedAt: 1_000 });
    }

    // FORBIDDEN from triage (e.g. Postgres 42501 inside triage) attempts mark_triage_failed.
    const forbiddenCalls: Array<{ name: string; input: unknown }> = [];
    const runtimeTriageForbidden = {
      execute: async (name: string, input: unknown) => {
        forbiddenCalls.push({ name, input });
        if (name === 'finance.balance_confirmation.triage_dispute') {
          throw new DomainError('FORBIDDEN', 403, 'permission denied');
        }
        return { marked: true };
      },
    } as never;
    expect(
      await relayBalanceConfirmationDispute(runtimeTriageForbidden, makeRow(), new Map(), {
        logWarn: () => {},
        logError: () => {},
      }),
    ).toBe('failed');
    expect(forbiddenCalls).toEqual([
      { name: 'finance.balance_confirmation.triage_dispute', input: { requestId: REQUEST_ID } },
      { name: 'finance.balance_confirmation.mark_triage_failed', input: { requestId: REQUEST_ID, errorCode: 'FORBIDDEN' } },
    ]);

    // FORBIDDEN from mark_triage_failed (e.g. closed org TENANT_NOT_ACTIVE) skips cleanly.
    const runtimeOrgClosed = {
      execute: async () => {
        throw new DomainError('FORBIDDEN', 403, 'org closed');
      },
    } as never;
    expect(
      await relayBalanceConfirmationDispute(runtimeOrgClosed, makeRow(), new Map(), {
        logWarn: () => {},
        logError: () => {},
      }),
    ).toBe('skipped');

    // Permanent 4xx from mark_triage_failed skips cleanly instead of wedging the relay.
    const runtimeMark4xx = {
      execute: async (name: string) => {
        if (name === 'finance.balance_confirmation.triage_dispute') {
          throw new DomainError('VALIDATION', 422, 'bad triage');
        }
        throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'mismatch');
      },
    } as never;
    expect(
      await relayBalanceConfirmationDispute(runtimeMark4xx, makeRow(), new Map(), {
        logWarn: () => {},
        logError: () => {},
      }),
    ).toBe('skipped');
  });

  it('rethrows MODULE_OFF immediately without marking failed or counting retries', async () => {
    const calls: string[] = [];
    const attempts = new Map<string, BalanceConfirmTriageAttempt>([
      [EVENT_ID, { count: 2, firstFailedAt: 1_000 }],
    ]);
    const runtime = {
      execute: async (name: string) => {
        calls.push(name);
        throw new DomainError('MODULE_OFF', 404, 'finance off', { module: 'finance' });
      },
    } as never;

    await expect(
      relayBalanceConfirmationDispute(runtime, makeRow(), attempts, { logWarn: () => {}, logError: () => {} }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF' });
    expect(attempts.has(EVENT_ID)).toBe(false);
    expect(calls).toEqual(['finance.balance_confirmation.triage_dispute']);
  });

  it('skips missing/invalid requestId and NOT_FOUND/BALANCE_CONFIRMATION_NOT_DISPUTED without marking failed', async () => {
    const calls: string[] = [];
    const runtimeNoop = {
      execute: async (name: string) => {
        calls.push(name);
        return {};
      },
    } as never;
    expect(await relayBalanceConfirmationDispute(runtimeNoop, makeRow({}), new Map(), { logWarn: () => {} })).toBe('skipped');
    expect(
      await relayBalanceConfirmationDispute(runtimeNoop, makeRow({ requestId: 'not-a-uuid' }), new Map(), { logWarn: () => {} }),
    ).toBe('skipped');
    expect(calls).toEqual([]);

    for (const [code, status] of [
      ['NOT_FOUND', 404],
      ['BALANCE_CONFIRMATION_NOT_DISPUTED', 422],
    ] as const) {
      const seen: string[] = [];
      const attempts = new Map<string, BalanceConfirmTriageAttempt>([
        [EVENT_ID, { count: 1, firstFailedAt: 1_000 }],
      ]);
      const runtime = {
        execute: async (name: string) => {
          seen.push(name);
          throw new DomainError(code, status, code);
        },
      } as never;
      const outcome = await relayBalanceConfirmationDispute(runtime, makeRow(), attempts, { logWarn: () => {}, logError: () => {} });
      expect(outcome).toBe('skipped');
      expect(attempts.has(EVENT_ID)).toBe(true);
      expect(seen).toEqual(['finance.balance_confirmation.triage_dispute']);
    }
  });

  it('prevents livelock when two staggered failing events share a rolled-back relay batch', async () => {
    const eventA = '01900000-0000-7000-8000-0000000000ea';
    const eventB = '01900000-0000-7000-8000-0000000000eb';
    const marked = new Set<string>();
    const attempts = new Map<string, BalanceConfirmTriageAttempt>();
    let clock = 0;
    const runtime = {
      execute: async (name: string, input: { requestId: string }) => {
        if (name === 'finance.balance_confirmation.triage_dispute') {
          throw new DomainError('INTERNAL', 500, 'transient failure');
        }
        if (marked.has(input.requestId)) return { marked: false };
        marked.add(input.requestId);
        return { marked: true };
      },
    } as never;

    const runStep = (eventId: string, requestId: string) =>
      relayBalanceConfirmationDispute(runtime, makeRow({ requestId }, eventId), attempts, {
        now: () => clock,
        logWarn: () => {},
        logError: () => {},
      });

    // t=0: A starts failing; t=15s: B starts failing.
    await expect(runStep(eventA, '01900000-0000-7000-8000-0000000000aa')).rejects.toMatchObject({ status: 500 });
    clock = 15_000;
    await expect(runStep(eventA, '01900000-0000-7000-8000-0000000000aa')).rejects.toMatchObject({ status: 500 });
    await expect(runStep(eventB, '01900000-0000-7000-8000-0000000000bb')).rejects.toMatchObject({ status: 500 });

    // t=30s: A exhausts and is marked failed; B still throws -> batch rolls back (caller does NOT delete A).
    clock = 30_000;
    expect(await runStep(eventA, '01900000-0000-7000-8000-0000000000aa')).toBe('failed');
    await expect(runStep(eventB, '01900000-0000-7000-8000-0000000000bb')).rejects.toMatchObject({ status: 500 });

    // t=31s: A is redelivered and MUST NOT throw or reset its window.
    clock = 31_000;
    expect(await runStep(eventA, '01900000-0000-7000-8000-0000000000aa')).toBe('skipped');
    await expect(runStep(eventB, '01900000-0000-7000-8000-0000000000bb')).rejects.toMatchObject({ status: 500 });

    // t=45s: both A and B complete without throwing so the relay batch commits.
    clock = 45_000;
    const results = await Promise.allSettled([
      runStep(eventA, '01900000-0000-7000-8000-0000000000aa'),
      runStep(eventB, '01900000-0000-7000-8000-0000000000bb'),
    ]);
    expect(results).toEqual([
      { status: 'fulfilled', value: 'skipped' },
      { status: 'fulfilled', value: 'failed' },
    ]);
  });

  it('keeps attempt count/window and rethrows when mark_triage_failed fails transiently on exhaustion, and caps map size', async () => {
    const attempts = new Map<string, BalanceConfirmTriageAttempt>([
      ['01900000-0000-7000-8000-0000000000f0', { count: 1, firstFailedAt: 1_000 }],
      [EVENT_ID, { count: 2, firstFailedAt: 1_000 }],
    ]);
    const runtime = {
      execute: async (name: string) => {
        if (name === 'finance.balance_confirmation.triage_dispute') {
          throw new Error('db down');
        }
        throw new Error('mark db down');
      },
    } as never;

    await expect(
      relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
        maxTracked: 2,
        now: () => 40_000,
        logWarn: () => {},
        logError: () => {},
      }),
    ).rejects.toThrow('mark db down');
    expect(attempts.get(EVENT_ID)).toEqual({ count: 3, firstFailedAt: 1_000 });

    const markAttempts = new Map<string, BalanceConfirmTriageAttempt>([
      ['01900000-0000-7000-8000-0000000000f1', { count: 1, firstFailedAt: 1_000 }],
      ['01900000-0000-7000-8000-0000000000f2', { count: 1, firstFailedAt: 1_000 }],
    ]);
    const runtimeTransient = {
      execute: async () => {
        throw new Error('still down');
      },
    } as never;
    await expect(
      relayBalanceConfirmationDispute(runtimeTransient, makeRow(), markAttempts, {
        maxTracked: 2,
        now: () => 5_000,
        logWarn: () => {},
        logError: () => {},
      }),
    ).rejects.toThrow('still down');
    expect(markAttempts.size).toBe(2);
    expect(markAttempts.has('01900000-0000-7000-8000-0000000000f1')).toBe(false);
    expect(markAttempts.get(EVENT_ID)).toEqual({ count: 1, firstFailedAt: 5_000 });
  });
});
