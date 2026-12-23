// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite: the opt-out of the follow-up email by reply (#12178). `kernel.mail.reply_stop` is run by the system only; it puts an address on the org's suppression list, with the narrow scope `followup`, only for a
// verified stop that is no auto-reply, written by the very address the mail went to, answering (In-Reply-To, the direct parent) a follow-up mail of THIS org that reached that address; anything else changes nothing; the stop
// stops the follow-up email alone. Must-drop and must-read rows only, no timing; the product flows (the words, the inbound worker, the notification, the lift) stay in followup-optout.db.test.ts. Self-contained like the rest of test/invariant/.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createMailMessage, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, defineCommand } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('follow-up opt-out by reply invariants on PostgreSQL (#12178)', () => {
  const dbName = `ludy_test_inv_followup_optout_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const SYSTEM = { type: 'system' as const, component: 'inbound.followup_stop' };
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');

  async function admin<T>(fn: (c: pg.ClientBase) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  // A mail of the org that went to `to`, written the way the mail queue writes it: queued, then through the statuses the guard allows.
  async function seedMail(org: string, to: string, over: { source?: string; status?: string } = {}): Promise<{ id: string; header: string }> {
    const header = `<${randomUUID()}@ludy.test>`;
    const status = over.status ?? 'sent';
    const { rows } = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, message_id_header, status, created_by)
       VALUES ($1, 'transactional', $2, $3, 'meetings.followup', $4, ludy_kernel.mail_address_hash($4), $5, $6, $7) RETURNING id`,
      [org, over.source ?? 'meetings.followup', randomUUID(), to, header, status === 'suppressed' ? 'suppressed' : 'queued', users.owner],
    );
    const id = rows[0]!.id;
    const path: Record<string, string[]> = {
      queued: [],
      suppressed: [],
      failed: ['failed'],
      sending: ['sending'],
      sent: ['sending', 'sent'],
      delivered: ['sending', 'sent', 'delivered'],
      bounced: ['sending', 'sent', 'bounced'],
      complained: ['sending', 'sent', 'complained'],
    };
    for (const next of path[status] ?? []) {
      await sqlAdmin('UPDATE ludy_kernel.mail_message SET status = $3, sent_at = CASE WHEN $3 = \'sent\' THEN now() ELSE sent_at END WHERE org_id = $1 AND id = $2', [org, id, next]);
    }
    return { id, header };
  }
  const stop = (over: Record<string, unknown> = {}, org = orgA) =>
    worker.execute<{ outcome: string }>(
      'kernel.mail.reply_stop',
      { sender: 'khach@khachhang.test', inReplyTo: '<none@ludy.test>', replyMessageId: `<reply-${randomUUID()}@khachhang.test>`, text: 'STOP', verified: true, autoReply: false, ...over },
      { actor: SYSTEM, orgId: org },
    );
  const suppressions = (address: string, org = orgA) =>
    sqlAdmin<{ scope: string; source_message_id: string | null; lifted_at: Date | null }>(
      'SELECT scope, source_message_id, lifted_at FROM ludy_kernel.mail_suppression WHERE org_id = $1 AND to_hash = ludy_kernel.mail_address_hash($2) ORDER BY created_at',
      [org, address],
    ).then((r) => r.rows);

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const loginUrl = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(username) : username;
      u.password = password;
      return u.toString();
    };
    // What a module does to send a mail: the kernel's own writer, which judges the suppression list by the mail's source.
    const queueMail = defineCommand({
      name: 'test.queue_mail',
      input: z.object({ source: z.string(), to: z.string() }),
      risk: 'R1',
      sideEffect: 'internal',
      access: 'system',
      handler: async (ctx, input) => {
        const mail = await createMailMessage(ctx, { stream: 'transactional', source: input.source, sourceId: randomUUID(), templateKey: 'test.template', to: input.to, subject: 'S', payload: {}, status: 'queued' });
        return { status: mail.status };
      },
    });
    const register = (target: ReturnType<typeof createDb>) => new Runtime(target, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, queueMail], queries: [...kernelQueries({ inboundDomain: null })] });
    pool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    runtime = register(createDb(pool));
    worker = register(createDb(workerPool));
    for (const key of ['owner', 'other']) {
      users[key] = await upsertIdentity(createDb(pool), { issuer: 'inv-optout', subject: key, email: `${key}@optout.test`, name: null });
    }
    orgA = (await createOrg(runtime, asUser('owner'), 'Công ty Tiên Phong')).orgId;
    orgB = (await createOrg(runtime, asUser('other'), 'Công ty Khác')).orgId;
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('is run by the system only, with a strict input: a user, or an extra key, stops nothing', async () => {
    const mail = await seedMail(orgA, 'sys-only@khachhang.test');
    const input = { sender: 'sys-only@khachhang.test', inReplyTo: mail.header, replyMessageId: '<r@khachhang.test>', text: 'STOP', verified: true, autoReply: false };
    expect(await refuses(runtime.execute('kernel.mail.reply_stop', input, { actor: asUser('owner'), orgId: orgA }))).not.toBeNull();
    expect(await refuses(worker.execute('kernel.mail.reply_stop', { ...input, scope: 'all' }, { actor: SYSTEM, orgId: orgA }))).not.toBeNull();
    expect(await suppressions('sys-only@khachhang.test')).toEqual([]);
    // Control: the system's own call with the exact input applies, once, with the narrow scope, pointing at the mail.
    expect(await worker.execute('kernel.mail.reply_stop', input, { actor: SYSTEM, orgId: orgA })).toEqual({ outcome: 'applied' });
    expect(await suppressions('sys-only@khachhang.test')).toEqual([{ scope: 'followup', source_message_id: mail.id, lifted_at: null }]);
  });

  it('applies nothing for a stop the receiving server did not vouch for, or that is an auto-reply', async () => {
    const mail = await seedMail(orgA, 'auth@khachhang.test');
    expect(await stop({ sender: 'auth@khachhang.test', inReplyTo: mail.header, verified: false })).toEqual({ outcome: 'unverified' });
    expect(await stop({ sender: 'auth@khachhang.test', inReplyTo: mail.header, autoReply: true })).toEqual({ outcome: 'auto_reply' });
    expect(await suppressions('auth@khachhang.test')).toEqual([]);
    expect(await stop({ sender: 'auth@khachhang.test', inReplyTo: mail.header })).toEqual({ outcome: 'applied' });
  });

  it('applies nothing for a stop from another address than the one the mail went to (a forwarded or copied Message-ID)', async () => {
    const mail = await seedMail(orgA, 'owner-of-mail@khachhang.test');
    expect(await stop({ sender: 'someone-else@khachhang.test', inReplyTo: mail.header })).toEqual({ outcome: 'no_mail' });
    expect(await suppressions('owner-of-mail@khachhang.test')).toEqual([]);
    expect(await suppressions('someone-else@khachhang.test')).toEqual([]);
    expect(await stop({ sender: 'owner-of-mail@khachhang.test', inReplyTo: mail.header })).toEqual({ outcome: 'applied' });
  });

  it('applies nothing for a mail of another org: the same address and Message-ID in org B stops nothing in org A, and a stop in one org never reaches the other', async () => {
    const theirs = await seedMail(orgB, 'cross@khachhang.test');
    expect(await stop({ sender: 'cross@khachhang.test', inReplyTo: theirs.header }, orgA)).toEqual({ outcome: 'no_mail' });
    expect(await suppressions('cross@khachhang.test', orgA)).toEqual([]);
    const mine = await seedMail(orgA, 'cross@khachhang.test');
    expect(await stop({ sender: 'cross@khachhang.test', inReplyTo: mine.header }, orgA)).toEqual({ outcome: 'applied' });
    expect(await suppressions('cross@khachhang.test', orgA)).toHaveLength(1);
    expect(await suppressions('cross@khachhang.test', orgB)).toEqual([]);
  });

  it('answers only for a follow-up mail that reached the address, named by the direct parent', async () => {
    // Never the direct parent: a mail the stop does not name, or an unknown one.
    const named = await seedMail(orgA, 'parent@khachhang.test');
    expect(await stop({ sender: 'parent@khachhang.test', inReplyTo: '<not-the-followup@khachhang.test>' })).toEqual({ outcome: 'no_mail' });
    // Not a follow-up mail, or one that did not reach the person.
    const other = await seedMail(orgA, 'other-source@khachhang.test', { source: 'kernel.conversation.reply' });
    expect(await stop({ sender: 'other-source@khachhang.test', inReplyTo: other.header })).toEqual({ outcome: 'no_mail' });
    for (const status of ['queued', 'sending', 'bounced', 'failed', 'suppressed']) {
      const address = `${status}@khachhang.test`;
      const mail = await seedMail(orgA, address, { status });
      expect(await stop({ sender: address, inReplyTo: mail.header }), status).toEqual({ outcome: 'no_mail' });
      expect(await suppressions(address), status).toEqual([]);
    }
    expect(await suppressions('parent@khachhang.test')).toEqual([]);
    // Must-read: a mail that reached the person is answered, spam report included (the person got it and asks to stop).
    for (const status of ['sent', 'delivered', 'complained']) {
      const address = `reached-${status}@khachhang.test`;
      const mail = await seedMail(orgA, address, { status });
      expect(await stop({ sender: address, inReplyTo: mail.header }), status).toEqual({ outcome: 'applied' });
    }
    expect(await stop({ sender: 'parent@khachhang.test', inReplyTo: named.header })).toEqual({ outcome: 'applied' });
  });

  it('stops the follow-up email alone: a mail of the follow-up source to the address is suppressed, a mail of any other source still goes', async () => {
    const mail = await seedMail(orgA, 'narrow@khachhang.test');
    const queue = (source: string) => worker.execute<{ status: string }>('test.queue_mail', { source, to: 'narrow@khachhang.test' }, { actor: SYSTEM, orgId: orgA }).then((r) => r.status);
    expect(await queue('meetings.followup')).toBe('queued');
    expect(await stop({ sender: 'narrow@khachhang.test', inReplyTo: mail.header })).toEqual({ outcome: 'applied' });
    expect(await queue('meetings.followup')).toBe('suppressed');
    expect(await queue('finance.invoice')).toBe('queued');
    expect(await queue('email.campaign')).toBe('queued');
  });
});
