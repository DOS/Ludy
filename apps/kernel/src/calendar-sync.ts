// SPDX-License-Identifier: AGPL-3.0-only
// A connected outside calendar's sync (issue #2123, part of #1374), run by the worker as the system. The credential is
// opened here and nowhere else: the API only seals it (ADR-0025). A sync renews the access token when it is about to
// run out, asks the provider for the busy times of the next year and replaces the connection's busy blocks with them
// (kernel.calendar.busy_replace). Only start and end instants cross: no title, no attendee.
// A provider that refuses the grant (the member revoked the app) expires the connection, which drops the dead token;
// the member reconnects. A refusal of the access token alone is first answered by renewing it once. Any other failure
// leaves the connection active with the reason noted, and the next sweep, 15 minutes later, tries again. The blocks of
// a failing connection stay: a stale block withholds a slot, it never frees one that may be busy.
import { CALENDAR_SYNC_DAYS, calendarBinding, type CalendarProvider } from '@ludy/kernel-contract';
import { CALDAV_OWNED_EVENTS_MAX, type CalendarAdapter, type CalendarAgendaEvent } from '@ludy/channel';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { CredentialError, DomainError, type CredentialBroker, type Runtime, type SystemActor } from '@ludy/kernel-runtime';
import { TODO_WRITEBACK_GENERIC_SUMMARY, busyPieces, writeBackHash, type InboundTodoLink, type SealedCalendarCredential, type WriteBackAction } from '@ludy/kernel';
import { caldavUrlHashFromSecret } from './caldav-url-hash.ts';

const ACTOR: SystemActor = { type: 'system', component: 'kernel.calendar.sync' };
export const CALENDAR_SYNC_SWEEP_MS = 15 * 60_000;
// Renew an access token that runs out within this long: a sync runs every 15 minutes, so one that is about to expire
// is renewed before the call and never goes out with a dead token.
const REFRESH_AHEAD_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// One free/busy request spans at most this many days.
const CHUNK_DAYS = 100;
// One connection may hold the sweep (one at a time for the whole deployment) for this long in its busy read, and for this long in a write-back batch; one call may take at most BUSY_CALL_MS of it. A
// slow provider (a member's own CalDAV server, say) costs its owner a failed sync that is tried again at the next sweep, never everyone else's minutes.
const BUSY_READ_BUDGET_MS = 60_000;
const BUSY_CALL_MS = 30_000;
const WRITE_BACK_BUDGET_MS = 60_000;
// More merged busy intervals than the kernel command takes in one answer: the sync notes it and keeps the old blocks.
const MAX_BUSY = 20_000;

export interface CalendarSyncJob {
  orgId: string;
  connectionId: string;
}

// Runs a function while no other worker process or job holds the connection's write-back (a session advisory lock on the worker's
// database, taken in worker.ts); { ran: false } when another one does.
export type ConnectionLock = <T>(connectionId: string, run: () => Promise<T>) => Promise<{ ran: true; value: T } | { ran: false }>;

export interface CalendarSyncDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  // Serializes the write-back of one connection between the sweep and the booking-event job (and two jobs); none in tests.
  lockConnection?: ConnectionLock;
  // The adapters this deployment offers, by OAuth provider id.
  adapters: Readonly<Partial<Record<string, CalendarAdapter>>>;
  now?: () => Date;
}

// A booking's event handed over by the outbox relay: the write-back of the org's connections (runCalendarWriteBack).
export interface CalendarWriteBackJob {
  orgId: string;
}

export type CalendarSyncOutcome = { outcome: 'synced'; added: number; removed: number } | { outcome: 'skipped' | 'expired' | 'retry'; reason: string };

// A page of the active calendar connections of active orgs after a key (ludy_kernel.calendar_sync_due, the worker
// login's alone), for the 15 minute sweep.
export const CALENDAR_SYNC_PAGE = 1000;
const ORPHAN_SWEEP_MAX_PAGES = 50;
export async function calendarSyncDue(
  workerDb: Db,
  after: { orgId: string; connectionId: string } | null,
): Promise<Array<{ orgId: string; connectionId: string; provider: string }>> {
  const { rows } = await sql<{ org_id: string; connection_id: string; provider: string }>`
    SELECT org_id, connection_id, provider FROM ludy_kernel.calendar_sync_due(${after?.orgId ?? null}::uuid, ${after?.connectionId ?? null}::uuid, ${CALENDAR_SYNC_PAGE}::int)`.execute(workerDb);
  return rows.map((r) => ({ orgId: r.org_id, connectionId: r.connection_id, provider: r.provider }));
}

// Retires orphaned non-disconnecting calendar connections whose member left or was disabled (#2135, #5839: deletes
// expired/credential-less rows and moves credentialed rows to disconnecting for provider grant revocation).
export async function calendarConnectionsDropOrphans(workerDb: Db): Promise<number> {
  let total = 0;
  for (let page = 0; page < ORPHAN_SWEEP_MAX_PAGES; page += 1) {
    const { rows } = await sql<{ n: string | number }>`
      SELECT ludy_kernel.calendar_connections_drop_orphans(${CALENDAR_SYNC_PAGE}::integer) AS n`.execute(workerDb);
    const dropped = Number(rows[0]?.n ?? 0);
    total += dropped;
    if (dropped < CALENDAR_SYNC_PAGE) break;
  }
  return total;
}

const withConnectionLock = <T>(deps: CalendarSyncDeps, connectionId: string, run: () => Promise<T>) => (deps.lockConnection ? deps.lockConnection(connectionId, run) : run().then((value) => ({ ran: true as const, value })));

const adapterFor = (adapters: CalendarSyncDeps['adapters'], provider: string): CalendarAdapter | undefined => Object.values(adapters).find((a) => a?.provider === provider);

// A disconnecting connection the provider kept refusing to revoke for this long is removed anyway: the token is useless to
// us from then on, and the member can take the grant away in their account (the audit row says it was not revoked).
const REVOKE_GIVE_UP_MS = 3 * DAY_MS;

export type CalendarDisconnectOutcome = { outcome: 'disconnected'; revoked: boolean; reason?: string } | { outcome: 'skipped' | 'retry'; reason: string };

// The errors a credential read answers with when there is nothing to revoke with: the member's connection is gone or has no
// token. Any other error (a statement timeout, a lock, a reset connection) is a passing failure: the next sweep tries again.
const NO_TOKEN_CODES = new Set(['CALENDAR_NOT_FOUND']);
// A credential sealed with a key this server no longer has (a rotation that dropped it too early) may come back with the
// key; every other CredentialError is a damaged envelope or another binding, which no retry opens.
const UNKNOWN_KEY = 'credential sealed with an unknown key';

