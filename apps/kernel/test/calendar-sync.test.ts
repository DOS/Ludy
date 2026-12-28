// SPDX-License-Identifier: AGPL-3.0-only
// The calendar sync (#2123) against a fake runtime and a fake adapter: when it renews a token, what it hands to the
// kernel, and how it ends a connection the provider refused. No database, no network.
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { CalendarAdapter, CalendarWriteResult } from '@ludy/channel';
import { busyPieces, cutOut, writeBackBackoffMs } from '@ludy/kernel';
import { CALENDAR_LINK_MAX_ATTEMPTS, calendarBinding } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, parseVaultKey, type Runtime } from '@ludy/kernel-runtime';
import { runCalendarDisconnect, runCalendarSync, runCalendarWriteBack, syncCalendars } from '../src/calendar-sync.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const CONNECTION = '22222222-2222-4222-8222-222222222222';
const ACCOUNT = 'lan@gmail.test';
const NOW = new Date('2026-11-03T05:30:00Z');
const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
const seal = (secret: string) => {
  const s = vault.seal(secret, calendarBinding(ORG, 'google', ACCOUNT));
  return { provider: 'google', externalAccount: ACCOUNT, keyId: s.keyId, envelope: s.envelope.toString('base64') };
};
const SECRET = JSON.stringify({ accessToken: 'a-1', refreshToken: 'r-1' });

interface Call {
  kind: 'query' | 'execute';
  name: string;
  input: Record<string, unknown>;
}

function fakeRuntime(
  state: { status: string; provider: string; expiresAt: string | null; updatedAt: string; writeBack?: boolean; readEvents?: boolean } | null,
  credential: unknown,
  plan: { actions: unknown[] } = { actions: [] },
  behaviour: { settleFails?: Error; crm?: boolean } = {},
) {
  const calls: Call[] = [];
  const runtime = {
    installed: (module: string) => module !== 'crm' || behaviour.crm !== false,
    appOn: async () => true,
    query: async (name: string, input: Record<string, unknown>) => {
      calls.push({ kind: 'query', name, input });
      if (name === 'kernel.calendar.connection_state') return state;
      if (name === 'kernel.calendar.writeback_plan') return plan;
      if (name === 'kernel.calendar.credential') {
        if (credential instanceof Error) throw credential;
        return credential;
      }
      throw new Error(`unexpected query ${name}`);
    },
    execute: async (name: string, input: Record<string, unknown>) => {
      calls.push({ kind: 'execute', name, input });
      if (name === 'crm.booking.meeting_settle' && behaviour.settleFails) throw behaviour.settleFails;
      if (name === 'kernel.calendar.busy_replace') return { replaced: true, added: 2, removed: 1 };
      if (name === 'kernel.calendar.refresh') return { refreshed: true, updatedAt: '2026-11-03T05:30:00.000Z' };
      if (name === 'kernel.calendar.finish_disconnect') return { finished: true };
      if (name === 'kernel.calendar.link.prepare') return { prepared: true };
      return { marked: true };
    },
  } as unknown as Runtime;
  return { runtime, calls };
}

function adapter(over: Partial<CalendarAdapter> = {}): CalendarAdapter & { busyCalls: Array<{ secret: string; from: Date; to: Date }>; writes: string[] } {
  const busyCalls: Array<{ secret: string; from: Date; to: Date }> = [];
  const writes: string[] = [];
  return {
    provider: 'google',
    oauthProvider: 'google_calendar',
    pkce: true,
    authorizeUrl: () => 'https://example.test/',
    exchange: async () => {
      throw new Error('not used');
    },
    refresh: async () => ({ secret: JSON.stringify({ accessToken: 'a-2', refreshToken: 'r-1' }), expiresAt: new Date(NOW.getTime() + 3_600_000) }),
    busy: async (secret, from, to) => {
      busyCalls.push({ secret, from, to });
      // One interval, in the first piece of the year only.
      return { busy: busyCalls.length === 1 ? [{ start: '2026-11-04T02:00:00.000Z', end: '2026-11-04T03:00:00.000Z' }] : [] };
    },
    busyCalls,
    writes,
    writeEvent: async (_secret, event): Promise<CalendarWriteResult> => (writes.push(`write ${event.externalId} ${event.summary} ${event.startsAt}`), { ok: true }),
    removeEvent: async (_secret, externalId): Promise<CalendarWriteResult> => (writes.push(`remove ${externalId}`), { ok: true }),
    revoke: async (): Promise<{ revoked: true } | { revoked: false; reason: string } | { failed: string }> => ({ revoked: true }),
    events: async () => ({ events: [] }),
    ...over,
  };
}

const fresh = { status: 'active', provider: 'google', expiresAt: new Date(NOW.getTime() + 3_600_000).toISOString(), updatedAt: '2026-11-03T05:00:00.123Z' };
const run = (rt: Runtime, a: CalendarAdapter) => runCalendarSync({ runtime: rt, broker: vault, adapters: { google_calendar: a }, now: () => NOW }, { orgId: ORG, connectionId: CONNECTION });

