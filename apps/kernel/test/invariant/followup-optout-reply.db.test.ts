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
import { applyFollowupStop, conversationEventOf, type InboundProcessDeps } from '../../src/inbound.ts';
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
  async function seedMail(org: string, to: string, over: { source?: string; status?: string; provider?: string; providerId?: string } = {}): Promise<{ id: string; header: string }> {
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
      await sqlAdmin(
        'UPDATE ludy_kernel.mail_message SET status = $3, provider = CASE WHEN $3 = \'sent\' THEN $4 ELSE provider END, provider_message_id = CASE WHEN $3 = \'sent\' THEN $5 ELSE provider_message_id END, sent_at = CASE WHEN $3 = \'sent\' THEN now() ELSE sent_at END WHERE org_id = $1 AND id = $2',
        [org, id, next, over.provider ?? null, over.providerId ?? null],
      );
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
  // (#12178 review, LOW) The Message-ID of the mail we sent is rewritten by the mailer: with SES a reply names the provider id in an angle-bracket id at the SES host, and the stop is matched to the mail through the provider's id. Must-read first, then the ids that must not match.
  describe('the SES form of the Message-ID the mailer rewrote', () => {
    const PROVIDER_ID = '0102abcdef-aaaa-1111-2222-333344445555-000000';
    const ses = (id: string, host = 'email.amazonses.com') => `<${id}@${host}>`;

    it('applies for the SES form of the provider id of a follow-up mail that went out to the address, in the usual hosts, and for the plain Message-ID as a control', async () => {
      const mail = await seedMail(orgA, 'ses-read@khachhang.test', { provider: 'ses', providerId: PROVIDER_ID });
      expect(await stop({ sender: 'ses-read@khachhang.test', inReplyTo: ses(PROVIDER_ID) })).toEqual({ outcome: 'applied' });
      expect(await suppressions('ses-read@khachhang.test')).toEqual([{ scope: 'followup', source_message_id: mail.id, lifted_at: null }]);
      const regional = await seedMail(orgA, 'ses-region@khachhang.test', { provider: 'ses', providerId: `${PROVIDER_ID}-r` });
      expect(await stop({ sender: 'ses-region@khachhang.test', inReplyTo: ses(`${PROVIDER_ID}-r`, 'eu-west-1.amazonses.com') })).toEqual({ outcome: 'applied' });
      const plain = await seedMail(orgA, 'ses-plain@khachhang.test', { provider: 'ses', providerId: `${PROVIDER_ID}-p` });
      expect(await stop({ sender: 'ses-plain@khachhang.test', inReplyTo: plain.header })).toEqual({ outcome: 'applied' });
      expect((await suppressions('ses-region@khachhang.test'))[0]?.source_message_id).toBe(regional.id);
    });

    it('applies nothing for the same SES form with the provider id of another org, of another recipient, of another source, of a mail that bounced, or of another provider', async () => {
      // Org B owns the provider id: a stop in org A with it finds nothing, and nothing is written in A.
      await seedMail(orgB, 'ses-cross@khachhang.test', { provider: 'ses', providerId: `${PROVIDER_ID}-b` });
      expect(await stop({ sender: 'ses-cross@khachhang.test', inReplyTo: ses(`${PROVIDER_ID}-b`) }, orgA)).toEqual({ outcome: 'no_mail' });
      expect(await suppressions('ses-cross@khachhang.test', orgA)).toEqual([]);
      // Another recipient's provider id, named by a reply from the address of the sender.
      await seedMail(orgA, 'someone-else@khachhang.test', { provider: 'ses', providerId: `${PROVIDER_ID}-o` });
      expect(await stop({ sender: 'ses-sender@khachhang.test', inReplyTo: ses(`${PROVIDER_ID}-o`) })).toEqual({ outcome: 'no_mail' });
      expect(await suppressions('ses-sender@khachhang.test')).toEqual([]);
      expect(await suppressions('someone-else@khachhang.test')).toEqual([]);
      // A mail of another source, one that bounced, and one sent through another provider.
      await seedMail(orgA, 'ses-drop@khachhang.test', { source: 'kernel.conversation.reply', provider: 'ses', providerId: `${PROVIDER_ID}-s` });
      // A mail that was sent and then bounced: its provider id is stored (it went through `sent`), so only the status filter keeps it out.
      await seedMail(orgA, 'ses-drop@khachhang.test', { status: 'bounced', provider: 'ses', providerId: `${PROVIDER_ID}-b2` });
      await seedMail(orgA, 'ses-drop@khachhang.test', { provider: 'smtp', providerId: `${PROVIDER_ID}-m` });
      for (const id of ['s', 'b2', 'm']) expect(await stop({ sender: 'ses-drop@khachhang.test', inReplyTo: ses(`${PROVIDER_ID}-${id}`) }), id).toEqual({ outcome: 'no_mail' });
      expect(await suppressions('ses-drop@khachhang.test')).toEqual([]);
    });

    it('does not read an id written for another host as the SES form', async () => {
      await seedMail(orgA, 'ses-host@khachhang.test', { provider: 'ses', providerId: `${PROVIDER_ID}-h` });
      for (const host of ['amazonses.com.evil.test', 'evil-amazonses.com', 'email.amazonses.com.evil.test', 'ses.example.test']) {
        expect(await stop({ sender: 'ses-host@khachhang.test', inReplyTo: ses(`${PROVIDER_ID}-h`, host) }), host).toEqual({ outcome: 'no_mail' });
      }
      expect(await suppressions('ses-host@khachhang.test')).toEqual([]);
    });
  });

  // (#12178 review, LOW) The direct-parent rule: a reply is matched to the follow-up mail named by its In-Reply-To and by nothing else. Naming the follow-up only in References, or in no header, or naming an older mail of another source as the parent, applies nothing.
  describe('the direct parent, never References', () => {
    // The ConversationEvent of a mail whose References name the follow-up and whose In-Reply-To is what the test says.
    const replyOf = (parent: string, over: { inReplyTo: string | null; text?: string; attachments?: Array<{ filename: string | null; content: string }> }) => {
      const made = conversationEventOf(
        {
          from: 'khach-ref@khachhang.test', fromName: null, subject: 'Re: Tóm tắt', messageId: `<ref-${randomUUID()}@khachhang.test>`, inReplyTo: over.inReplyTo, references: [parent], text: over.text ?? 'STOP', attachments: over.attachments ?? [],
          deliveredTo: null, to: [], sentAt: null, automated: false, authResults: ['mx.optout.test; dmarc=pass header.from=khachhang.test'],
        } as unknown as Parameters<typeof conversationEventOf>[0],
        'ab', 'in.test', new Date(), 'mx.optout.test',
      );
      if (!('event' in made)) throw new Error(`no event: ${made.ignored}`);
      return made;
    };
    const recording = () => {
      const calls: string[] = [];
      const deps = { runtime: { execute: async (name: string) => (calls.push(name), { outcome: 'applied' }) } } as unknown as InboundProcessDeps;
      return { calls, deps };
    };

    it('asks the kernel for nothing when the follow-up is named only in References: no In-Reply-To, an empty one, or a blank one', async () => {
      const mail = await seedMail(orgA, 'khach-ref@khachhang.test');
      for (const inReplyTo of [null, '', '   ']) {
        const made = replyOf(mail.header, { inReplyTo });
        const r = recording();
        expect(await applyFollowupStop(r.deps, orgA, made.event, inReplyTo, made.written), JSON.stringify(inReplyTo)).toBeNull();
        expect(r.calls).toEqual([]);
      }
      expect(await suppressions('khach-ref@khachhang.test')).toEqual([]);
    });

    it('applies nothing in the kernel when In-Reply-To names an older mail of another source and only References name the follow-up, and applies for the follow-up as the parent', async () => {
      const followup = await seedMail(orgA, 'khach-ref@khachhang.test');
      const older = await seedMail(orgA, 'khach-ref@khachhang.test', { source: 'kernel.conversation.reply' });
      const made = replyOf(followup.header, { inReplyTo: older.header });
      expect(await applyFollowupStop({ runtime: worker } as unknown as InboundProcessDeps, orgA, made.event, older.header, made.written)).toBe('no_mail');
      expect(await suppressions('khach-ref@khachhang.test')).toEqual([]);
      const direct = replyOf(followup.header, { inReplyTo: followup.header });
      expect(await applyFollowupStop({ runtime: worker } as unknown as InboundProcessDeps, orgA, direct.event, followup.header, direct.written)).toBe('applied');
      expect(await suppressions('khach-ref@khachhang.test')).toHaveLength(1);
    });
  });

  // (#12239, review of #12246) The worker reads what the customer wrote, not the Inbox text with the note about a file it did not keep: STOP plus a dropped file stops; STOP plus a sentence plus a dropped file does not.
  describe('a stop reply that carries a file the Inbox does not keep', () => {
    const CARD = [{ filename: 'the-card.vcf', content: Buffer.from('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Khach Mau\r\nEND:VCARD\r\n').toString('base64') }];
    const worked = (sender: string, parent: string, text: string) => {
      const made = conversationEventOf(
        {
          from: sender, fromName: null, subject: 'Re: Tóm tắt', messageId: `<card-${randomUUID()}@khachhang.test>`, inReplyTo: parent, references: [parent], text, attachments: CARD,
          deliveredTo: null, to: [], sentAt: null, automated: false, authResults: ['mx.optout.test; dmarc=pass header.from=khachhang.test'],
        } as unknown as Parameters<typeof conversationEventOf>[0],
        'ab', 'in.test', new Date(), 'mx.optout.test',
      );
      if (!('event' in made)) throw new Error(`no event: ${made.ignored}`);
      return made;
    };

    it('applies for STOP plus a dropped file (the Inbox text holds the note, the customer\'s words do not) and for nothing when the customer wrote more or nothing', async () => {
      const mail = await seedMail(orgA, 'card@khachhang.test');
      const deps = { runtime: worker } as unknown as InboundProcessDeps;
      const stopOnly = worked('card@khachhang.test', mail.header, 'STOP');
      expect(stopOnly.event.text).toContain('Tệp đính kèm');
      expect(await applyFollowupStop(deps, orgA, stopOnly.event, mail.header, stopOnly.written)).toBe('applied');
      expect(await suppressions('card@khachhang.test')).toHaveLength(1);
      const more = await seedMail(orgA, 'card-more@khachhang.test');
      const sentence = worked('card-more@khachhang.test', more.header, 'Dừng\nVà gửi cho tôi hóa đơn tháng trước nhé');
      expect(await applyFollowupStop(deps, orgA, sentence.event, more.header, sentence.written)).toBeNull();
      const none = worked('card-more@khachhang.test', more.header, '');
      expect(await applyFollowupStop(deps, orgA, none.event, more.header, none.written)).toBeNull();
      expect(await suppressions('card-more@khachhang.test')).toEqual([]);
    });
  });
});