// Finishes a disconnect the member asked for: revokes the grant at the provider with the token only the worker can open,
// then removes the connection and its sealed token (kernel.calendar.finish_disconnect). A provider that cannot be reached
// is tried again at the next sweep, for three days. The credential is handed out for a disconnecting connection whatever
// became of its member (left, demoted, disabled): the revoke is the one use it has there.
export async function runCalendarDisconnect(deps: CalendarSyncDeps, job: CalendarSyncJob): Promise<CalendarDisconnectOutcome> {
  const options = { actor: ACTOR, orgId: job.orgId };
  const now = deps.now ?? (() => new Date());
  const state = await deps.runtime.query<{ status: string; provider: string; updatedAt: string } | null>('kernel.calendar.connection_state', { connectionId: job.connectionId }, options);
  if (!state || state.status !== 'disconnecting') return { outcome: 'skipped', reason: 'not_disconnecting' };
  return disconnectSeen(deps, job, state, now);
}

// Deletes any written booking events left at a CalDAV server before finish_disconnect drops the connection and its
// links (#5521 item 3). Returns null when cleanup finished (or cannot reach the server anymore), or a retry outcome on
// transient failures / budget exhaustion before REVOKE_GIVE_UP_MS.
const DISCONNECT_CLEANUP_MAX_BATCHES = 10;
async function removeDisconnectingEvents(
  deps: CalendarSyncDeps,
  job: CalendarSyncJob,
  adapter: CalendarAdapter,
  secret: string,
  expired: boolean,
  now: () => Date,
): Promise<CalendarDisconnectOutcome | null> {
  const options = { actor: ACTOR, orgId: job.orgId };
  const startedAt = now().getTime();
  let afterId: string | undefined;
  for (let batch = 0; batch < DISCONNECT_CLEANUP_MAX_BATCHES; batch += 1) {
    const links = await deps.runtime.query<Array<{ id: string; eventId: string; externalId: string }>>(
      'kernel.calendar.disconnect_links',
      { connectionId: job.connectionId, ...(afterId ? { afterId } : {}) },
      options,
    );
    if (links.length === 0) return null;
    for (let i = 0; i < links.length; i += 1) {
      const link = links[i] as { id: string; eventId: string; externalId: string };
      if ((batch > 0 || i > 0) && now().getTime() - startedAt > WRITE_BACK_BUDGET_MS) {
        return expired ? null : { outcome: 'retry', reason: 'cleanup_budget' };
      }
      const result = await adapter.removeEvent(secret, link.externalId);
      if ('ok' in result || 'gone' in result) {
        await deps.runtime.execute(
          'kernel.calendar.link.record',
          { connectionId: job.connectionId, eventId: link.eventId, externalId: link.externalId, state: 'removed', syncedHash: 'deleted' },
          options,
        );
        afterId = link.id;
        continue;
      }
      if ('refused' in result || 'scope' in result) return null;
      if (result.transient) return expired ? null : { outcome: 'retry', reason: result.failed };
      // Permanent failure on a single file (e.g. 423 Locked or 4xx): skip it and continue removing remaining events.
      afterId = link.id;
    }
  }
  return expired ? null : { outcome: 'retry', reason: 'cleanup_budget' };
}

async function disconnectSeen(deps: CalendarSyncDeps, job: CalendarSyncJob, state: { provider: string; updatedAt: string }, now: () => Date): Promise<CalendarDisconnectOutcome> {
  const options = { actor: ACTOR, orgId: job.orgId };
  const expired = now().getTime() - Date.parse(state.updatedAt) > REVOKE_GIVE_UP_MS;
  // ifVersion: the version this disconnect saw. A member who connected the same account again since has a newer one, and
  // a revoke of the old grant also ends the new one: the kernel then expires that connection for them to connect again.
  const finish = async (revoked: boolean, reason?: string): Promise<CalendarDisconnectOutcome> => {
    const done = await deps.runtime.execute<{ finished: boolean }>('kernel.calendar.finish_disconnect', { connectionId: job.connectionId, revoked, ifVersion: state.updatedAt, ...(reason ? { reason } : {}) }, options);
    if (!done.finished) return { outcome: 'skipped', reason: 'changed' };
    return { outcome: 'disconnected', revoked, ...(reason ? { reason } : {}) };
  };
  const adapter = adapterFor(deps.adapters, state.provider);
  let sealed: SealedCalendarCredential;
  try {
    sealed = await deps.runtime.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId: job.connectionId }, options);
  } catch (error) {
    if (error instanceof DomainError && NO_TOKEN_CODES.has(error.code)) return finish(false, 'no_credential');
    throw error;
  }
  if (!adapter) {
    // The app credentials were removed from this server: the revoke cannot be made; keep trying until the give-up time.
    return expired ? finish(false, 'no_adapter') : { outcome: 'retry', reason: 'no_adapter' };
  }
  let secret: string;
  try {
    secret = deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, calendarBinding(job.orgId, sealed.provider as CalendarProvider, sealed.externalAccount));
  } catch (error) {
    // No credential key on the server at all (the key and its file removed, the Google app still configured): the broker
    // answers BROKER_NOT_CONFIGURED. The key may come back, so retry until the give-up time, then remove the connection.
    if (error instanceof DomainError && error.code === 'BROKER_NOT_CONFIGURED') return expired ? finish(false, 'no_credential_key') : { outcome: 'retry', reason: 'no_credential_key' };
    if (!(error instanceof CredentialError)) throw error;
    if (error.message.startsWith(UNKNOWN_KEY) && !expired) return { outcome: 'retry', reason: 'unknown_key' };
    return finish(false, 'credential_unreadable');
  }
  const finishDisconnect = async (): Promise<CalendarDisconnectOutcome> => {
    const answer = await adapter.revoke(secret);
    if ('revoked' in answer) return answer.revoked ? finish(true) : finish(false, answer.reason);
    if (expired) return finish(false, 'revoke_failed');
    return { outcome: 'retry', reason: answer.failed };
  };
  if (state.provider === 'caldav') {
    // Hold the same per-connection lock as writeBackBatch across link enumeration, remote deletes, and finish_disconnect
    // so an in-flight PUT cannot finish and leak an .ics after disconnect already checked the links.
    const held = await withConnectionLock(deps, job.connectionId, async () => {
      const cleaned = await removeDisconnectingEvents(deps, job, adapter, secret, expired, now);
      return cleaned ?? finishDisconnect();
    });
    return held.ran ? held.value : { outcome: 'retry', reason: 'busy' };
  }
  return finishDisconnect();
}

type WriteBackState = {
  writeBack?: boolean;
  writeBackTodos?: boolean;
  hasOwedTodoDeletes?: boolean;
  hasOwedManualDeletes?: boolean;
  hasWriteBackWork?: boolean;
};

const hasWriteBackWork = (state: WriteBackState): boolean =>
  Boolean(state.hasWriteBackWork ?? (state.writeBack || state.writeBackTodos || state.hasOwedTodoDeletes || state.hasOwedManualDeletes));