describe('runCalendarSync', () => {
  it('asks for the next year from the start of the hour, in pieces, and replaces the blocks with the answer', async () => {
    const { runtime, calls } = fakeRuntime(fresh, seal(SECRET));
    const a = adapter();
    expect(await run(runtime, a)).toEqual({ outcome: 'synced', added: 2, removed: 1 });
    expect(a.busyCalls).toHaveLength(4);
    expect(a.busyCalls.map((c) => c.to.getTime() - c.from.getTime())).toEqual([100, 100, 100, 66].map((d) => d * 86_400_000));
    expect(a.busyCalls[0]?.secret).toBe(SECRET);
    expect(a.busyCalls[0]?.from.toISOString()).toBe('2026-11-03T05:00:00.000Z');
    expect(a.busyCalls.at(-1)?.to.toISOString()).toBe('2027-11-04T05:00:00.000Z');
    const replace = calls.find((c) => c.name === 'kernel.calendar.busy_replace');
    expect(replace?.input).toEqual({ connectionId: CONNECTION, from: '2026-11-03T05:00:00.000Z', to: '2027-11-04T05:00:00.000Z', busy: [{ start: '2026-11-04T02:00:00.000Z', end: '2026-11-04T03:00:00.000Z' }], readStartedAt: NOW.toISOString() });
    // A token with an hour left is not renewed.
    expect(calls.some((c) => c.name === 'kernel.calendar.refresh')).toBe(false);
  });

  // A runtime whose connection state answers in turn: the sync reads it once before the credential and once after.
  const turns = (states: Array<{ status: string; provider: string; expiresAt: string | null; updatedAt: string } | null>, credential: unknown, refreshed = true) => {
    const base = fakeRuntime(states[0] ?? null, credential);
    const inner = base.runtime as unknown as { query: (name: string, input: Record<string, unknown>) => Promise<unknown>; execute: (name: string, input: Record<string, unknown>) => Promise<unknown> };
    const baseQuery = inner.query.bind(inner);
    const baseExecute = inner.execute.bind(inner);
    let n = 0;
    inner.query = async (name, input) => {
      if (name !== 'kernel.calendar.connection_state') return baseQuery(name, input);
      base.calls.push({ kind: 'query', name, input });
      return states[Math.min(n++, states.length - 1)] ?? null;
    };
    inner.execute = async (name, input) => (name === 'kernel.calendar.refresh' ? (base.calls.push({ kind: 'execute', name, input }), { refreshed, ...(refreshed ? { updatedAt: '2026-11-03T05:30:00.000Z' } : {}) }) : baseExecute(name, input));
    return base;
  };

  it('does not sync with a token read for a connection that was disconnected or connected again in between', async () => {
    for (const second of [{ ...fresh, status: 'disconnecting' }, { ...fresh, updatedAt: '2026-11-03T05:10:00.000Z' }, null]) {
      const { runtime, calls } = turns([fresh, second], seal(SECRET));
      const a = adapter();
      expect(await run(runtime, a)).toEqual({ outcome: 'skipped', reason: 'changed' });
      expect(a.busyCalls).toEqual([]);
      expect(calls.some((c) => c.kind === 'execute')).toBe(false);
    }
  });

  it('revokes the pair a refresh made for a connection that was disconnected meanwhile, and leaves a reconnected one alone', async () => {
    const soon = { ...fresh, expiresAt: new Date(NOW.getTime() + 60_000).toISOString() };
    const revoked: string[] = [];
    const a = adapter({ revoke: async (secret) => (revoked.push(secret), { revoked: true }) });
    // The state reads: before the credential, after it, then after the refresh was refused (now disconnecting).
    const going = { ...soon, status: 'disconnecting' };
    const gone = turns([soon, soon, going], seal(SECRET), false);
    expect(await run(gone.runtime, a)).toEqual({ outcome: 'skipped', reason: 'changed' });
    expect(revoked).toEqual([JSON.stringify({ accessToken: 'a-2', refreshToken: 'r-1' })]);
    // The revoke follows the refused refresh, not the other way round.
    const order = gone.calls.map((c) => c.name);
    expect(order.indexOf('kernel.calendar.refresh')).toBeGreaterThan(-1);
    // A connection that is gone, or expired, has nothing to revoke: the purge or the finish already ran, or the grant is dead.
    for (const other of [null, { ...soon, status: 'expired' }]) {
      revoked.length = 0;
      const none = turns([soon, soon, other], seal(SECRET), false);
      expect(await run(none.runtime, a)).toEqual({ outcome: 'skipped', reason: 'changed' });
      expect(revoked).toEqual([]);
    }
    // Connected again instead: that connection's own grant is not touched.
    revoked.length = 0;
    const again = turns([soon, soon, { ...soon, updatedAt: '2026-11-03T05:20:00.000Z' }], seal(SECRET), false);
    expect(await run(again.runtime, a)).toEqual({ outcome: 'skipped', reason: 'changed' });
    expect(revoked).toEqual([]);
    // Disconnecting when read, then connected again while the revoke was out: that grant is gone too, so the connection is
    // expired at once, for the version it is at now.
    const reconnected = { ...soon, updatedAt: '2026-11-03T05:25:00.000Z' };
    const during = turns([soon, soon, going, reconnected], seal(SECRET), false);
    expect(await run(during.runtime, a)).toEqual({ outcome: 'skipped', reason: 'changed' });
    expect(during.calls.at(-1)).toMatchObject({ name: 'kernel.calendar.mark_failed', input: { status: 'expired', ifVersion: reconnected.updatedAt } });
  });

  it('renews a token that runs out within five minutes, seals the new pair, then syncs with it', async () => {
    const soon = { ...fresh, expiresAt: new Date(NOW.getTime() + 60_000).toISOString() };
    const { runtime, calls } = fakeRuntime(soon, seal(SECRET));
    const a = adapter();
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    const refresh = calls.find((c) => c.name === 'kernel.calendar.refresh');
    expect(refresh?.input).toMatchObject({ connectionId: CONNECTION, ifVersion: soon.updatedAt });
    const stored = refresh?.input.credential as { keyId: string; envelope: string };
    expect(JSON.parse(vault.open({ keyId: stored.keyId, envelope: Buffer.from(stored.envelope, 'base64') }, calendarBinding(ORG, 'google', ACCOUNT)))).toEqual({ accessToken: 'a-2', refreshToken: 'r-1' });
    expect(a.busyCalls[0]?.secret).toBe(JSON.stringify({ accessToken: 'a-2', refreshToken: 'r-1' }));
    // The sealed pair is stored before the busy call.
    expect(calls.findIndex((c) => c.name === 'kernel.calendar.refresh')).toBeLessThan(calls.findIndex((c) => c.name === 'kernel.calendar.busy_replace'));
  });

  it('expires a connection whose grant Google refused, on the refresh or on the busy call, and drops nothing else', async () => {
    const soon = { ...fresh, expiresAt: null };
    const onRefresh = fakeRuntime(soon, seal(SECRET));
    expect(await run(onRefresh.runtime, adapter({ refresh: async () => ({ refused: 'invalid_grant' }) }))).toEqual({ outcome: 'expired', reason: 'invalid_grant' });
    expect(onRefresh.calls.at(-1)).toMatchObject({ name: 'kernel.calendar.mark_failed', input: { status: 'expired', ifVersion: soon.updatedAt } });
    expect(onRefresh.calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(false);

    const onBusy = fakeRuntime(fresh, seal(SECRET));
    expect(await run(onBusy.runtime, adapter({ busy: async () => ({ refused: 'invalid_token' }) }))).toEqual({ outcome: 'expired', reason: 'invalid_token' });
    expect(onBusy.calls.at(-1)).toMatchObject({ name: 'kernel.calendar.mark_failed', input: { status: 'expired' } });
    expect(onBusy.calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(false);
  });

  it('expires only the version its own token belongs to: the renewed one after a renewal', async () => {
    const soon = { ...fresh, expiresAt: null };
    const { runtime, calls } = fakeRuntime(soon, seal(SECRET));
    expect(await run(runtime, adapter({ busy: async () => ({ refused: 'invalid_token' }) }))).toEqual({ outcome: 'expired', reason: 'invalid_token' });
    // The refresh stored a new version; the refusal names that one, so a reconnect since leaves the new connection alone.
    expect(calls.at(-1)).toMatchObject({ name: 'kernel.calendar.mark_failed', input: { status: 'expired', ifVersion: '2026-11-03T05:30:00.000Z' } });
    // Only one renewal: a token renewed at the start of the sync is not renewed again after a refusal.
    expect(calls.filter((c) => c.name === 'kernel.calendar.refresh')).toHaveLength(1);
  });

  it('renews a token once when Google refuses it mid-way, and syncs with the renewed one', async () => {
    const { runtime, calls } = fakeRuntime(fresh, seal(SECRET));
    let first = true;
    const a = adapter({
      busy: async (secret) => {
        if (first) {
          first = false;
          return { refused: 'invalid_token' };
        }
        return JSON.parse(secret).accessToken === 'a-2' ? { busy: [] } : { refused: 'still the old token' };
      },
    });
    expect(await run(runtime, a)).toEqual({ outcome: 'synced', added: 2, removed: 1 });
    expect(calls.filter((c) => c.name === 'kernel.calendar.refresh')).toHaveLength(1);
    expect(calls.some((c) => c.name === 'kernel.calendar.mark_failed')).toBe(false);
  });

  it('expires the connection when the renewal itself is refused after a refusal', async () => {
    const { runtime, calls } = fakeRuntime(fresh, seal(SECRET));
    const a = adapter({ busy: async () => ({ refused: 'invalid_token' }), refresh: async () => ({ refused: 'invalid_grant' }) });
    expect(await run(runtime, a)).toEqual({ outcome: 'expired', reason: 'invalid_grant' });
    expect(calls.at(-1)).toMatchObject({ name: 'kernel.calendar.mark_failed', input: { status: 'expired', ifVersion: fresh.updatedAt } });
  });

  it('merges the answer before storing it and notes an answer too large to store', async () => {
    const day = (n: number, h: number) => new Date(Date.parse('2026-11-04T00:00:00Z') + n * 86_400_000 + h * 3_600_000).toISOString();
    const { runtime, calls } = fakeRuntime(fresh, seal(SECRET));
    await run(
      runtime,
      adapter({
        busy: async () => ({
          busy: [
            { start: day(0, 2), end: day(0, 4) },
            { start: day(0, 3), end: day(0, 5) },
          ],
        }),
      }),
    );
    const replace = calls.find((c) => c.name === 'kernel.calendar.busy_replace');
    expect(replace?.input.busy).toHaveLength(1);
    // Thousands of separate intervals: more than a command takes, so the old blocks stay and the reason is noted.
    const many = fakeRuntime(fresh, seal(SECRET));
    const huge = Array.from({ length: 20_001 }, (_, i) => ({ start: new Date(Date.parse('2026-11-04T00:00:00Z') + i * 1_200_000).toISOString(), end: new Date(Date.parse('2026-11-04T00:00:00Z') + i * 1_200_000 + 600_000).toISOString() }));
    expect(await run(many.runtime, adapter({ busy: async (_s, f) => ({ busy: f.getTime() === Date.parse('2026-11-03T05:00:00Z') ? huge : [] }) }))).toEqual({ outcome: 'retry', reason: 'too_many_busy_intervals' });
    expect(many.calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(false);
  });

  it('notes a passing failure and leaves the connection active', async () => {
    const { runtime, calls } = fakeRuntime(fresh, seal(SECRET));
    expect(await run(runtime, adapter({ busy: async () => ({ failed: 'rateLimitExceeded' }) }))).toEqual({ outcome: 'retry', reason: 'rateLimitExceeded' });
    expect(calls.at(-1)).toMatchObject({ name: 'kernel.calendar.mark_failed', input: { status: 'retry', reason: 'sync failed (rateLimitExceeded)' } });
    expect(calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(false);
  });

  it('skips a connection that is gone, expired, without an adapter, or whose member left', async () => {
    const a = adapter();
    expect(await run(fakeRuntime(null, seal(SECRET)).runtime, a)).toEqual({ outcome: 'skipped', reason: 'not_active' });
    expect(await run(fakeRuntime({ ...fresh, status: 'expired' }, seal(SECRET)).runtime, a)).toEqual({ outcome: 'skipped', reason: 'not_active' });
    const none = await runCalendarSync({ runtime: fakeRuntime(fresh, seal(SECRET)).runtime, broker: vault, adapters: {}, now: () => NOW }, { orgId: ORG, connectionId: CONNECTION });
    expect(none).toEqual({ outcome: 'skipped', reason: 'no_adapter' });
    const left = new DomainError('CALENDAR_OWNER_LEFT', 409, 'x');
    expect(await run(fakeRuntime(fresh, left).runtime, a)).toEqual({ outcome: 'skipped', reason: 'CALENDAR_OWNER_LEFT' });
    expect(a.busyCalls).toEqual([]);
  });

  it('expires a connection whose token cannot be opened (another binding, or a key that is gone)', async () => {
    const other = vault.seal(SECRET, calendarBinding(ORG, 'google', 'someone-else@gmail.test'));
    const wrong = { provider: 'google', externalAccount: ACCOUNT, keyId: other.keyId, envelope: other.envelope.toString('base64') };
    const { runtime, calls } = fakeRuntime(fresh, wrong);
    expect(await run(runtime, adapter())).toEqual({ outcome: 'expired', reason: 'credential_unreadable' });
    expect(calls.at(-1)).toMatchObject({ name: 'kernel.calendar.mark_failed', input: { status: 'expired', reason: 'credential_unreadable' } });
  });
});

describe('reading the member\'s meetings in the sweep (B1, #3165)', () => {
  const event = { id: 'e1', title: 'Họp giao ban', startsAt: '2026-11-03T08:00:00.000Z', endsAt: '2026-11-03T09:00:00.000Z', timeZone: 'Asia/Ho_Chi_Minh', joinUrl: 'https://meet.google.com/abc-defg-hij', invitees: 3, series: null };

  it('reads nothing while the switch is off, and the busy times are read as before', async () => {
    const { runtime, calls } = fakeRuntime(fresh, seal(SECRET));
    const events = vi.fn(async () => ({ events: [event] }));
    expect(await run(runtime, adapter({ events }))).toEqual({ outcome: 'synced', added: 2, removed: 1 });
    expect(events).not.toHaveBeenCalled();
    expect(calls.some((c) => c.name === 'meetings.agenda.replace')).toBe(false);
  });

  it('with the switch on, asks for 7 days back to 45 days ahead with the token that just worked and hands the answer to the meetings command', async () => {
    const { runtime, calls } = fakeRuntime({ ...fresh, readEvents: true }, seal(SECRET));
    const events = vi.fn(async (_secret: string, _from: Date, _to: Date) => ({ events: [event] }));
    expect(await run(runtime, adapter({ events }))).toEqual({ outcome: 'synced', added: 2, removed: 1 });
    expect(events).toHaveBeenCalledTimes(1);
    const [secret, from, to] = events.mock.calls[0] ?? [];
    expect(secret).toBe(SECRET);
    expect(from?.toISOString()).toBe('2026-10-27T05:30:00.000Z');
    expect(to?.toISOString()).toBe('2026-12-18T05:30:00.000Z');
    const replace = calls.filter((c) => c.name === 'meetings.agenda.replace');
    expect(replace).toHaveLength(1);
    expect(replace[0]?.kind).toBe('execute');
    expect(replace[0]?.input).toEqual({ connectionId: CONNECTION, from: '2026-10-27T05:30:00.000Z', events: [event] });
    // It runs after the busy times were stored.
    expect(calls.findIndex((c) => c.name === 'kernel.calendar.busy_replace')).toBeLessThan(calls.findIndex((c) => c.name === 'meetings.agenda.replace'));
  });

  it('never stops the busy sync: a refusal, a missing scope, an outage or a missing module are logged by code and the sweep still reports synced', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const answer of [{ refused: 'refused' as const }, { scope: true as const }, { failed: 'outage' }]) {
        const { runtime, calls } = fakeRuntime({ ...fresh, readEvents: true }, seal(SECRET));
        expect(await run(runtime, adapter({ events: async () => answer as never }))).toEqual({ outcome: 'synced', added: 2, removed: 1 });
        expect(calls.some((c) => c.name === 'meetings.agenda.replace')).toBe(false);
      }
      // The meetings module is not installed: the command does not exist and the call throws.
      const { runtime } = fakeRuntime({ ...fresh, readEvents: true }, seal(SECRET));
      const execute = runtime.execute.bind(runtime);
      (runtime as unknown as { execute: unknown }).execute = async (name: string, input: Record<string, unknown>, options: unknown) => {
        if (name === 'meetings.agenda.replace') throw new DomainError('UNKNOWN_COMMAND', 404, 'nope');
        return (execute as (n: string, i: unknown, o: unknown) => Promise<unknown>)(name, input, options);
      };
      expect(await run(runtime, adapter({ events: async () => ({ events: [event] }) }))).toEqual({ outcome: 'synced', added: 2, removed: 1 });
      // The log says what failed, never a title or an address.
      const text = log.mock.calls.map((c) => String(c[0])).join('\n');
      expect(text).toContain('could not store events: UNKNOWN_COMMAND');
      expect(text).not.toContain('Họp giao ban');
      expect(text).not.toContain('meet.google.com');
    } finally {
      log.mockRestore();
    }
  });
});

describe('an Outlook connection in the sweep (B3, #3167)', () => {
  const outlook = (over: Partial<CalendarAdapter> = {}) => adapter({ provider: 'microsoft', oauthProvider: 'microsoft_calendar', ...over });
  const sealed = (secret: string) => {
    const s = vault.seal(secret, calendarBinding(ORG, 'microsoft', ACCOUNT));
    return { provider: 'microsoft', externalAccount: ACCOUNT, keyId: s.keyId, envelope: s.envelope.toString('base64') };
  };
  const runOutlook = (rt: Runtime, a: CalendarAdapter) => runCalendarSync({ runtime: rt, broker: vault, adapters: { microsoft_calendar: a }, now: () => NOW }, { orgId: ORG, connectionId: CONNECTION });

  it('is synced by the adapter of its own provider: busy times, and the events only when the switch is on', async () => {
    const event = { id: 'e1', title: 'Họp giao ban', startsAt: '2026-11-03T08:00:00.000Z', endsAt: '2026-11-03T09:00:00.000Z', timeZone: 'UTC', joinUrl: 'https://teams.microsoft.com/l/meetup-join/x', invitees: 2, series: null };
    const off = fakeRuntime({ ...fresh, provider: 'microsoft' }, sealed(SECRET));
    const offEvents = vi.fn(async () => ({ events: [event] }));
    expect(await runOutlook(off.runtime, outlook({ events: offEvents }))).toEqual({ outcome: 'synced', added: 2, removed: 1 });
    expect(offEvents).not.toHaveBeenCalled();
    const on = fakeRuntime({ ...fresh, provider: 'microsoft', readEvents: true }, sealed(SECRET));
    const onEvents = vi.fn(async (_secret: string, _from: Date, _to: Date) => ({ events: [event] }));
    expect(await runOutlook(on.runtime, outlook({ events: onEvents }))).toEqual({ outcome: 'synced', added: 2, removed: 1 });
    expect(onEvents).toHaveBeenCalledTimes(1);
    const replace = on.calls.find((c) => c.name === 'meetings.agenda.replace');
    expect(replace?.input).toEqual({ connectionId: CONNECTION, from: '2026-10-27T05:30:00.000Z', events: [event] });
  });

  it('is not synced by the adapter of another provider: a Google adapter alone leaves it skipped', async () => {
    const { runtime, calls } = fakeRuntime({ ...fresh, provider: 'microsoft' }, sealed(SECRET));
    const google = adapter();
    expect(await run(runtime, google)).toEqual({ outcome: 'skipped', reason: 'no_adapter' });
    expect(google.busyCalls).toHaveLength(0);
    expect(calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(false);
  });
});

describe('the time one connection may hold the sweep (C6d review)', () => {
  // A clock the test moves: the adapters below "take" time by advancing it.
  const clockOf = () => {
    let t = NOW.getTime();
    return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  };

  it('hands every busy call the time left of its budget (at most 30 seconds), and ends the read as a failure to try again once the budget is spent', async () => {
    const clock = clockOf();
    const asked: Array<number | undefined> = [];
    const a = adapter({
      busy: async (_secret, _from, _to, timeoutMs) => {
        asked.push(timeoutMs);
        clock.advance(40_000);
        return { busy: [] };
      },
    });
    const { runtime, calls } = fakeRuntime(fresh, seal(SECRET));
    expect(await runCalendarSync({ runtime, broker: vault, adapters: { google_calendar: a }, now: clock.now }, { orgId: ORG, connectionId: CONNECTION })).toEqual({ outcome: 'retry', reason: 'sync_budget' });
    // 60 s budget: the first call may take 30 s (its cap), the second the 20 s left; the third has nothing left and is never made.
    expect(asked).toEqual([30_000, 20_000]);
    expect(calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(false);
    expect(calls.find((c) => c.name === 'kernel.calendar.mark_failed')?.input).toMatchObject({ status: 'retry', reason: 'sync failed (sync_budget)' });
  });

  it('gives a read that fits its budget the cap of one call and replaces the blocks as before', async () => {
    const asked: Array<number | undefined> = [];
    const a = adapter({
      busy: async (_secret, _from, _to, timeoutMs) => {
        asked.push(timeoutMs);
        return { busy: [] };
      },
    });
    const { runtime } = fakeRuntime(fresh, seal(SECRET));
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(asked.length).toBeGreaterThan(1);
    expect(new Set(asked)).toEqual(new Set([30_000]));
  });

  it('leaves the rest of a write-back batch for the next sweep once the batch has held the connection for its budget, and still reads the busy times', async () => {
    const clock = clockOf();
    const action = (n: number) => ({ eventId: `e${n}`, externalId: `ext${n}ext${n}ext${n}`, kind: 'upsert', summary: 'Tư vấn: Lan', startsAt: '2026-11-04T02:00:00.000Z', endsAt: '2026-11-04T03:00:00.000Z', hash: `sha256:${n}` });
    const written: string[] = [];
    const a = adapter({
      writeEvent: async (_secret, event): Promise<CalendarWriteResult> => {
        written.push(event.externalId);
        clock.advance(40_000);
        return { ok: true };
      },
    });
    const { runtime, calls } = fakeRuntime({ ...fresh, writeBack: true }, seal(SECRET), { actions: [action(1), action(2), action(3), action(4)] });
    const outcome = await runCalendarSync({ runtime, broker: vault, adapters: { google_calendar: a }, now: clock.now }, { orgId: ORG, connectionId: CONNECTION });
    // 40 s after the first, 80 s after the second: past the 60 s budget, so the third and fourth wait. The busy read has its own budget and goes on.
    expect(written).toEqual(['ext1ext1ext1', 'ext2ext2ext2']);
    expect(calls.filter((c) => c.name === 'kernel.calendar.link.record').map((c) => c.input.eventId)).toEqual(['e1', 'e2']);
    expect(outcome).toMatchObject({ outcome: 'synced' });
  });
});

describe('write-back in the sweep', () => {
  const on = { ...fresh, writeBack: true };
  const upsert = { eventId: 'e1', externalId: 'ext1ext1ext1', kind: 'upsert', summary: 'Tư vấn: Lan', startsAt: '2026-11-04T02:00:00.000Z', endsAt: '2026-11-04T03:00:00.000Z', hash: 'sha256:aaa' };
  const remove = { eventId: 'e2', externalId: 'ext2ext2ext2', kind: 'delete', summary: null, startsAt: null, endsAt: null, hash: 'deleted' };
  const records = (calls: Call[]) => calls.filter((c) => c.name === 'kernel.calendar.link.record').map((c) => ({ eventId: c.input.eventId, state: c.input.state, hash: c.input.syncedHash, error: c.input.error }));

  it('writes what is new or changed and deletes what was cancelled, records each, then reads the busy times', async () => {
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [upsert, remove] });
    const a = adapter();
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(a.writes).toEqual(['write ext1ext1ext1 Tư vấn: Lan 2026-11-04T02:00:00.000Z', 'remove ext2ext2ext2']);
    expect(records(calls)).toEqual([
      { eventId: 'e1', state: 'written', hash: 'sha256:aaa', error: undefined },
      { eventId: 'e2', state: 'removed', hash: 'deleted', error: undefined },
    ]);
    // The writes and their records come before the busy read: a sweep never reads busy times holding an event it deletes.
    const names = calls.map((c) => c.name);
    expect(names.lastIndexOf('kernel.calendar.link.record')).toBeLessThan(names.indexOf('kernel.calendar.busy_replace'));
  });

  it('asks nothing when write-back is off', async () => {
    const { runtime, calls } = fakeRuntime(fresh, seal(SECRET), { actions: [upsert] });
    const a = adapter();
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(a.writes).toEqual([]);
    expect(calls.some((c) => c.name === 'kernel.calendar.writeback_plan')).toBe(false);
  });

  it('records an event the member deleted by hand as removed, and a failure as an error, and still reads the busy times', async () => {
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [upsert, { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3' }] });
    let n = 0;
    const a = adapter({ writeEvent: async () => (++n === 1 ? { gone: true } : { failed: 'rateLimitExceeded' }) });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(records(calls)).toEqual([
      { eventId: 'e1', state: 'removed', hash: 'sha256:aaa', error: undefined },
      { eventId: 'e3', state: 'error', hash: 'sha256:aaa', error: 'rateLimitExceeded' },
    ]);
    expect(calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(true);
  });

  it('renews a refused token once and repeats the write; refused again, the connection expires', async () => {
    const first = fakeRuntime(on, seal(SECRET), { actions: [upsert] });
    let refusals = 1;
    const a = adapter({ writeEvent: async () => (refusals-- > 0 ? { refused: 'invalid_token' } : { ok: true }) });
    expect(await run(first.runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(first.calls.filter((c) => c.name === 'kernel.calendar.refresh')).toHaveLength(1);
    expect(records(first.calls)).toEqual([{ eventId: 'e1', state: 'written', hash: 'sha256:aaa', error: undefined }]);
    const second = fakeRuntime(on, seal(SECRET), { actions: [upsert] });
    expect(await run(second.runtime, adapter({ writeEvent: async () => ({ refused: 'invalid_token' }) }))).toEqual({ outcome: 'expired', reason: 'invalid_token' });
    expect(second.calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(false);
  });

  it('stops sending the rest of the plan when the member switches write-back off, or disconnects, while it runs', async () => {
    for (const change of [{ writeBack: false }, { status: 'disconnecting' }]) {
      const live = { ...on };
      const { runtime, calls } = fakeRuntime(live, seal(SECRET), { actions: [upsert, { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3' }, remove] });
      const a = adapter({
        writeEvent: async (_secret, event) => {
          Object.assign(live, change);
          a.writes.push(`write ${event.externalId}`);
          return { ok: true };
        },
      });
      await run(runtime, a);
      // The first call was already out; the second and third never leave.
      expect(a.writes).toEqual(['write ext1ext1ext1']);
      expect(records(calls)).toEqual([{ eventId: 'e1', state: 'written', hash: 'sha256:aaa', error: undefined }]);
    }
  });

  it('stops the batch after two 5xx/network failures during an outage, recording those two so they back off, and still reads the busy times', async () => {
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [upsert, { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3' }, remove] });
    const a = adapter({
      writeEvent: async (_secret, event) => {
        a.writes.push(`write ${event.externalId}`);
        return { failed: 'UNAVAILABLE', transient: true };
      },
    });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    // Two failures in a row stop the batch before the third event; each records one attempt so backoff protects the rest.
    expect(a.writes).toEqual(['write ext1ext1ext1', 'write ext3ext3ext3']);
    expect(records(calls)).toEqual([
      { eventId: 'e1', state: 'error', hash: 'sha256:aaa', error: 'UNAVAILABLE' },
      { eventId: 'e3', state: 'error', hash: 'sha256:aaa', error: 'UNAVAILABLE' },
    ]);
    expect(calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(true);
  });

  it('stops at once on a rate or quota limit without counting an attempt, even on a flapping partial outage (#2178)', async () => {
    const e3 = { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3' };
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [upsert, e3] });
    const a = adapter({
      writeEvent: async (_secret, event) => {
        a.writes.push(`write ${event.externalId}`);
        return event.externalId === 'ext1ext1ext1' ? { failed: 'rateLimitExceeded', transient: true, limited: true } : { ok: true };
      },
    });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(a.writes).toEqual(['write ext1ext1ext1']);
    expect(records(calls)).toEqual([]);
    expect(calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(true);
  });

  it('counts a failure that only one event has toward its attempts, and still writes the events behind it (#2163)', async () => {
    const e3 = { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3' };
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [upsert, e3, remove] });
    const a = adapter({
      writeEvent: async (_secret, event) => {
        a.writes.push(`write ${event.externalId}`);
        return event.externalId === 'ext1ext1ext1' ? { failed: 'backendError', transient: true } : { ok: true };
      },
    });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(a.writes).toEqual(['write ext1ext1ext1', 'write ext3ext3ext3', 'remove ext2ext2ext2']);
    expect(records(calls)).toEqual([
      { eventId: 'e1', state: 'error', hash: 'sha256:aaa', error: 'backendError' },
      { eventId: 'e3', state: 'written', hash: 'sha256:aaa', error: undefined },
      { eventId: 'e2', state: 'removed', hash: 'deleted', error: undefined },
    ]);
  });

  it('records a transient failure before the next event\'s own failure, in plan order', async () => {
    const e3 = { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3' };
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [upsert, e3] });
    const a = adapter({ writeEvent: async (_secret, event) => (event.externalId === 'ext1ext1ext1' ? { failed: 'backendError', transient: true } : { failed: 'invalidArgument' }) });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(records(calls)).toEqual([
      { eventId: 'e1', state: 'error', hash: 'sha256:aaa', error: 'backendError' },
      { eventId: 'e3', state: 'error', hash: 'sha256:aaa', error: 'invalidArgument' },
    ]);
  });

  it('stops sending the rest of the plan when the connection is switched off after a transient failure', async () => {
    const live = { ...on };
    const e3 = { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3' };
    const { runtime, calls } = fakeRuntime(live, seal(SECRET), { actions: [upsert, e3] });
    const a = adapter({
      writeEvent: async (_secret, event) => {
        a.writes.push(`write ${event.externalId}`);
        Object.assign(live, { writeBack: false });
        return { failed: 'backendError', transient: true };
      },
    });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(a.writes).toEqual(['write ext1ext1ext1']);
    expect(records(calls)).toEqual([{ eventId: 'e1', state: 'error', hash: 'sha256:aaa', error: 'backendError' }]);
  });

  // A stateful in-memory link store mirroring kernel.calendar.writeback_plan + link.record across sweeps.
  function statefulHarness(actions: Array<typeof upsert>) {
    let clockMs = NOW.getTime();
    const links = new Map<string, { state: string; syncedHash: string; attempts: number; updatedAtMs: number; error: string | null }>();
    const writes: string[] = [];
    const runtime = {
      installed: () => false,
      appOn: async () => true,
      query: async (name: string, input: Record<string, unknown>) => {
        if (name === 'kernel.calendar.connection_state') return { ...on, expiresAt: new Date(clockMs + 3_600_000).toISOString() };
        if (name === 'kernel.calendar.credential') return seal(SECRET);
        if (name === 'kernel.calendar.writeback_plan') {
          const atMs = typeof input.now === 'string' ? Date.parse(input.now) : clockMs;
          return {
            actions: actions.filter((a) => {
              const link = links.get(a.eventId);
              if (!link) return true;
              if (link.syncedHash !== a.hash) return true;
              if (link.state === 'written' || link.state === 'removed') return false;
              if (link.attempts >= CALENDAR_LINK_MAX_ATTEMPTS) return false;
              return atMs - link.updatedAtMs >= writeBackBackoffMs(link.attempts);
            }),
          };
        }
        throw new Error(`unexpected query ${name}`);
      },
      execute: async (name: string, input: Record<string, unknown>) => {
        if (name === 'kernel.calendar.link.prepare') {
          const eventId = String(input.eventId);
          const prev = links.get(eventId);
          if (!prev || prev.state === 'removed' || prev.syncedHash === 'deleted') {
            links.set(eventId, {
              state: 'pending',
              syncedHash: 'pending',
              attempts: 0,
              updatedAtMs: clockMs,
              error: null,
            });
          }
          return { connectionId: CONNECTION, eventId, prepared: true };
        }
        if (name === 'kernel.calendar.link.record') {
          const eventId = String(input.eventId);
          const state = String(input.state);
          const syncedHash = String(input.syncedHash);
          const prev = links.get(eventId);
          const sameWork = prev?.syncedHash === syncedHash;
          links.set(eventId, {
            state,
            syncedHash,
            attempts: state === 'error' ? (sameWork ? prev.attempts : 0) + 1 : 0,
            updatedAtMs: clockMs,
            error: state === 'error' ? String(input.error ?? 'failed') : null,
          });
          return { connectionId: CONNECTION, eventId, state };
        }
        if (name === 'kernel.calendar.busy_replace') return { replaced: true, added: 0, removed: 0 };
        if (name === 'kernel.calendar.refresh') return { refreshed: true, updatedAt: new Date(clockMs).toISOString() };
        throw new Error(`unexpected execute ${name}`);
      },
    } as unknown as Runtime;
    const sweep = (a: CalendarAdapter) =>
      runCalendarSync({ runtime, broker: vault, adapters: { google_calendar: a }, now: () => new Date(clockMs) }, { orgId: ORG, connectionId: CONNECTION });
    return {
      links,
      writes,
      advance: (ms: number) => {
        clockMs += ms;
      },
      sweep,
    };
  }

  it('counts a lone failing last event and two adjacent transient failures to six attempts while letting events behind them run during backoff (#2178)', async () => {
    // Lone last event hits the 6-attempt cap cleanly across sweeps.
    const lone = statefulHarness([upsert]);
    const loneAdapter = adapter({
      writeEvent: async (_secret, event) => {
        lone.writes.push(event.externalId);
        return { failed: 'backendError', transient: true };
      },
    });
    for (let i = 1; i <= CALENDAR_LINK_MAX_ATTEMPTS; i++) {
      await lone.sweep(loneAdapter);
      expect(lone.links.get('e1')?.attempts).toBe(i);
      lone.advance(writeBackBackoffMs(i));
    }
    await lone.sweep(loneAdapter);
    expect(lone.writes).toHaveLength(CALENDAR_LINK_MAX_ATTEMPTS);

    // Two adjacent transient failing events (e1, e3) stop sweep 1, then back off so e4 runs on sweep 2, and both hit 6 attempts.
    const e3 = { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3' };
    const e4 = { ...upsert, eventId: 'e4', externalId: 'ext4ext4ext4' };
    const adj = statefulHarness([upsert, e3, e4]);
    const adjAdapter = adapter({
      writeEvent: async (_secret, event) => {
        adj.writes.push(event.externalId);
        return event.externalId === 'ext4ext4ext4' ? { ok: true } : { failed: 'backendError', transient: true };
      },
    });
    await adj.sweep(adjAdapter);
    expect(adj.writes).toEqual(['ext1ext1ext1', 'ext3ext3ext3']);
    expect(adj.links.get('e1')?.attempts).toBe(1);
    expect(adj.links.get('e3')?.attempts).toBe(1);
    // 15 minutes later (still inside the 20m backoff of e1 and e3), e4 runs and succeeds.
    adj.advance(15 * 60_000);
    await adj.sweep(adjAdapter);
    expect(adj.links.get('e4')?.state).toBe('written');
    // Subsequent sweeps take e1 and e3 to 6 attempts and then stop retrying them.
    adj.advance(writeBackBackoffMs(1));
    for (let i = 2; i <= CALENDAR_LINK_MAX_ATTEMPTS; i++) {
      await adj.sweep(adjAdapter);
      expect(adj.links.get('e1')?.attempts).toBe(i);
      expect(adj.links.get('e3')?.attempts).toBe(i);
      adj.advance(writeBackBackoffMs(i));
    }
    const callsAtCap = adj.writes.length;
    await adj.sweep(adjAdapter);
    expect(adj.writes).toHaveLength(callsAtCap);
  });

  it('absorbs a flapping 503 partial outage (followed by success) as one backed-off attempt and resets on the next eligible sweep (#2178)', async () => {
    const e3 = { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3' };
    const flap = statefulHarness([upsert, e3]);
    let failFirst = true;
    const flapAdapter = adapter({
      writeEvent: async (_secret, event) => {
        flap.writes.push(event.externalId);
        if (event.externalId === 'ext1ext1ext1' && failFirst) {
          failFirst = false;
          return { failed: 'UNAVAILABLE', transient: true };
        }
        return { ok: true };
      },
    });
    await flap.sweep(flapAdapter);
    expect(flap.links.get('e1')).toMatchObject({ state: 'error', attempts: 1, error: 'UNAVAILABLE' });
    expect(flap.links.get('e3')).toMatchObject({ state: 'written', attempts: 0 });
    // Still backed off at 15 minutes; succeeds at 20 minutes and resets attempts to 0.
    flap.advance(15 * 60_000);
    await flap.sweep(flapAdapter);
    expect(flap.links.get('e1')?.attempts).toBe(1);
    flap.advance(5 * 60_000);
    await flap.sweep(flapAdapter);
    expect(flap.links.get('e1')).toMatchObject({ state: 'written', attempts: 0 });
  });

  it('reads the busy times even when the write-back step itself throws', async () => {
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [upsert] });
    const failing = {
      ...runtime,
      query: async (name: string, input: Record<string, unknown>) => {
        if (name === 'kernel.calendar.writeback_plan') throw new Error('database blip');
        return (runtime as unknown as { query: (n: string, i: Record<string, unknown>) => Promise<unknown> }).query(name, input);
      },
    } as unknown as Runtime;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await run(failing, adapter())).toMatchObject({ outcome: 'synced' });
    expect(calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(true);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('write-back failed'));
    spy.mockRestore();
  });

  it('leaves the write-back to the job that holds the connection\'s lock, and still reads the busy times', async () => {
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [upsert] });
    const a = adapter();
    const busy = async () => ({ ran: false as const });
    expect(await runCalendarSync({ runtime, broker: vault, adapters: { google_calendar: a }, now: () => NOW, lockConnection: busy }, { orgId: ORG, connectionId: CONNECTION })).toMatchObject({ outcome: 'synced' });
    expect(a.writes).toEqual([]);
    expect(calls.some((c) => c.name === 'kernel.calendar.writeback_plan')).toBe(false);
    expect(calls.some((c) => c.name === 'kernel.calendar.busy_replace')).toBe(true);
  });

  it('records a forbidden answer as an error and goes on with the others (#2163, #2178)', async () => {
    const e3 = { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3' };
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [upsert, e3, remove] });
    const a = adapter({
      writeEvent: async (_secret, event) => {
        a.writes.push(`write ${event.externalId}`);
        return event.externalId === 'ext1ext1ext1' ? { scope: true } : { ok: true };
      },
    });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(a.writes).toEqual(['write ext1ext1ext1', 'write ext3ext3ext3', 'remove ext2ext2ext2']);
    expect(records(calls)).toEqual([
      { eventId: 'e1', state: 'error', hash: 'sha256:aaa', error: 'forbidden' },
      { eventId: 'e3', state: 'written', hash: 'sha256:aaa', error: undefined },
      { eventId: 'e2', state: 'removed', hash: 'deleted', error: undefined },
    ]);
  });

  it('does not stop on forbidden answers a success breaks up', async () => {
    const ids = ['e1', 'e3', 'e4', 'e5'];
    const actions = ids.map((eventId) => ({ ...upsert, eventId, externalId: `ext${eventId}${eventId}${eventId}` }));
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions });
    // forbidden, ok, forbidden, forbidden: never three in a row.
    const answers: Array<{ scope: true } | { ok: true }> = [{ scope: true }, { ok: true }, { scope: true }, { scope: true }];
    let n = 0;
    const a = adapter({ writeEvent: async () => answers[n++] as { scope: true } | { ok: true } });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(n).toBe(4);
    expect(records(calls).map((r) => r.state)).toEqual(['error', 'written', 'error', 'error']);
  });

  it('stops writing after three forbidden answers in a row, and lets events behind them run on the next sweep while backing off (#2178)', async () => {
    const actions = ['e1', 'e3', 'e4', 'e5'].map((eventId) => ({ ...upsert, eventId, externalId: `ext${eventId}${eventId}${eventId}` }));
    const h = statefulHarness(actions);
    const a = adapter({
      writeEvent: async (_secret, event) => {
        h.writes.push(event.externalId);
        return event.externalId === 'exte5e5e5' ? { ok: true } : { scope: true };
      },
    });
    // Sweep 1 hits three forbidden answers in a row and stops before e5, recording each so they back off.
    await h.sweep(a);
    expect(h.writes).toEqual(['exte1e1e1', 'exte3e3e3', 'exte4e4e4']);
    expect(h.links.get('e5')).toBeUndefined();
    // Next sweep 15 minutes later skips the three backed-off forbidden links and writes e5 behind them.
    h.advance(15 * 60_000);
    await h.sweep(a);
    expect(h.links.get('e5')).toMatchObject({ state: 'written', attempts: 0 });
    // The three persistent forbidden events hit 6 attempts and stop retrying.
    h.advance(writeBackBackoffMs(1));
    for (let i = 2; i <= CALENDAR_LINK_MAX_ATTEMPTS; i++) {
      await h.sweep(a);
      h.advance(writeBackBackoffMs(i));
    }
    const callsAtCap = h.writes.length;
    await h.sweep(a);
    expect(h.writes).toHaveLength(callsAtCap);
    expect(['e1', 'e3', 'e4'].map((id) => h.links.get(id)?.attempts)).toEqual([6, 6, 6]);
  });

  it('skips an upsert when per-event re-check shows opt-out, cancel, or removal mid-batch, and sends fresh fields if updated (#13426)', async () => {
    const e2 = { ...upsert, eventId: 'e2', externalId: 'ext2ext2ext2', summary: 'Opted-out draft', hash: 'sha256:e2' };
    const e3 = { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3', summary: 'Cancelled mid-batch', hash: 'sha256:e3' };
    const e4 = { ...upsert, eventId: 'e4', externalId: 'ext4ext4ext4', summary: 'Old Title', hash: 'sha256:e4-old' };
    const liveActions = new Map<string, Record<string, unknown>>([
      ['e1', upsert],
      ['e2', e2],
      ['e3', e3],
      ['e4', e4],
    ]);
    const base = fakeRuntime(on, seal(SECRET), { actions: [upsert, e2, e3, e4] });
    const baseQuery = (base.runtime as unknown as { query: (n: string, i: Record<string, unknown>) => Promise<unknown> }).query;
    const runtime = {
      ...base.runtime,
      query: async (name: string, input: Record<string, unknown>) => {
        if (name === 'kernel.calendar.writeback_plan' && typeof input.eventId === 'string') {
          base.calls.push({ kind: 'query', name, input });
          const current = liveActions.get(input.eventId);
          return { actions: current ? [current] : [] };
        }
        return baseQuery(name, input);
      },
    } as unknown as Runtime;
    const a = adapter({
      writeEvent: async (_secret, event) => {
        a.writes.push(`write ${event.externalId} ${event.summary}`);
        if (event.externalId === 'ext1ext1ext1') {
          // Mid-batch mutations while e1 is writing:
          // - e2 opted out (no existing link -> re-check returns empty)
          liveActions.delete('e2');
          // - e3 opted out / cancelled with an existing link -> re-check switches to delete
          liveActions.set('e3', { eventId: 'e3', externalId: 'ext3ext3ext3', kind: 'delete', summary: null, startsAt: null, endsAt: null, conference: false, hash: 'deleted' });
          // - e4 edited while still active and opted in -> re-check returns fresh title and hash
          liveActions.set('e4', { ...e4, summary: 'Fresh Title', hash: 'sha256:e4-new' });
        }
        return { ok: true };
      },
    });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    // e2 and e3 never reach Google Calendar; e4 receives its updated title and hash.
    expect(a.writes).toEqual(['write ext1ext1ext1 Tư vấn: Lan', 'write ext4ext4ext4 Fresh Title']);
    expect(records(base.calls)).toEqual([
      { eventId: 'e1', state: 'written', hash: 'sha256:aaa', error: undefined },
      { eventId: 'e4', state: 'written', hash: 'sha256:e4-new', error: undefined },
    ]);
  });

  it('skips retrying an upsert after token renewal if the event was opted out while refreshing (#13426)', async () => {
    let optedIn = true;
    const base = fakeRuntime(on, seal(SECRET), { actions: [upsert] });
    const baseQuery = (base.runtime as unknown as { query: (n: string, i: Record<string, unknown>) => Promise<unknown> }).query;
    const runtime = {
      ...base.runtime,
      query: async (name: string, input: Record<string, unknown>) => {
        if (name === 'kernel.calendar.writeback_plan' && typeof input.eventId === 'string') {
          base.calls.push({ kind: 'query', name, input });
          return { actions: optedIn ? [upsert] : [] };
        }
        return baseQuery(name, input);
      },
    } as unknown as Runtime;
    let writeAttempts = 0;
    const a = adapter({
      writeEvent: async () => {
        writeAttempts += 1;
        return { refused: 'invalid_token' };
      },
      refresh: async () => {
        // User turns off sync_external while the OAuth token refresh is in flight.
        optedIn = false;
        return { secret: JSON.stringify({ accessToken: 'a-2', refreshToken: 'r-1' }), expiresAt: new Date(NOW.getTime() + 3_600_000) };
      },
    });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(writeAttempts).toBe(1);
    expect(records(base.calls)).toEqual([]);
  });

  it('skips a planned delete when per-event re-check shows the event was re-enabled mid-batch (#13426)', async () => {
    const liveActions = new Map<string, Record<string, unknown>>([
      ['e1', upsert],
      ['e2', remove],
    ]);
    const base = fakeRuntime(on, seal(SECRET), { actions: [upsert, remove] });
    const baseQuery = (base.runtime as unknown as { query: (n: string, i: Record<string, unknown>) => Promise<unknown> }).query;
    const runtime = {
      ...base.runtime,
      query: async (name: string, input: Record<string, unknown>) => {
        if (name === 'kernel.calendar.writeback_plan' && typeof input.eventId === 'string') {
          base.calls.push({ kind: 'query', name, input });
          const current = liveActions.get(input.eventId);
          return { actions: current ? [current] : [] };
        }
        return baseQuery(name, input);
      },
    } as unknown as Runtime;
    const a = adapter({
      writeEvent: async (_secret, event) => {
        a.writes.push(`write ${event.externalId}`);
        // User turns sync_external back on for e2 while e1 is writing.
        liveActions.set('e2', { ...upsert, eventId: 'e2', externalId: 'ext2ext2ext2' });
        return { ok: true };
      },
    });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(a.writes).toEqual(['write ext1ext1ext1']);
    expect(records(base.calls)).toEqual([{ eventId: 'e1', state: 'written', hash: 'sha256:aaa', error: undefined }]);
  });

  it('persists pending link intent via kernel.calendar.link.prepare before external upsert, re-checks after prepare, and skips writeEvent when prepare rejects (#13427)', async () => {
    const e3 = { ...upsert, eventId: 'e3', externalId: 'ext3ext3ext3', summary: 'Opted out right before prepare', hash: 'sha256:e3' };
    const e4 = { ...upsert, eventId: 'e4', externalId: 'ext4ext4ext4', summary: 'Private Todo Title', hash: 'sha256:e4-private' };
    let e4Current = e4;
    const { runtime: baseRuntime, calls } = fakeRuntime(on, seal(SECRET), { actions: [upsert, e3, e4, remove] });
    const baseQuery = (baseRuntime as unknown as { query: (n: string, i: Record<string, unknown>) => Promise<unknown> }).query;
    const baseExec = (baseRuntime as unknown as { execute: (n: string, i: Record<string, unknown>) => Promise<unknown> }).execute;
    const sequence: string[] = [];
    const runtime = {
      ...baseRuntime,
      query: async (name: string, input: Record<string, unknown>) => {
        if (name === 'kernel.calendar.writeback_plan' && typeof input.eventId === 'string') {
          calls.push({ kind: 'query', name, input });
          const byId: Record<string, unknown> = { e1: upsert, e2: remove, e3, e4: e4Current };
          const found = byId[input.eventId];
          return { actions: found ? [found] : [] };
        }
        return baseQuery(name, input);
      },
      execute: async (name: string, input: Record<string, unknown>) => {
        if (name === 'kernel.calendar.link.prepare') {
          sequence.push(`prepare:${String(input.eventId)}`);
          calls.push({ kind: 'execute', name, input });
          if (input.eventId === 'e4') {
            // Simulate todo_write_back_titles turned off while prepare waited on locks: post-prepare re-check must pick up generic title.
            e4Current = { ...e4, summary: 'Bận - Việc cá nhân', hash: 'sha256:e4-generic' };
          }
          return { prepared: input.eventId !== 'e3' };
        }
        if (name === 'kernel.calendar.link.record') {
          sequence.push(`record:${String(input.eventId)}:${String(input.state)}`);
        }
        return baseExec(name, input);
      },
    } as unknown as Runtime;
    const a = adapter({
      writeEvent: async (_secret, event) => {
        sequence.push(`write:${event.externalId}:${event.summary}`);
        a.writes.push(`write ${event.externalId} ${event.summary}`);
        return { ok: true };
      },
      removeEvent: async (_secret, externalId) => {
        sequence.push(`remove:${externalId}`);
        a.writes.push(`remove ${externalId}`);
        return { ok: true };
      },
    });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    // e1 prepared before writeEvent and recorded after; e3 skipped when prepare returns false; e4 sends post-prepare redacted title; delete (e2) skips prepare.
    expect(sequence).toEqual([
      'prepare:e1',
      'write:ext1ext1ext1:Tư vấn: Lan',
      'record:e1:written',
      'prepare:e3',
      'prepare:e4',
      'write:ext4ext4ext4:Bận - Việc cá nhân',
      'record:e4:written',
      'remove:ext2ext2ext2',
      'record:e2:removed',
    ]);
    expect(a.writes).toEqual([
      'write ext1ext1ext1 Tư vấn: Lan',
      'write ext4ext4ext4 Bận - Việc cá nhân',
      'remove ext2ext2ext2',
    ]);
  });
});

describe('runCalendarWriteBack (the job a booking event queues)', () => {
  const on = { ...fresh, writeBack: true };
  const upsert = { eventId: 'e1', externalId: 'ext1ext1ext1', kind: 'upsert', summary: 'Tư vấn: Lan', startsAt: '2026-11-04T02:00:00.000Z', endsAt: '2026-11-04T03:00:00.000Z', hash: 'sha256:aaa' };
  const records = (calls: Call[]) => calls.filter((c) => c.name === 'kernel.calendar.link.record').map((c) => ({ connectionId: c.input.connectionId, eventId: c.input.eventId, state: c.input.state }));
  const CONN_B = '99999999-9999-4999-8999-999999999999';
  // The runtime the job sees: the org's write-back connections and a state for each; plan and credential as in the sweep tests.
  function jobRuntime(ids: string[], states: Record<string, unknown>, credential: unknown = seal(SECRET)) {
    const base = fakeRuntime(on, credential, { actions: [upsert] });
    const query = (base.runtime as unknown as { query: (n: string, i: Record<string, unknown>) => Promise<unknown> }).query;
    const runtime = {
      ...base.runtime,
      query: async (name: string, input: Record<string, unknown>) => {
        if (name === 'kernel.calendar.writeback_connections') return ids;
        if (name === 'kernel.calendar.connection_state') {
          base.calls.push({ kind: 'query', name, input });
          return states[String(input.connectionId)] ?? null;
        }
        return query(name, input);
      },
    } as unknown as Runtime;
    return { runtime, calls: base.calls };
  }
  const job = (rt: Runtime, a: CalendarAdapter) => runCalendarWriteBack({ runtime: rt, broker: vault, adapters: { google_calendar: a }, now: () => NOW }, { orgId: ORG });

  it('makes each write-back connection of the org match its bookings, with the token it has, and renews nothing', async () => {
    const { runtime, calls } = jobRuntime([CONNECTION, CONN_B], { [CONNECTION]: on, [CONN_B]: on });
    const a = adapter({ refresh: async () => Promise.reject(new Error('the job never renews')) });
    expect(await job(runtime, a)).toEqual({ connections: 2, ran: 2, busy: 0, expiring: 0 });
    expect(a.writes).toEqual(['write ext1ext1ext1 Tư vấn: Lan 2026-11-04T02:00:00.000Z', 'write ext1ext1ext1 Tư vấn: Lan 2026-11-04T02:00:00.000Z']);
    expect(records(calls)).toEqual([
      { connectionId: CONNECTION, eventId: 'e1', state: 'written' },
      { connectionId: CONN_B, eventId: 'e1', state: 'written' },
    ]);
    // It reads no busy times: that is the sweep's.
    expect(calls.some((c) => c.name === 'kernel.calendar.busy_replace' || c.name === 'kernel.calendar.refresh')).toBe(false);
  });

  it('leaves a connection that is off, gone, without an adapter or with a token about to run out to the sweep', async () => {
    const soon = { ...on, expiresAt: new Date(NOW.getTime() + 60_000).toISOString() };
    const { runtime } = jobRuntime(['c-off', 'c-gone', 'c-soon', CONNECTION], { 'c-off': { ...on, writeBack: false }, 'c-soon': soon, [CONNECTION]: on });
    const a = adapter();
    expect(await job(runtime, a)).toEqual({ connections: 4, ran: 1, busy: 0, expiring: 1 });
    expect(a.writes).toHaveLength(1);
    const { runtime: other } = jobRuntime([CONNECTION], { [CONNECTION]: { ...on, provider: 'microsoft' } });
    expect(await job(other, adapter())).toEqual({ connections: 1, ran: 0, busy: 0, expiring: 0 });
  });

  it('runs write-back when booking writeBack is false but writeBackTodos or hasOwedTodoDeletes sets hasWriteBackWork', async () => {
    const { runtime, calls } = jobRuntime([CONNECTION], {
      [CONNECTION]: { ...fresh, writeBack: false, writeBackTodos: true, hasOwedTodoDeletes: false, hasWriteBackWork: true },
    });
    const a = adapter();
    expect(await job(runtime, a)).toEqual({ connections: 1, ran: 1, busy: 0, expiring: 0 });
    expect(a.writes).toHaveLength(1);
    expect(records(calls)).toEqual([{ connectionId: CONNECTION, eventId: 'e1', state: 'written' }]);
  });

  // A booking's Google Meet (C7, #1375) is made by this write, so the worker asks for a sweep at once when it leaves a connection to it: the count says so.
  it('counts the connections it leaves to the sweep for a token that is about to run out or has no known end, and none otherwise', async () => {
    const soon = { ...on, expiresAt: new Date(NOW.getTime() + 60_000).toISOString() };
    const unknown = { ...on, expiresAt: null };
    const { runtime, calls } = jobRuntime(['c-soon', 'c-unknown', CONNECTION], { 'c-soon': soon, 'c-unknown': unknown, [CONNECTION]: on });
    const a = adapter({ refresh: async () => Promise.reject(new Error('the job never renews')) });
    expect(await job(runtime, a)).toEqual({ connections: 3, ran: 1, busy: 0, expiring: 2 });
    expect(calls.some((c) => c.name === 'kernel.calendar.refresh')).toBe(false);
    // A connection that is off or has no adapter is not one the sweep would write: it is not counted.
    const { runtime: off } = jobRuntime(['c-off'], { 'c-off': { ...soon, writeBack: false } });
    expect(await job(off, adapter())).toEqual({ connections: 1, ran: 0, busy: 0, expiring: 0 });
    const { runtime: other } = jobRuntime(['c-other'], { 'c-other': { ...soon, provider: 'microsoft' } });
    expect(await job(other, adapter())).toEqual({ connections: 1, ran: 0, busy: 0, expiring: 0 });
  });

  it('does not renew or expire a connection whose token the provider refuses: the sweep does that', async () => {
    const { runtime, calls } = jobRuntime([CONNECTION], { [CONNECTION]: on });
    const a = adapter({ writeEvent: async () => ({ refused: 'invalid_token' }), refresh: async () => Promise.reject(new Error('the job never renews')) });
    expect(await job(runtime, a)).toEqual({ connections: 1, ran: 1, busy: 0, expiring: 0 });
    expect(calls.some((c) => c.name === 'kernel.calendar.mark_failed' || c.name === 'kernel.calendar.refresh' || c.name === 'kernel.calendar.link.record')).toBe(false);
  });

  it('runs a connection\'s batch under that connection\'s lock, and counts one the sweep or another job holds as busy', async () => {
    const { runtime, calls } = jobRuntime([CONNECTION, CONN_B], { [CONNECTION]: on, [CONN_B]: on });
    const held: string[] = [];
    const a = adapter();
    const lockConnection = async <T,>(id: string, run: () => Promise<T>) => {
      if (id === CONN_B) return { ran: false as const };
      held.push(`lock ${id}`);
      const value = await run();
      held.push(`unlock ${id}`);
      return { ran: true as const, value };
    };
    expect(await runCalendarWriteBack({ runtime, broker: vault, adapters: { google_calendar: a }, now: () => NOW, lockConnection }, { orgId: ORG })).toEqual({ connections: 2, ran: 1, busy: 1, expiring: 0 });
    // The write happened between the lock and its release; the busy connection was left alone.
    expect(held).toEqual([`lock ${CONNECTION}`, `unlock ${CONNECTION}`]);
    expect(records(calls)).toEqual([{ connectionId: CONNECTION, eventId: 'e1', state: 'written' }]);
  });

  it('goes on with the other connections when one fails', async () => {
    const { runtime, calls } = jobRuntime([CONNECTION, CONN_B], { [CONNECTION]: on, [CONN_B]: on });
    let n = 0;
    const a = adapter({ writeEvent: async () => (++n === 1 ? Promise.reject(new Error('socket hang up')) : { ok: true }) });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await job(runtime, a)).toEqual({ connections: 2, ran: 1, busy: 0, expiring: 0 });
    expect(records(calls)).toEqual([{ connectionId: CONN_B, eventId: 'e1', state: 'written' }]);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('[calendar-writeback]'));
    spy.mockRestore();
  });
});

describe('runCalendarDisconnect', () => {
  const going = { status: 'disconnecting', provider: 'google', expiresAt: null, updatedAt: '2026-11-03T05:00:00.000Z' };
  const disconnect = (rt: Runtime, a: CalendarAdapter | null, now = NOW) =>
    runCalendarDisconnect({ runtime: rt, broker: vault, adapters: a ? { google_calendar: a } : {}, now: () => now }, { orgId: ORG, connectionId: CONNECTION });

  it('revokes the grant with the refresh token, then finishes the removal', async () => {
    const { runtime, calls } = fakeRuntime(going, seal(SECRET));
    let revokedWith = '';
    expect(await disconnect(runtime, adapter({ revoke: async (secret) => ((revokedWith = secret), { revoked: true }) }))).toEqual({ outcome: 'disconnected', revoked: true });
    expect(revokedWith).toBe(SECRET);
    // The version it saw goes along, so a reconnect since is noticed.
    expect(calls.at(-1)).toMatchObject({ name: 'kernel.calendar.finish_disconnect', input: { connectionId: CONNECTION, revoked: true, ifVersion: going.updatedAt } });
  });

  it('leaves a connection whose revoke failed for the next sweep, and gives up after three days', async () => {
    const { runtime, calls } = fakeRuntime(going, seal(SECRET));
    const failing = adapter({ revoke: async () => ({ failed: 'backendError' }) });
    expect(await disconnect(runtime, failing)).toEqual({ outcome: 'retry', reason: 'backendError' });
    expect(calls.some((c) => c.name === 'kernel.calendar.finish_disconnect')).toBe(false);
    const later = fakeRuntime(going, seal(SECRET));
    expect(await disconnect(later.runtime, failing, new Date(NOW.getTime() + 4 * 86_400_000))).toEqual({ outcome: 'disconnected', revoked: false, reason: 'revoke_failed' });
    expect(later.calls.at(-1)).toMatchObject({ name: 'kernel.calendar.finish_disconnect', input: { revoked: false, reason: 'revoke_failed' } });
  });

  it('finishes without a revoke only when there is no token, or one nothing can open, and says why', async () => {
    const gone = fakeRuntime(going, new DomainError('CALENDAR_NOT_FOUND', 404, 'x'));
    expect(await disconnect(gone.runtime, adapter())).toEqual({ outcome: 'disconnected', revoked: false, reason: 'no_credential' });
    const other = vault.seal(SECRET, calendarBinding(ORG, 'google', 'someone-else@gmail.test'));
    const wrong = fakeRuntime(going, { provider: 'google', externalAccount: ACCOUNT, keyId: other.keyId, envelope: other.envelope.toString('base64') });
    expect(await disconnect(wrong.runtime, adapter())).toEqual({ outcome: 'disconnected', revoked: false, reason: 'credential_unreadable' });
    const noToken = fakeRuntime(going, seal('not json'));
    expect(await disconnect(noToken.runtime, adapter({ revoke: async () => ({ revoked: false, reason: 'no_token' }) }))).toEqual({ outcome: 'disconnected', revoked: false, reason: 'no_token' });
  });

  it('does not finish on a passing database error: the grant is revoked at a later sweep', async () => {
    // Every error a query raises is a DomainError; only "not found" means there is no token.
    for (const error of [new DomainError('INTERNAL', 500, 'x'), new DomainError('OVERLOADED', 503, 'x'), new DomainError('CALENDAR_OWNER_LEFT', 409, 'x')]) {
      const { runtime, calls } = fakeRuntime(going, error);
      await expect(disconnect(runtime, adapter())).rejects.toBe(error);
      expect(calls.some((c) => c.name === 'kernel.calendar.finish_disconnect')).toBe(false);
    }
  });

  it('keeps a credential sealed with a key the server lacks until the give-up time', async () => {
    const stranger = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const s2 = stranger.seal(SECRET, calendarBinding(ORG, 'google', ACCOUNT));
    const unknown = { provider: 'google', externalAccount: ACCOUNT, keyId: s2.keyId, envelope: s2.envelope.toString('base64') };
    expect(await disconnect(fakeRuntime(going, unknown).runtime, adapter())).toEqual({ outcome: 'retry', reason: 'unknown_key' });
    expect(await disconnect(fakeRuntime(going, unknown).runtime, adapter(), new Date(NOW.getTime() + 4 * 86_400_000))).toEqual({ outcome: 'disconnected', revoked: false, reason: 'credential_unreadable' });
  });

  it('retries a disconnect while the server has no credential key, and removes it after the give-up time', async () => {
    const noKey = { ...vault, seal: vault.seal.bind(vault), open: () => { throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'x'); }, id: 'none' } as unknown as typeof vault;
    const run = (rt: Runtime, at: Date) => runCalendarDisconnect({ runtime: rt, broker: noKey, adapters: { google_calendar: adapter() }, now: () => at }, { orgId: ORG, connectionId: CONNECTION });
    expect(await run(fakeRuntime(going, seal(SECRET)).runtime, NOW)).toEqual({ outcome: 'retry', reason: 'no_credential_key' });
    expect(await run(fakeRuntime(going, seal(SECRET)).runtime, new Date(NOW.getTime() + 4 * 86_400_000))).toEqual({ outcome: 'disconnected', revoked: false, reason: 'no_credential_key' });
  });

  it('counts a finish the kernel did not make as skipped, not as a disconnect', async () => {
    const { runtime } = fakeRuntime(going, seal(SECRET));
    (runtime as unknown as { execute: () => Promise<unknown> }).execute = async () => ({ finished: false });
    expect(await disconnect(runtime, adapter())).toEqual({ outcome: 'skipped', reason: 'changed' });
  });

  it('keeps trying while the app credentials are off the server, and touches only a disconnecting connection', async () => {
    expect(await disconnect(fakeRuntime(going, seal(SECRET)).runtime, null)).toEqual({ outcome: 'retry', reason: 'no_adapter' });
    expect(await disconnect(fakeRuntime(going, seal(SECRET)).runtime, null, new Date(NOW.getTime() + 4 * 86_400_000))).toEqual({ outcome: 'disconnected', revoked: false, reason: 'no_adapter' });
    const active = fakeRuntime(fresh, seal(SECRET));
    expect(await disconnect(active.runtime, adapter())).toEqual({ outcome: 'skipped', reason: 'not_disconnecting' });
    expect(active.calls.some((c) => c.kind === 'execute')).toBe(false);
    expect(await disconnect(fakeRuntime(null, seal(SECRET)).runtime, adapter())).toEqual({ outcome: 'skipped', reason: 'not_disconnecting' });
  });
});

describe('cutOut', () => {
  it('takes the time of written bookings out of the busy answer, also for bookings back to back, and keeps what lies outside them', () => {
    // Two bookings back to back come back from the provider as one block: both cuts remove it.
    expect(cutOut([{ start: 900, end: 1000 }], [{ start: 900, end: 930 }, { start: 930, end: 1000 }])).toEqual([]);
    // A genuine event under part of a booking keeps the part outside it, on either side.
    expect(cutOut([{ start: 885, end: 915 }, { start: 920, end: 960 }], [{ start: 900, end: 930 }])).toEqual([{ start: 885, end: 900 }, { start: 930, end: 960 }]);
    // A cut away from the answer changes nothing; touching is not overlapping.
    expect(cutOut([{ start: 100, end: 200 }], [{ start: 200, end: 300 }, { start: 0, end: 100 }])).toEqual([{ start: 100, end: 200 }]);
  });
});

describe('busyPieces', () => {
  const H = 3_600_000;
  const D = 24 * H;
  it('clips to the window, drops empty intervals, merges overlapping and touching ones', () => {
    expect(
      busyPieces(
        [
          { start: -5 * H, end: 2 * H },
          { start: 1 * H, end: 3 * H },
          { start: 3 * H, end: 4 * H },
          { start: 6 * H, end: 6 * H },
          { start: 9 * H, end: 20 * H },
          { start: 30 * H, end: 40 * H },
        ],
        0,
        10 * H,
      ),
    ).toEqual([
      { start: 0, end: 4 * H },
      { start: 9 * H, end: 10 * H },
    ]);
  });

  it('cuts an interval longer than 30 days into pieces of at most 30 days', () => {
    expect(busyPieces([{ start: 0, end: 70 * D }], 0, 90 * D)).toEqual([
      { start: 0, end: 30 * D },
      { start: 30 * D, end: 60 * D },
      { start: 60 * D, end: 70 * D },
    ]);
  });
});

describe('syncCalendars', () => {
  const exclusive = async <T>(run: () => Promise<T>) => ({ ran: true as const, value: await run() });
  const row = (provider = 'google') => ({ orgId: ORG, connectionId: CONNECTION, provider });
  const sweep = (rt: Runtime, adapters: Record<string, CalendarAdapter>, rows = [row()]) =>
    syncCalendars({ runtime: rt, broker: vault, workerDb: null as never, adapters, exclusive, listDue: async (after) => (after ? [] : rows), now: () => NOW });

  it('finishes a disconnect with no adapter on the server, and leaves an active connection alone', async () => {
    const going = { status: 'disconnecting', provider: 'google', expiresAt: null, updatedAt: new Date(NOW.getTime() - 4 * 86_400_000).toISOString() };
    const old = fakeRuntime(going, seal(SECRET));
    expect(await sweep(old.runtime, {})).toMatchObject({ disconnected: 1, synced: 0 });
    expect(old.calls.at(-1)).toMatchObject({ name: 'kernel.calendar.finish_disconnect', input: { revoked: false, reason: 'no_adapter' } });
    const active = fakeRuntime(fresh, seal(SECRET));
    expect(await sweep(active.runtime, {})).toMatchObject({ skipped: 1, disconnected: 0, synced: 0 });
    expect(active.calls.some((c) => c.kind === 'execute')).toBe(false);
  });

  it('syncs the active ones and revokes the disconnecting ones, whichever the list holds', async () => {
    const a = adapter();
    const sync = fakeRuntime(fresh, seal(SECRET));
    expect(await sweep(sync.runtime, { google_calendar: a })).toMatchObject({ synced: 1, disconnected: 0 });
    const going = fakeRuntime({ status: 'disconnecting', provider: 'google', expiresAt: null, updatedAt: NOW.toISOString() }, seal(SECRET));
    expect(await sweep(going.runtime, { google_calendar: a })).toMatchObject({ synced: 0, disconnected: 1 });
    expect(a.busyCalls.length).toBeGreaterThan(0);
  });

  it('counts a failing connection as a retry and goes on', async () => {
    const boom = new DomainError('INTERNAL', 500, 'x');
    const failing = fakeRuntime({ status: 'disconnecting', provider: 'google', expiresAt: null, updatedAt: NOW.toISOString() }, boom);
    expect(await sweep(failing.runtime, { google_calendar: adapter() })).toMatchObject({ retry: 1, disconnected: 0 });
  });

  it('runs the orphan cleanup hook on every sweep and reports orphansDropped (#2135)', async () => {
    let called = 0;
    const active = fakeRuntime(fresh, seal(SECRET));
    const outcome = await syncCalendars({
      runtime: active.runtime,
      broker: vault,
      workerDb: null as never,
      adapters: { google_calendar: adapter() },
      exclusive,
      listDue: async () => [],
      dropOrphans: async () => {
        called += 1;
        return 3;
      },
      now: () => NOW,
    });
    expect(called).toBe(1);
    expect(outcome).toMatchObject({ orphansDropped: 3, synced: 0, disconnected: 0, busy: false });
  });
});

// A booking that asked for a Google Meet (C7, #1375): the event is written with the conference asked for, and the booking learns the outcome (the join link, or
// none) before the link is recorded, so a crash between the two repeats a write that makes no second Meet and the settle of a booking no longer pending does nothing.
describe('write-back of an event that asked for a conference', () => {
  const on = { ...fresh, writeBack: true };
  const MEET = 'https://meet.google.com/abc-defg-hij';
  const meet = { eventId: 'e1', externalId: 'ext1ext1ext1', kind: 'upsert', summary: 'Tư vấn: Lan', startsAt: '2026-11-04T02:00:00.000Z', endsAt: '2026-11-04T03:00:00.000Z', conference: true, hash: 'sha256:aaa' };
  const plain = { ...meet, eventId: 'e2', externalId: 'ext2ext2ext2', conference: false };
  const settles = (calls: Call[]) => calls.filter((c) => c.name === 'crm.booking.meeting_settle').map((c) => c.input);

  it('asks the adapter for a conference and tells the booking the join link before it records the write', async () => {
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [meet] });
    const asked: Array<boolean | undefined> = [];
    const a = adapter({ writeEvent: async (_secret, event) => (asked.push(event.conference), { ok: true, meetUrl: MEET }) });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    expect(asked).toEqual([true]);
    expect(settles(calls)).toEqual([{ calendarEventId: 'e1', url: MEET }]);
    const names = calls.map((c) => c.name);
    expect(names.indexOf('crm.booking.meeting_settle')).toBeLessThan(names.indexOf('kernel.calendar.link.record'));
  });

  it('tells the booking there is no Meet when the event was written without one', async () => {
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [meet] });
    expect(await run(runtime, adapter({ writeEvent: async () => ({ ok: true, meetUrl: null }) }))).toMatchObject({ outcome: 'synced' });
    expect(settles(calls)).toEqual([{ calendarEventId: 'e1', url: null }]);
    // And one an adapter answers plain ok to (no conference was made or reported) is also no link.
    const second = fakeRuntime(on, seal(SECRET), { actions: [meet] });
    await run(second.runtime, adapter());
    expect(settles(second.calls)).toEqual([{ calendarEventId: 'e1', url: null }]);
  });

  it('tells the booking nothing when the write did not happen, and nothing for an event that asked for no conference', async () => {
    for (const answer of [{ failed: 'backendError', transient: true }, { failed: 'invalid' }, { scope: true }, { gone: true }] as const) {
      const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [meet] });
      await run(runtime, adapter({ writeEvent: async () => answer }));
      expect(settles(calls), JSON.stringify(answer)).toEqual([]);
    }
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [plain] });
    const asked: Array<boolean | undefined> = [];
    await run(runtime, adapter({ writeEvent: async (_secret, event) => (asked.push(event.conference), { ok: true }) }));
    expect(asked).toEqual([undefined]);
    expect(settles(calls)).toEqual([]);
  });

  it('records the write and goes on to the next event when the settle throws, naming the error in the log and quoting nothing', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [meet, plain] }, { settleFails: new Error('Tư vấn: Lan khach@example.test secret') });
    const wrote: string[] = [];
    const a = adapter({ writeEvent: async (_secret, event) => (wrote.push(event.externalId), { ok: true, meetUrl: MEET }) });
    expect(await run(runtime, a)).toMatchObject({ outcome: 'synced' });
    // Both events were written and both links recorded: the failing settle stalled neither.
    expect(wrote).toEqual(['ext1ext1ext1', 'ext2ext2ext2']);
    const recorded = calls.filter((c) => c.name === 'kernel.calendar.link.record').map((c) => c.input);
    expect(recorded).toHaveLength(2);
    expect(settles(calls)).toHaveLength(1);
    expect(JSON.stringify(log.mock.calls)).toContain('Error');
    expect(JSON.stringify(log.mock.calls)).not.toContain('khach@example.test');
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
    log.mockRestore();
  });

  it('leaves a booking alone, and still records the write, when the crm module is not installed', async () => {
    const { runtime, calls } = fakeRuntime(on, seal(SECRET), { actions: [meet] }, { crm: false });
    expect(await run(runtime, adapter({ writeEvent: async () => ({ ok: true, meetUrl: MEET }) }))).toMatchObject({ outcome: 'synced' });
    expect(settles(calls)).toEqual([]);
    expect(calls.some((c) => c.name === 'kernel.calendar.link.record')).toBe(true);
  });
});
