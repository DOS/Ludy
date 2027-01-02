// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for relayBalanceConfirmationDispute (#14429): verifies retry-before-exhaustion,
// persisting triage_status='failed' on exhaustion or permanent 4xx, MODULE_OFF preservation,
// safe skips without wedging the outbox relay, bounded attempt tracking, and zero PII logs.
import { describe, expect, it } from 'vitest';
import { DomainError } from '@ludy/kernel-runtime';
import { BALANCE_CONFIRM_TRIAGE_RETRY_LIMIT, relayBalanceConfirmationDispute } from '../src/worker.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000001';
const EVENT_ID = '01900000-0000-7000-8000-0000000000e1';
const REQUEST_ID = '01900000-0000-7000-8000-0000000000a1';

function makeRow(payload: Record<string, unknown> = { requestId: REQUEST_ID }, eventId = EVENT_ID) {
  return { org_id: ORG_ID, event_id: eventId, payload };
}

describe('relayBalanceConfirmationDispute (#14429)', () => {
  it('runs triage_dispute with system actor and clears tracked attempts on success', async () => {
    const calls: Array<{ name: string; input: unknown; opts: Record<string, unknown> }> = [];
    const attempts = new Map<string, number>([[EVENT_ID, 2]]);
    const runtime = {
      execute: async (name: string, input: unknown, opts: Record<string, unknown>) => {
        calls.push({ name, input, opts });
        return {};
      },
    } as never;

    const outcome = await relayBalanceConfirmationDispute(runtime, makeRow({ request_id: REQUEST_ID }), attempts);
    expect(outcome).toBe('triaged');
    expect(attempts.has(EVENT_ID)).toBe(false);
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

  it('rethrows transient errors until retry limit is exhausted, then persists triage_status=failed without PII logs', async () => {
    const calls: Array<{ name: string; input: unknown; opts: Record<string, unknown> }> = [];
    const warns: string[] = [];
    const errors: string[] = [];
    const attempts = new Map<string, number>();
    const rawSecret = 'SECRET_PARTY_NAME_0109998887';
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

    await expect(
      relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
        logWarn: (l) => warns.push(l),
        logError: (l) => errors.push(l),
      }),
    ).rejects.toThrow(`deadlock on ${rawSecret}`);
    expect(attempts.get(EVENT_ID)).toBe(1);
    expect(calls.filter((c) => c.name === 'finance.balance_confirmation.mark_triage_failed')).toHaveLength(0);

    await expect(
      relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
        logWarn: (l) => warns.push(l),
        logError: (l) => errors.push(l),
      }),
    ).rejects.toThrow(`deadlock on ${rawSecret}`);
    expect(attempts.get(EVENT_ID)).toBe(2);
    expect(calls.filter((c) => c.name === 'finance.balance_confirmation.mark_triage_failed')).toHaveLength(0);

    const outcome = await relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
      logWarn: (l) => warns.push(l),
      logError: (l) => errors.push(l),
    });
    expect(outcome).toBe('failed');
    expect(attempts.has(EVENT_ID)).toBe(false);
    expect(calls[calls.length - 1]).toEqual({
      name: 'finance.balance_confirmation.mark_triage_failed',
      input: { requestId: REQUEST_ID, errorCode: 'TRIAGE_FAILED' },
      opts: {
        actor: { type: 'system', component: 'finance.balance_confirmation' },
        orgId: ORG_ID,
        idempotencyKey: `balance_confirm_triage_failed:${EVENT_ID}`,
      },
    });
    for (const line of [...warns, ...errors]) {
      expect(line).not.toContain(rawSecret);
    }
  });

  it('retries 408/409/429 DomainErrors and immediately marks permanent non-retryable 4xx as failed', async () => {
    for (const status of [408, 409, 429]) {
      const calls: string[] = [];
      const attempts = new Map<string, number>();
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
        relayBalanceConfirmationDispute(runtime, makeRow(), attempts, { logWarn: () => {}, logError: () => {} }),
      ).rejects.toMatchObject({ status });
      expect(calls).toEqual(['finance.balance_confirmation.triage_dispute']);
      expect(attempts.get(EVENT_ID)).toBe(1);
    }

    const calls: Array<{ name: string; input: unknown }> = [];
    const attempts = new Map<string, number>();
    const runtime = {
      execute: async (name: string, input: unknown) => {
        calls.push({ name, input });
        if (name === 'finance.balance_confirmation.triage_dispute') {
          throw new DomainError('VALIDATION', 422, 'bad input secret');
        }
        return { marked: true };
      },
    } as never;
    const outcome = await relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
      logWarn: () => {},
      logError: () => {},
    });
    expect(outcome).toBe('failed');
    expect(attempts.has(EVENT_ID)).toBe(false);
    expect(calls).toEqual([
      { name: 'finance.balance_confirmation.triage_dispute', input: { requestId: REQUEST_ID } },
      { name: 'finance.balance_confirmation.mark_triage_failed', input: { requestId: REQUEST_ID, errorCode: 'VALIDATION' } },
    ]);
  });

  it('rethrows MODULE_OFF immediately without marking failed or counting retries', async () => {
    const calls: string[] = [];
    const attempts = new Map<string, number>([[EVENT_ID, 2]]);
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

  it('skips missing/invalid requestId and NOT_FOUND/BALANCE_CONFIRMATION_NOT_DISPUTED/FORBIDDEN without marking failed', async () => {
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
      ['FORBIDDEN', 403],
    ] as const) {
      const seen: string[] = [];
      const attempts = new Map<string, number>([[EVENT_ID, 1]]);
      const runtime = {
        execute: async (name: string) => {
          seen.push(name);
          throw new DomainError(code, status, code);
        },
      } as never;
      const outcome = await relayBalanceConfirmationDispute(runtime, makeRow(), attempts, { logWarn: () => {}, logError: () => {} });
      expect(outcome).toBe('skipped');
      expect(attempts.has(EVENT_ID)).toBe(false);
      expect(seen).toEqual(['finance.balance_confirmation.triage_dispute']);
    }
  });

  it('keeps attempt count and rethrows when mark_triage_failed fails transiently on exhaustion, and caps map size', async () => {
    let triageCalls = 0;
    const attempts = new Map<string, number>([
      ['01900000-0000-7000-8000-0000000000f0', 1],
      [EVENT_ID, 2],
    ]);
    const runtime = {
      execute: async (name: string) => {
        if (name === 'finance.balance_confirmation.triage_dispute') {
          triageCalls += 1;
          throw new Error('db down');
        }
        throw new Error('mark db down');
      },
    } as never;

    await expect(
      relayBalanceConfirmationDispute(runtime, makeRow(), attempts, {
        maxTracked: 2,
        logWarn: () => {},
        logError: () => {},
      }),
    ).rejects.toThrow('mark db down');
    expect(triageCalls).toBe(1);
    expect(attempts.get(EVENT_ID)).toBe(3);

    // Next pass goes straight to exhaustion (does not reset to 1).
    const markAttempts = new Map<string, number>([
      ['01900000-0000-7000-8000-0000000000f1', 1],
      ['01900000-0000-7000-8000-0000000000f2', 1],
    ]);
    const runtimeTransient = {
      execute: async () => {
        throw new Error('still down');
      },
    } as never;
    await expect(
      relayBalanceConfirmationDispute(runtimeTransient, makeRow(), markAttempts, {
        maxTracked: 2,
        logWarn: () => {},
        logError: () => {},
      }),
    ).rejects.toThrow('still down');
    expect(markAttempts.size).toBe(2);
    expect(markAttempts.has('01900000-0000-7000-8000-0000000000f1')).toBe(false);
    expect(markAttempts.get(EVENT_ID)).toBe(1);

    // FORBIDDEN on mark_triage_failed skips cleanly without wedging.
    const forbiddenAttempts = new Map<string, number>([[EVENT_ID, 2]]);
    const runtimeForbidden = {
      execute: async (name: string) => {
        if (name === 'finance.balance_confirmation.triage_dispute') {
          throw new Error('boom');
        }
        throw new DomainError('FORBIDDEN', 403, 'org closed');
      },
    } as never;
    expect(
      await relayBalanceConfirmationDispute(runtimeForbidden, makeRow(), forbiddenAttempts, {
        logWarn: () => {},
        logError: () => {},
      }),
    ).toBe('skipped');
    expect(forbiddenAttempts.has(EVENT_ID)).toBe(false);
  });
});