export async function runCalendarSync(deps: CalendarSyncDeps, job: CalendarSyncJob): Promise<CalendarSyncOutcome> {
  const options = { actor: ACTOR, orgId: job.orgId };
  const now = deps.now ?? (() => new Date());
  const state = await deps.runtime.query<({ status: string; provider: string; expiresAt: string | null; updatedAt: string; readEvents?: boolean } & WriteBackState) | null>('kernel.calendar.connection_state', { connectionId: job.connectionId }, options);
  if (!state || state.status !== 'active') return { outcome: 'skipped', reason: 'not_active' };
  // An adapter switched off (the app credentials removed) syncs nothing; the connection and its blocks stay.
  const adapter = adapterFor(deps.adapters, state.provider);
  if (!adapter) return { outcome: 'skipped', reason: 'no_adapter' };
  let sealed: SealedCalendarCredential;
  try {
    sealed = await deps.runtime.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId: job.connectionId }, options);
  } catch (error) {
    // The member left the org, or the connection is no longer active: nothing to sync.
    if (error instanceof DomainError) return { outcome: 'skipped', reason: error.code };
    throw error;
  }
  // The credential is handed out for a disconnecting connection too (its revoke needs it), so the state is read again now: a
  // disconnect, or a reconnect, between the first read and this one would have this sync work with, and perhaps rotate,
  // the token of a connection on its way out, and the revoke would then send a token the provider no longer knows.
  const again = await deps.runtime.query<{ status: string; updatedAt: string } | null>('kernel.calendar.connection_state', { connectionId: job.connectionId }, options);
  if (!again || again.status !== 'active' || again.updatedAt !== state.updatedAt) return { outcome: 'skipped', reason: 'changed' };
  const binding = calendarBinding(job.orgId, sealed.provider as CalendarProvider, sealed.externalAccount);
  let secret: string;
  try {
    secret = deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, binding);
  } catch (error) {
    // A key that is gone or a damaged envelope: the token cannot be read, so the member connects again.
    if (!(error instanceof CredentialError)) throw error;
    await deps.runtime.execute('kernel.calendar.mark_failed', { connectionId: job.connectionId, status: 'expired', reason: 'credential_unreadable', ifVersion: state.updatedAt }, options);
    return { outcome: 'expired', reason: 'credential_unreadable' };
  }
  // The connection's version this sync's token belongs to: a member who connects again while a call is out has a
  // newer one, and a refusal of the old token must not expire the new connection.
  let version = state.updatedAt;
  const expire = async (reason: string): Promise<CalendarSyncOutcome> => {
    await deps.runtime.execute('kernel.calendar.mark_failed', { connectionId: job.connectionId, status: 'expired', reason: `refused (${reason})`.slice(0, 200), ifVersion: version }, options);
    return { outcome: 'expired', reason };
  };
  const retry = async (reason: string): Promise<CalendarSyncOutcome> => {
    await deps.runtime.execute('kernel.calendar.mark_failed', { connectionId: job.connectionId, status: 'retry', reason: `sync failed (${reason})`.slice(0, 200) }, options);
    return { outcome: 'retry', reason };
  };
  let renewed = false;
  // Renews the access token and seals the new pair; an outcome when the sync must stop there.
  const renew = async (): Promise<CalendarSyncOutcome | null> => {
    const result = await adapter.refresh(secret);
    if ('refused' in result) return expire(result.refused);
    if ('failed' in result) return retry(result.failed);
    const next = deps.broker.seal(result.secret, binding);
    const urlHash = caldavUrlHashFromSecret(deps.broker, job.orgId, state.provider, result.secret);
    const command = {
      connectionId: job.connectionId,
      ifVersion: version,
      expiresAt: result.expiresAt?.toISOString() ?? null,
      credential: { keyId: next.keyId, envelope: next.envelope.toString('base64') },
      ...(urlHash ? { urlHash } : {}),
    };
    // The provider may have rotated the refresh token: this write is the only copy of the new pair, so a passing
    // database error is retried.
    let stored: { refreshed: boolean; updatedAt?: string } | null = null;
    for (let attempt = 1; ; attempt++) {
      try {
        stored = await deps.runtime.execute<{ refreshed: boolean; updatedAt?: string }>('kernel.calendar.refresh', command, options);
        break;
      } catch (error) {
        if (attempt >= 3 || error instanceof DomainError) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
    // Reconnected or disconnected meanwhile: that connection's own sync takes it from here.
    if (!stored?.refreshed || !stored.updatedAt) {
      // A provider that rotates refresh tokens has just made a new pair this connection never stored. If the member
      // disconnected meanwhile, that grant would outlive the revoke, which will send the old token: revoke the new pair now.
      // A reconnected connection keeps its own, newer grant; a connection that is gone was finished or purged already.
      const current = await deps.runtime.query<{ status: string; updatedAt: string } | null>('kernel.calendar.connection_state', { connectionId: job.connectionId }, options);
      if (current?.status === 'disconnecting') {
        const gone = await adapter.revoke(result.secret).catch(() => ({ failed: 'NETWORK' }) as const);
        if ('failed' in gone) console.error(`[calendar-sync] connection ${job.connectionId.slice(0, 8)} could not revoke the pair a refresh made: ${gone.failed}`);
        // A member who connected the same account again while that call was out has a grant it just ended too: that
        // connection is expired now, so they connect again at once instead of finding out at the next sync.
        if ('revoked' in gone && gone.revoked) {
          const after = await deps.runtime.query<{ status: string; updatedAt: string } | null>('kernel.calendar.connection_state', { connectionId: job.connectionId }, options);
          if (after && after.status === 'active' && after.updatedAt !== current.updatedAt) {
            await deps.runtime.execute('kernel.calendar.mark_failed', { connectionId: job.connectionId, status: 'expired', reason: 'grant revoked while reconnecting: connect again', ifVersion: after.updatedAt }, options);
          }
        }
      }
      return { outcome: 'skipped', reason: 'changed' };
    }
    version = stored.updatedAt;
    secret = result.secret;
    renewed = true;
    return null;
  };
  // Write-back's batch (below), with a refused token renewed once here: refused again, the grant is gone.
  let outboundWriteBackOk = true;
  const writeBackStep = (): Promise<CalendarSyncOutcome | null> =>
    writeBackBatch({
      runtime: deps.runtime,
      options,
      connectionId: job.connectionId,
      adapter,
      now,
      secret: () => secret,
      onIncomplete: () => {
        outboundWriteBackOk = false;
      },
      onRefused: async (reason) => {
        if (renewed) return expire(reason);
        return (await renew()) ?? secret;
      },
    });
  if (state.expiresAt === null || Date.parse(state.expiresAt) - now().getTime() < REFRESH_AHEAD_MS) {
    const stopped = await renew();
    if (stopped) return stopped;
  }
  // Write-back (#2124, #6753): make the member's calendar match their bookings and opted-in/owed to-dos before the busy times are read, so a sweep never
  // reads busy times that still hold an event it is about to delete. A write that fails never stops the busy read.
  if (hasWriteBackWork(state)) {
    let stopped: CalendarSyncOutcome | null = null;
    try {
      // Held by a booking-event job: it does the reconcile, and the sweep's next pass is the backstop.
      const held = await withConnectionLock(deps, job.connectionId, writeBackStep);
      if (!held.ran) outboundWriteBackOk = false;
      stopped = held.ran ? held.value : null;
    } catch (error) {
      outboundWriteBackOk = false;
      // A plan or a record that fails (a disconnect finishing meanwhile, a database blip) must not cost the member their busy times.
      console.error(`[calendar-sync] connection ${job.connectionId.slice(0, 8)} write-back failed: ${error instanceof Error ? error.name : 'error'}`);
    }
    if (stopped) return stopped;
  }
  // From the start of the hour, so a busy interval that began earlier keeps one stable key from sync to sync.
  const from = new Date(Math.floor(now().getTime() / HOUR_MS) * HOUR_MS);
  const to = new Date(from.getTime() + CALENDAR_SYNC_DAYS * DAY_MS);
  // The farthest an event type may book ahead is a year: the whole of it is read, in pieces a request can bear.
  // Blocks a live check adds after this are newer than what this read answers: busy_replace keeps them.
  const readStartedAt = now().toISOString();
  const readAll = async (): Promise<{ busy: Array<{ start: number; end: number }> } | { refused: string } | { failed: string }> => {
    const busy: Array<{ start: number; end: number }> = [];
    const budgetEnd = now().getTime() + BUSY_READ_BUDGET_MS;
    for (let start = from.getTime(); start < to.getTime(); start += CHUNK_DAYS * DAY_MS) {
      // The time left of the budget is the longest this call may take: the adapter enforces it (a call past it is a failure to try again).
      const left = budgetEnd - now().getTime();
      if (left <= 0) return { failed: 'sync_budget' };
      const answer = await adapter.busy(secret, new Date(start), new Date(Math.min(to.getTime(), start + CHUNK_DAYS * DAY_MS)), Math.min(left, BUSY_CALL_MS));
      if ('refused' in answer || 'failed' in answer) return answer;
      for (const b of answer.busy) busy.push({ start: Date.parse(b.start), end: Date.parse(b.end) });
    }
    return { busy };
  };
  let answer = await readAll();
  // One refusal of the access token (a revoked early, clock skew) is not the end of the grant: renew it and ask again.
  // Only a refusal of the renewed token, or of the renewal itself, expires the connection.
  if ('refused' in answer && !renewed) {
    const stopped = await renew();
    if (stopped) return stopped;
    answer = await readAll();
  }
  if ('refused' in answer) return expire(answer.refused);
  if ('failed' in answer) return retry(answer.failed);
  // Overlapping and touching intervals are one block, which keeps the answer small.
  const merged = busyPieces(answer.busy, from.getTime(), to.getTime());
  if (merged.length > MAX_BUSY) return retry('too_many_busy_intervals');
  const done = await deps.runtime.execute<{ replaced: boolean; added: number; removed: number }>(
    'kernel.calendar.busy_replace',
    { connectionId: job.connectionId, from: from.toISOString(), to: to.toISOString(), busy: merged.map((b) => ({ start: new Date(b.start).toISOString(), end: new Date(b.end).toISOString() })), readStartedAt },
    options,
  );
  if (!done.replaced) return { outcome: 'skipped', reason: 'not_active' };
  // The member's own meetings (B1, #3165) and 2-way inbound to-do timeblock sync (#7086), only when readEvents is on and the grant carries its scope: after the busy times, with a token that has just worked. A failure here
  // never costs the member their busy times; it is named by a code and the next sweep reads again.
  if (state.readEvents) await readAgendaAndInboundTodos(deps, job, state, adapter, secret, now(), outboundWriteBackOk, options);
  else if (state.provider === 'caldav' && state.writeBackTodos) {
    await reconcileCaldavInboundTodos(deps, job, adapter, secret, now(), outboundWriteBackOk, options);
  }
  return { outcome: 'synced', added: done.added, removed: done.removed };
}

// How far back and ahead the member's meetings agenda cache reaches (#13243): from 7 days ago to 45 days ahead.
const AGENDA_BACK_MS = 7 * DAY_MS;
const AGENDA_AHEAD_MS = 45 * DAY_MS;
// Inbound 2-way to-do reconciliation stays bounded to the original [-1d, +7d] horizon (#7086, #13243) so far-out
// timeblocks beyond +7d are never untimeblocked when external providers truncate or omit them.
const TODO_INBOUND_BACK_MS = 1 * DAY_MS;
const TODO_INBOUND_AHEAD_MS = 7 * DAY_MS;
const MINUTE_MS = 60_000;
const TODO_DURATION_MIN = 15;
const TODO_DURATION_MAX = 480;

interface TodoInboundReconcileResult {
  reconciled: boolean;
  todoId: string | null;
  revision: number | null;
  dueOn: string | null;
  startsAt: string | null;
  endsAt: string | null;
  durationMinutes: number | null;
  writeBackTitle: string | null;
}

// Reads the member's events once and feeds both the meetings agenda cache (when Meetings is on) and 2-way inbound
// to-do timeblock reconciliation (when write_back_todos + read_events + Notes are on for Google/Microsoft, #7086).
// Nothing here keeps a title in a log: a failure is named by a code.
async function readAgendaAndInboundTodos(
  deps: CalendarSyncDeps,
  job: CalendarSyncJob,
  state: { provider: string } & WriteBackState,
  adapter: CalendarAdapter,
  secret: string,
  at: Date,
  outboundWriteBackOk: boolean,
  options: { actor: SystemActor; orgId: string },
): Promise<void> {
  try {
    const meetingsOn = await deps.runtime.appOn(options.orgId, 'meetings');
    const todoInboundOn =
      Boolean(state.writeBackTodos) &&
      (state.provider === 'google' || state.provider === 'microsoft') &&
      (await deps.runtime.appOn(options.orgId, 'notes'));
    if (!meetingsOn && !todoInboundOn) return;
    if (!meetingsOn && todoInboundOn) {
      const existingLinks = await deps.runtime.query<InboundTodoLink[]>('kernel.calendar.inbound_todo_links', { connectionId: job.connectionId }, options);
      if (existingLinks.length === 0) return;
    }
    const from = new Date(at.getTime() - AGENDA_BACK_MS);
    const to = new Date(at.getTime() + AGENDA_AHEAD_MS);
    const answer = await adapter.events(secret, from, to);
    if (!('events' in answer)) {
      console.error(`[calendar-sync] connection ${job.connectionId.slice(0, 8)} could not read events: ${'refused' in answer ? answer.refused : 'scope' in answer ? 'scope' : answer.failed}`);
      return;
    }
    if (meetingsOn) {
      const agendaEvents =
        state.provider === 'microsoft'
          ? answer.events.map((ev) => (ev.externalId ? { ...ev, id: ev.externalId } : ev))
          : answer.events;
      try {
        await deps.runtime.execute('meetings.agenda.replace', { connectionId: job.connectionId, from: from.toISOString(), events: agendaEvents }, options);
      } catch (error: unknown) {
        console.error(`[calendar-sync] connection ${job.connectionId.slice(0, 8)} could not store events: ${error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error'}`);
      }
    }
    if (todoInboundOn) {
      const todoFrom = new Date(at.getTime() - TODO_INBOUND_BACK_MS);
      const todoTo = new Date(at.getTime() + TODO_INBOUND_AHEAD_MS);
      // Events are sorted ascending by startTime: if truncation happened past todoTo (e.g. at +30d in the 52-day
      // agenda read), the [-1d, +7d] to-do window was still read completely so deletion inference remains intact.
      const lastEvent = answer.events.length > 0 ? answer.events[answer.events.length - 1] : undefined;
      const lastStartMs = lastEvent ? Date.parse(lastEvent.startsAt) : Number.NaN;
      // All-day events are encoded at UTC midnight (YYYY-MM-DDT00:00:00.000Z), which can be up to 14 hours ahead of
      // their actual local start in positive-offset timezones (e.g. UTC+7 Vietnam, UTC+14 Kiritimati). Subtract 14h
      // before comparing against todoTo so a capped response ending on an all-day event never falsely clears truncation.
      const conservativeLastStartMs =
        lastEvent && Number.isFinite(lastStartMs)
          ? lastEvent.allDay === true
            ? lastStartMs - 14 * 3_600_000
            : lastStartMs
          : Number.NaN;
      const todoWindowTruncated =
        answer.truncated === true && (!Number.isFinite(conservativeLastStartMs) || conservativeLastStartMs < todoTo.getTime());
      try {
        await withConnectionLock(deps, job.connectionId, () =>
          reconcileInboundTodoEvents(deps, job, state.provider, todoFrom, todoTo, answer.events, todoWindowTruncated, outboundWriteBackOk, options),
        );
      } catch (error: unknown) {
        console.error(`[calendar-sync] connection ${job.connectionId.slice(0, 8)} inbound todo sync failed: ${error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error'}`);
      }
    }
  } catch (error: unknown) {
    console.error(`[calendar-sync] connection ${job.connectionId.slice(0, 8)} could not read events: ${error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error'}`);
  }
}

// Reconciles externally rescheduled or deleted Ludy-owned kind='todo' events back to the personal to-do and
// calendar event via Runtime.execute(), updating synced_hash so the next outbound pass does not echo.
async function reconcileInboundTodoEvents(
  deps: CalendarSyncDeps,
  job: CalendarSyncJob,
  provider: string,
  from: Date,
  to: Date,
  events: readonly CalendarAgendaEvent[],
  truncated: boolean,
  outboundWriteBackOk: boolean,
  options: { actor: SystemActor; orgId: string },
): Promise<void> {
  const links = await deps.runtime.query<InboundTodoLink[]>('kernel.calendar.inbound_todo_links', { connectionId: job.connectionId }, options);
  if (links.length === 0) return;
  const byExternalId = new Map<string, CalendarAgendaEvent>();
  for (const ev of events) {
    // Declined or all-day events cannot back a timed Ludy to-do block; excluding them here lets any previously
    // linked to-do fall through to the deletion/untimeblock path just as before adapters retained declined/all-day rows.
    if (ev.allDay === true || ev.rsvpStatus === 'declined') continue;
    // Microsoft Graph assigns its own event id; Ludy's externalId travels solely in singleValueExtendedProperties.
    const key = provider === 'microsoft' ? ev.externalId : ev.id;
    if (key !== undefined && !byExternalId.has(key)) byExternalId.set(key, ev);
  }
  const fromMs = from.getTime();
  const toMs = to.getTime();
  for (const link of links) {
    const ext = byExternalId.get(link.externalId);
    if (ext) {
      const extStartMs = Date.parse(ext.startsAt);
      const extEndMs = Date.parse(ext.endsAt);
      if (!Number.isFinite(extStartMs) || !Number.isFinite(extEndMs) || extEndMs <= extStartMs) continue;
      const rawMinutes = Math.round((extEndMs - extStartMs) / MINUTE_MS);
      const durationMinutes = Math.min(TODO_DURATION_MAX, Math.max(TODO_DURATION_MIN, rawMinutes));
      const effectiveEndMs = extStartMs + durationMinutes * MINUTE_MS;
      if (extStartMs === Date.parse(link.startsAt) && effectiveEndMs === Date.parse(link.endsAt)) continue;
      const res = await deps.runtime.execute<TodoInboundReconcileResult>(
        'notes.todo.calendar_inbound_reconcile',
        {
          connectionId: job.connectionId,
          eventId: link.eventId,
          action: 'reschedule',
          startsAt: new Date(extStartMs).toISOString(),
          durationMinutes,
        },
        options,
      );
      if (res.reconciled && res.startsAt !== null && res.endsAt !== null) {
        const summary = res.writeBackTitle ?? TODO_WRITEBACK_GENERIC_SUMMARY;
        const syncedHash = writeBackHash(new Date(res.startsAt), new Date(res.endsAt), summary);
        await deps.runtime.execute(
          'kernel.calendar.link.record',
          {
            connectionId: job.connectionId,
            eventId: link.eventId,
            externalId: link.externalId,
            state: 'written',
            syncedHash,
          },
          options,
        );
      }
      continue;
    }
    // Never infer deletion when the provider response was truncated, outbound write-back was incomplete, or the event sits outside the fetched window.
    if (truncated || !outboundWriteBackOk) continue;
    const ludyStartMs = Date.parse(link.startsAt);
    const ludyEndMs = Date.parse(link.endsAt);
    if (!Number.isFinite(ludyStartMs) || !Number.isFinite(ludyEndMs) || ludyStartMs < fromMs || ludyEndMs > toMs) continue;
    const res = await deps.runtime.execute<TodoInboundReconcileResult>(
      'notes.todo.calendar_inbound_reconcile',
      {
        connectionId: job.connectionId,
        eventId: link.eventId,
        action: 'untimeblock',
      },
      options,
    );
    if (res.reconciled) {
      await deps.runtime.execute(
        'kernel.calendar.link.record',
        {
          connectionId: job.connectionId,
          eventId: link.eventId,
          externalId: link.externalId,
          state: 'removed',
          syncedHash: 'deleted',
        },
        options,
      );
    }
  }
}

// XML-free 2-way inbound reschedule and delete sync for CalDAV connections (#7763): fetches ONLY known Ludy-created
// ludy-<externalId>.ics resources for active kind='todo' links in [-1d, +7d] (capped at CALDAV_OWNED_EVENTS_MAX),
// never listing or reading non-Ludy user events. Failures never cost the member their busy times.
async function reconcileCaldavInboundTodos(
  deps: CalendarSyncDeps,
  job: CalendarSyncJob,
  adapter: CalendarAdapter,
  secret: string,
  at: Date,
  outboundWriteBackOk: boolean,
  options: { actor: SystemActor; orgId: string },
): Promise<void> {
  const fetchOwnedEvents = adapter.fetchOwnedEvents?.bind(adapter);
  if (!fetchOwnedEvents) return;
  try {
    if (!(await deps.runtime.appOn(options.orgId, 'notes'))) return;
    const candidateLinks = await deps.runtime.query<InboundTodoLink[]>('kernel.calendar.inbound_todo_links', { connectionId: job.connectionId }, options);
    if (candidateLinks.length === 0) return;

    const fromMs = at.getTime() - TODO_INBOUND_BACK_MS;
    const toMs = at.getTime() + TODO_INBOUND_AHEAD_MS;
    const windowLinks = candidateLinks
      .filter((link) => {
        const startMs = Date.parse(link.startsAt);
        const endMs = Date.parse(link.endsAt);
        return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= fromMs && startMs <= toMs;
      })
      .slice(0, CALDAV_OWNED_EVENTS_MAX);
    if (windowLinks.length === 0) return;

    const lookup = await fetchOwnedEvents(
      secret,
      windowLinks.map((link) => link.externalId),
    );
    if (!('items' in lookup)) {
      console.error(
        `[calendar-sync] connection ${job.connectionId.slice(0, 8)} caldav inbound todo lookup failed: ${'refused' in lookup ? lookup.refused : lookup.failed}`,
      );
      return;
    }

    const candidateByEventId = new Map(windowLinks.map((link) => [link.eventId, link]));
    const byExternalId = new Map(lookup.items.map((item) => [item.externalId, item]));

    await withConnectionLock(deps, job.connectionId, async () => {
      const currentLinks = await deps.runtime.query<InboundTodoLink[]>('kernel.calendar.inbound_todo_links', { connectionId: job.connectionId }, options);
      for (const link of currentLinks) {
        const candidate = candidateByEventId.get(link.eventId);
        if (
          !candidate ||
          candidate.syncedHash !== link.syncedHash ||
          candidate.startsAt !== link.startsAt ||
          candidate.endsAt !== link.endsAt
        ) {
          continue;
        }
        const item = byExternalId.get(link.externalId);
        if (!item || item.status === 'skipped') continue;
        if (item.status === 'found') {
          const extStartMs = Date.parse(item.startAt);
          const extEndMs = Date.parse(item.endAt);
          if (!Number.isFinite(extStartMs) || !Number.isFinite(extEndMs) || extEndMs <= extStartMs) continue;
          const rawMinutes = Math.round((extEndMs - extStartMs) / MINUTE_MS);
          const durationMinutes = Math.min(TODO_DURATION_MAX, Math.max(TODO_DURATION_MIN, rawMinutes));
          const effectiveEndMs = extStartMs + durationMinutes * MINUTE_MS;
          if (extStartMs === Date.parse(link.startsAt) && effectiveEndMs === Date.parse(link.endsAt)) continue;
          const res = await deps.runtime.execute<TodoInboundReconcileResult>(
            'notes.todo.calendar_inbound_reconcile',
            {
              connectionId: job.connectionId,
              eventId: link.eventId,
              action: 'reschedule',
              startsAt: new Date(extStartMs).toISOString(),
              durationMinutes,
            },
            options,
          );
          if (res.reconciled && res.startsAt !== null && res.endsAt !== null) {
            const summary = res.writeBackTitle ?? TODO_WRITEBACK_GENERIC_SUMMARY;
            const syncedHash = writeBackHash(new Date(res.startsAt), new Date(res.endsAt), summary);
            await deps.runtime.execute(
              'kernel.calendar.link.record',
              {
                connectionId: job.connectionId,
                eventId: link.eventId,
                externalId: link.externalId,
                state: 'written',
                syncedHash,
              },
              options,
            );
          }
          continue;
        }
        // External 404/410/STATUS:CANCELLED: clear timeblock without deleting the personal to-do.
        if (!outboundWriteBackOk) continue;
        const res = await deps.runtime.execute<TodoInboundReconcileResult>(
          'notes.todo.calendar_inbound_reconcile',
          {
            connectionId: job.connectionId,
            eventId: link.eventId,
            action: 'untimeblock',
          },
          options,
        );
        if (res.reconciled) {
          await deps.runtime.execute(
            'kernel.calendar.link.record',
            {
              connectionId: job.connectionId,
              eventId: link.eventId,
              externalId: link.externalId,
              state: 'removed',
              syncedHash: 'deleted',
            },
            options,
          );
        }
      }
    });
  } catch (error: unknown) {
    console.error(
      `[calendar-sync] connection ${job.connectionId.slice(0, 8)} caldav inbound todo sync failed: ${error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error'}`,
    );
  }
}

interface WriteBackBatch {
  runtime: Runtime;
  options: { actor: SystemActor; orgId: string };
  connectionId: string;
  adapter: CalendarAdapter;
  now: () => Date;
  // The access token as it is now (a renewal replaces it).
  secret: () => string;
  // A call the provider refused for its token: the new token to repeat the call with, or the outcome to stop with.
  onRefused: (reason: string) => Promise<string | CalendarSyncOutcome>;
  // Called if any planned write-back action failed or the batch stopped early, so inbound sync skips missing-event deletes.
  onIncomplete?: () => void;
}

// Makes the provider's events match the bookings: what is new or changed is written, what was cancelled is deleted. The
// kernel plans it from the connection's links (kernel.calendar.writeback_plan), each call is idempotent by the event's id,
// and each outcome is recorded as it happens, so a crash between a call and its record only repeats a call. Null when the
// batch ended (done, or left for the next sweep), an outcome when the connection must stop there.
async function writeBackBatch(b: WriteBackBatch): Promise<CalendarSyncOutcome | null> {
  const planNow = b.now().toISOString();
  const plan = await b.runtime.query<{ actions: WriteBackAction[] }>('kernel.calendar.writeback_plan', { connectionId: b.connectionId, now: planNow }, b.options);
  const recheckAction = async (planned: WriteBackAction): Promise<WriteBackAction | null> => {
    const freshPlan = await b.runtime.query<{ actions: WriteBackAction[] }>(
      'kernel.calendar.writeback_plan',
      { connectionId: b.connectionId, now: planNow, eventId: planned.eventId },
      b.options,
    );
    const fresh = freshPlan.actions.find((x) => x.eventId === planned.eventId);
    if (!fresh || fresh.kind !== planned.kind) return null;
    return fresh;
  };
  const call = (a: WriteBackAction, secret: string) =>
    a.kind === 'delete' || a.summary === null || a.startsAt === null || a.endsAt === null
      ? b.adapter.removeEvent(secret, a.externalId)
      : b.adapter.writeEvent(secret, {
          externalId: a.externalId,
          summary: a.summary,
          startsAt: a.startsAt,
          endsAt: a.endsAt,
          ...(a.allDay ? { allDay: true } : {}),
          ...(a.timeZone ? { timeZone: a.timeZone } : {}),
          ...(a.conference ? { conference: true } : {}),
        });
  const prepare = (a: WriteBackAction) =>
    b.runtime.execute<{ prepared?: boolean }>(
      'kernel.calendar.link.prepare',
      { connectionId: b.connectionId, eventId: a.eventId, externalId: a.externalId },
      b.options,
    );
  const record = (a: WriteBackAction, state: 'written' | 'removed' | 'error', error: string) =>
    b.runtime.execute(
      'kernel.calendar.link.record',
      { connectionId: b.connectionId, eventId: a.eventId, externalId: a.externalId, state, syncedHash: a.hash, ...(state === 'error' ? { error: error.slice(0, 100) || 'failed' } : {}) },
      b.options,
    );
  let first = true;
  const startedAt = b.now().getTime();
  // Consecutive per-connection permission refusals and consecutive 5xx/network failures.
  let forbiddenRun = 0;
  let transientRun = 0;
  for (const a of plan.actions) {
    // The plan is a few moments old after the first call: a member who switched write-back off, or disconnected, in the
    // meantime has no more of their bookings sent.
    // A batch that has held the connection (and the sweep) for its budget leaves the rest for the next sweep.
    if (!first && b.now().getTime() - startedAt > WRITE_BACK_BUDGET_MS) {
      b.onIncomplete?.();
      return null;
    }
    if (!first) {
      const current = await b.runtime.query<({ status: string } & WriteBackState) | null>('kernel.calendar.connection_state', { connectionId: b.connectionId }, b.options);
      if (!current || current.status !== 'active' || !hasWriteBackWork(current)) {
        b.onIncomplete?.();
        return null;
      }
    }
    first = false;
    // Re-check the event's current DB state (sync_external, status, latest fields) immediately before the external call (#13426).
    let action = await recheckAction(a);
    if (!action) {
      b.onIncomplete?.();
      continue;
    }
    // Persist durable 'pending' link intent before calling the external provider (#13427) so a crash before link.record
    // followed by sync_external = false or cancellation still has a deterministic external_id row for remote cleanup.
    // Re-check immediately after prepare so a concurrent revocation (e.g. todo_write_back_titles or sync_external) while
    // prepare waited on locks never leaks stale private data to the provider.
    if (action.kind === 'upsert') {
      const prep = await prepare(action);
      if (prep?.prepared === false) {
        b.onIncomplete?.();
        continue;
      }
      action = await recheckAction(a);
      if (!action) {
        b.onIncomplete?.();
        continue;
      }
    }
    let result = await call(action, b.secret());
    if ('refused' in result) {
      const next = await b.onRefused(result.refused);
      if (typeof next !== 'string') return next;
      action = await recheckAction(a);
      if (!action) {
        b.onIncomplete?.();
        continue;
      }
      if (action.kind === 'upsert') {
        const prep = await prepare(action);
        if (prep?.prepared === false) {
          b.onIncomplete?.();
          continue;
        }
        action = await recheckAction(a);
        if (!action) {
          b.onIncomplete?.();
          continue;
        }
      }
      result = await call(action, next);
      if ('refused' in result) {
        const stopped = await b.onRefused(result.refused);
        return typeof stopped === 'string' ? { outcome: 'retry', reason: result.refused } : stopped;
      }
    }
    // Rate or quota throttling belongs to the provider account, never the event: stop the batch at once without counting an attempt.
    if ('failed' in result && result.limited === true) {
      b.onIncomplete?.();
      return null;
    }
    // 5xx, timeout, or network failures may be per-event or an outage (#2163, #2178). Record each attempt so lone or adjacent
    // broken events back off and give up after six attempts instead of blocking healthy events behind them, while stopping
    // after two in a row so an outage does not exhaust the sweep's budget.
    if ('failed' in result && result.transient === true) {
      b.onIncomplete?.();
      forbiddenRun = 0;
      await record(action, 'error', result.failed);
      transientRun += 1;
      if (transientRun >= 2) return null;
      continue;
    }
    transientRun = 0;
    // "Forbidden" while the stored grant carries the events permission (the plan checked it): record as an error so
    // persistent per-event refusals back off and eventually stop holding back events behind them, while stopping after three
    // in a row if the permission was removed for the connection. Reconnecting or re-enabling write-back resets attempts.
    if ('scope' in result) {
      b.onIncomplete?.();
      await record(action, 'error', 'forbidden');
      forbiddenRun += 1;
      if (forbiddenRun >= 3) return null;
      continue;
    }
    forbiddenRun = 0;
    // A booking that asked for a Google Meet (C7, #1375): the event is written, so the booking learns the outcome now, the join link or that there is none. Before
    // the record below: a crash between the two repeats the write (it makes no second Meet), and the settle of a booking that is no longer pending does nothing.
    // A settle that fails must not stall the write-back (the event is written, and an event that still asks for a conference skips the
    // link's attempt cap and backoff while its Meet is pending): the error is named in the log, never quoted, the event is recorded as
    // written below, and the booking learns its outcome from the delayed crm-booking-meet job within minutes. The settle is the crm module's
    // command: with crm off there is no booking to tell.
    let conferenceStillPending = false;
    if (action.kind === 'upsert' && action.conference && 'ok' in result) {
      if (b.runtime.installed('crm')) {
        try {
          await b.runtime.execute('crm.booking.meeting_settle', { calendarEventId: action.eventId, url: result.meetUrl ?? null }, b.options);
        } catch (error: unknown) {
          console.error('[calendar-sync] settling the Meet of a booking failed', error instanceof Error ? error.name : typeof error);
        }
      }
      // Also settle join_url on ludy_kernel.calendar_event for both manual Meetings Hub events (#13369) and bookings.
      try {
        const settled = await b.runtime.execute<{ settled: boolean; updated: boolean; pending?: boolean }>(
          'kernel.calendar.event.settle_join_url',
          { calendarEventId: action.eventId, url: result.meetUrl ?? null, ...(result.meetPending ? { pending: true } : {}) },
          b.options,
        );
        if (settled.pending === true) conferenceStillPending = true;
      } catch (error: unknown) {
        console.error('[calendar-sync] settling calendar_event join_url failed', error instanceof Error ? error.name : typeof error);
      }
    }
    const written = ('ok' in result || 'gone' in result) && !conferenceStillPending;
    if (!written) b.onIncomplete?.();
    // gone: the member deleted the event by hand (an upsert) or it was not there (a delete): either way it stays gone
    // until its booking changes.
    await record(
      action,
      written ? (action.kind === 'delete' || 'gone' in result ? 'removed' : 'written') : 'error',
      conferenceStillPending ? 'conference_pending' : 'failed' in result ? result.failed : 'failed',
    );
  }
  return null;
}

// A booking confirmed, moved or cancelled (#2124): the events of every write-back connection of its org are made to match
// at once, from a job the outbox relay queues, instead of waiting for the next sweep. It never renews a token or expires a
// connection: a token that is about to run out, or that the provider refuses, is left to the sweep, which does both. Such a connection is counted as
// `expiring`, so the worker can ask for a sweep at once (a booking's Google Meet, C7, is made by this write and must not wait for the next one).
export async function runCalendarWriteBack(deps: CalendarSyncDeps, job: CalendarWriteBackJob): Promise<{ connections: number; ran: number; busy: number; expiring: number }> {
  const options = { actor: ACTOR, orgId: job.orgId };
  const now = deps.now ?? (() => new Date());
  const ids = await deps.runtime.query<string[]>('kernel.calendar.writeback_connections', {}, options);
  let ran = 0;
  let busy = 0;
  let expiring = 0;
  for (const connectionId of ids) {
    try {
      const state = await deps.runtime.query<({ status: string; provider: string; expiresAt: string | null; updatedAt: string } & WriteBackState) | null>('kernel.calendar.connection_state', { connectionId }, options);
      if (!state || state.status !== 'active' || !hasWriteBackWork(state)) continue;
      const adapter = adapterFor(deps.adapters, state.provider);
      // A token that would run out during the batch is renewed by the sweep, which comes within 15 minutes.
      if (!adapter) continue;
      if (state.expiresAt === null || Date.parse(state.expiresAt) - now().getTime() < REFRESH_AHEAD_MS) {
        expiring += 1;
        continue;
      }
      const sealed = await deps.runtime.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId }, options);
      const again = await deps.runtime.query<{ status: string; updatedAt: string } | null>('kernel.calendar.connection_state', { connectionId }, options);
      if (!again || again.status !== 'active' || again.updatedAt !== state.updatedAt) continue;
      const secret = deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, calendarBinding(job.orgId, sealed.provider as CalendarProvider, sealed.externalAccount));
      const held = await withConnectionLock(deps, connectionId, () => writeBackBatch({ runtime: deps.runtime, options, connectionId, adapter, now, secret: () => secret, onRefused: async (reason) => ({ outcome: 'skipped', reason }) }));
      if (held.ran) ran += 1;
      else busy += 1;
    } catch (error) {
      // One connection's trouble (a key that is gone, a database blip) leaves the others and the next sweep alone. A member who
      // left or a connection that went (a refusal by the kernel) is not worth a line on every booking event.
      if (error instanceof DomainError) continue;
      console.error(`[calendar-writeback] connection ${connectionId.slice(0, 8)}: ${error instanceof Error ? error.name : 'error'}`);
    }
  }
  // busy: connections the sweep or another job was working on; the caller retries the job, so a booking that committed after
  // their plan was read is still written.
  return { connections: ids.length, ran, busy, expiring };
}
export interface CalendarSweepDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  workerDb: Db;
  adapters: CalendarSyncDeps['adapters'];
  lockConnection?: ConnectionLock;
  // Runs the sweep while no other worker process does (the worker holds the connection the lock lives on); { ran: false }
  // when another one has it.
  exclusive: <T>(run: () => Promise<T>) => Promise<{ ran: true; value: T } | { ran: false }>;
  // The page of connections to take care of after a key; calendarSyncDue on the worker's database unless a test gives one.
  listDue?: (after: { orgId: string; connectionId: string } | null) => Promise<Array<{ orgId: string; connectionId: string; provider: string }>>;
  // Drops orphaned calendar connections of removed or disabled members; calendarConnectionsDropOrphans on workerDb unless a test gives one.
  dropOrphans?: () => Promise<number>;
  now?: () => Date;
}

export interface CalendarSweepOutcome {
  // Disconnects finished: the grant revoked at the provider and the connection removed.
  disconnected: number;
  // Orphaned connections of removed or disabled members dropped on this sweep (#2135).
  orphansDropped: number;
  synced: number;
  expired: number;
  retry: number;
  skipped: number;
  // Another worker process holds the sweep.
  busy: boolean;
}

// A sweep over every active connection, one at a time across worker processes: a connection that fails ends only its
// own sync, and the rest go on.
export async function syncCalendars(deps: CalendarSweepDeps): Promise<CalendarSweepOutcome> {
  const outcome: CalendarSweepOutcome = { disconnected: 0, orphansDropped: 0, synced: 0, expired: 0, retry: 0, skipped: 0, busy: false };
  const providers = new Set(Object.values(deps.adapters).map((a) => a?.provider));
  const listDue = deps.listDue ?? ((after) => calendarSyncDue(deps.workerDb, after));
  const dropOrphans = deps.dropOrphans ?? (deps.workerDb ? () => calendarConnectionsDropOrphans(deps.workerDb) : async () => 0);
  const ran = await deps.exclusive(async () => {
    outcome.orphansDropped = await dropOrphans();
    let after: { orgId: string; connectionId: string } | null = null;
    for (;;) {
      const page = await listDue(after);
      for (const row of page) {
        const job = { orgId: row.orgId, connectionId: row.connectionId };
        const failed = (error: unknown) => {
          // The connection's id and the error's name only: never a token or an interval.
          console.error(`[calendar-sync] connection ${row.connectionId.slice(0, 8)}`, error instanceof Error ? error.name : typeof error);
          return null;
        };
        // Which of the two it is, from its state: the list holds the connections to sync and the ones to remove. A
        // disconnecting one is taken care of whatever the server has configured (its grant is revoked, or given up on, and the
        // sealed token and the member's address go); an active one only when the server has an adapter for its provider.
        const seen = await deps.runtime.query<{ status: string; provider: string; updatedAt: string } | null>('kernel.calendar.connection_state', { connectionId: row.connectionId }, { actor: ACTOR, orgId: row.orgId }).catch(failed);
        if (seen === null) {
          outcome.retry += 1;
          continue;
        }
        if (seen.status === 'disconnecting') {
          const gone = await disconnectSeen(deps, job, seen, deps.now ?? (() => new Date())).catch(failed);
          if (gone === null || gone.outcome === 'retry') outcome.retry += 1;
          else if (gone.outcome === 'disconnected') outcome.disconnected += 1;
          else outcome.skipped += 1;
          continue;
        }
        if (!providers.has(row.provider as CalendarAdapter['provider'])) {
          outcome.skipped += 1;
          continue;
        }
        const done = await runCalendarSync(deps, job).catch(failed);
        if (done === null) outcome.retry += 1;
        else if (done.outcome === 'synced') outcome.synced += 1;
        else outcome[done.outcome] += 1;
      }
      const last = page.at(-1);
      if (!last || page.length < CALENDAR_SYNC_PAGE) break;
      after = { orgId: last.orgId, connectionId: last.connectionId };
    }
  });
  return ran.ran ? outcome : { ...outcome, busy: true };
}
