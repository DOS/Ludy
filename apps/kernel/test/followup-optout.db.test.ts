// SPDX-License-Identifier: AGPL-3.0-only
// The opt-out of the follow-up email by reply on PostgreSQL 17 (#12178): `kernel.mail.reply_stop` puts a sender on the org's suppression list with the narrow scope `followup` only for a reply whose text is a stop word, that the
// receiving server vouched for, that is no auto-reply, and whose In-Reply-To (the direct parent) is a follow-up mail of THIS org that went out to that very address. Everything else suppresses nothing, a second reply adds
// nothing, a stop a person lifted is not made again by the same mail, only the follow-up email is stopped (an invoice still goes), the sender of the follow-up mail is told by a notification that opens the thread, and only the system may run it. The second half drives
// real MIME messages through the inbound worker (processInboundEmail) and the Authentication-Results it reads.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { createMailMessage, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { checkEmailSuppressionDirect } from '@ludy/mod-crm';
import { Runtime, defineCommand, inboundKey, newInboundBlobId, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { z } from 'zod';
import { processInboundEmail, type InboundProcessDeps } from '../src/inbound.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const DOMAIN = 'in.test';
const AUTHSERV = 'mx.in.test';
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const bytes = this.blobs.get(key);
    if (!bytes) throw new Error(`missing ${key}`);
    return bytes;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('the opt-out of the follow-up email by reply (#12178)', () => {
  const dbName = `ludy_test_followup_optout_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let worker: Runtime;
  let extract: ExtractClient;
  const store = new MemoryStore();
  let orgId = '';
  let otherOrgId = '';
  let conversationAddress = '';
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const SYSTEM = { type: 'system' as const, component: 'inbound.followup_stop' };
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  // A mail of the org that went to `to`, written the way the mail queue writes it: queued, then through the statuses the guard allows. By default a follow-up mail that was sent, sent by the owner.
  async function seedMail(org: string, to: string, over: { source?: string; status?: string; provider?: string; providerId?: string } = {}): Promise<{ id: string; header: string }> {
    const header = `<${randomUUID()}@ludy.test>`;
    const status = over.status ?? 'sent';
    const { rows } = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, message_id_header, status, created_by)
       VALUES ($1, 'transactional', $2, $3, 'meetings.followup', $4, ludy_kernel.mail_address_hash($4), $5, $6, $7) RETURNING id`,
      [org, over.source ?? 'meetings.followup', randomUUID(), to, header, status === 'suppressed' ? 'suppressed' : 'queued', users.owner],
    );
    const id = rows[0]!.id;
    const path: Record<string, string[]> = { queued: [], suppressed: [], failed: ['failed'], sending: ['sending'], sent: ['sending', 'sent'], delivered: ['sending', 'sent', 'delivered'], bounced: ['sending', 'sent', 'bounced'], complained: ['sending', 'sent', 'complained'] };
    for (const next of path[status] ?? []) {
      await sqlAdmin(
        `UPDATE ludy_kernel.mail_message SET status = $3, provider = CASE WHEN $3 = 'sent' THEN $4 ELSE provider END, provider_message_id = CASE WHEN $3 = 'sent' THEN $5 ELSE provider_message_id END,
                sent_at = CASE WHEN $3 = 'sent' THEN now() ELSE sent_at END WHERE org_id = $1 AND id = $2`,
        [org, id, next, over.provider ?? null, over.providerId ?? null],
      );
    }
    return { id, header };
  }
  const stop = (over: Record<string, unknown> = {}, org = orgId) =>
    worker.execute<{ outcome: string }>(
      'kernel.mail.reply_stop',
      { sender: 'khach@khachhang.test', inReplyTo: '<none@ludy.test>', replyMessageId: `<reply-${randomUUID()}@khachhang.test>`, text: 'STOP', verified: true, autoReply: false, ...over },
      { actor: SYSTEM, orgId: org },
    );
  const suppressions = (address: string, org = orgId) =>
    sqlAdmin<{ scope: string; reason: string; source_message_id: string | null; lifted_at: Date | null }>(
      'SELECT scope, reason, source_message_id, lifted_at FROM ludy_kernel.mail_suppression WHERE org_id = $1 AND to_hash = ludy_kernel.mail_address_hash($2) ORDER BY created_at',
      [org, address],
    ).then((r) => r.rows);
  // The notifications the stop leaves for the sender of the follow-up mail: the outcome and the thread to open, never an address or a word of the reply.
  const toldOf = (org = orgId) =>
    sqlAdmin<{ user_id: string; subject_type: string | null; subject_id: string | null; detail: Record<string, string> }>(
      "SELECT user_id, subject_type, subject_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'meetings.followup_stop' ORDER BY created_at, id",
      [org],
    ).then((r) => r.rows);

  // A raw message as a customer's mail server would deliver it.
  function raw(parts: { from: string; messageId: string; inReplyTo?: string; references?: string; body: string; auth?: 'pass' | 'none'; headers?: Record<string, string> }): Uint8Array {
    const domain = /@([a-z0-9.-]+)/i.exec(parts.from)?.[1] ?? 'khachhang.test';
    const lines = [
      `From: ${parts.from}`,
      `To: ${conversationAddress}`,
      'Subject: Re: Tóm tắt cuộc họp',
      `Message-ID: ${parts.messageId}`,
      `Date: ${new Date().toUTCString()}`,
      ...(parts.inReplyTo ? [`In-Reply-To: ${parts.inReplyTo}`] : []),
      ...(parts.references ? [`References: ${parts.references}`] : []),
      ...(parts.auth === 'none' ? [] : [`Authentication-Results: ${AUTHSERV}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`]),
      ...Object.entries(parts.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      parts.body,
    ];
    return new TextEncoder().encode(lines.join('\r\n'));
  }
  // The same message with a file the Inbox does not keep (a contact card): its body is the multipart's text part, the card is a base64 attachment.
  function rawWithCard(parts: { from: string; messageId: string; inReplyTo: string; body: string }): Uint8Array {
    const domain = /@([a-z0-9.-]+)/i.exec(parts.from)?.[1] ?? 'khachhang.test';
    const boundary = `b-${randomUUID()}`;
    const card = Buffer.from('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Khach Mau\r\nEND:VCARD\r\n').toString('base64');
    const lines = [
      `From: ${parts.from}`,
      `To: ${conversationAddress}`,
      'Subject: Re: Tóm tắt cuộc họp',
      `Message-ID: ${parts.messageId}`,
      `Date: ${new Date().toUTCString()}`,
      `In-Reply-To: ${parts.inReplyTo}`,
      `Authentication-Results: ${AUTHSERV}; dkim=pass header.d=${domain}; dmarc=pass header.from=${domain}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      parts.body,
      `--${boundary}`,
      'Content-Type: text/vcard; name="the-card.vcf"',
      'Content-Disposition: attachment; filename="the-card.vcf"',
      'Content-Transfer-Encoding: base64',
      '',
      card,
      `--${boundary}--`,
      '',
    ];
    return new TextEncoder().encode(lines.join('\r\n'));
  }
  async function deliver(message: Uint8Array, over: Partial<InboundProcessDeps> = {}) {
    const blobId = newInboundBlobId();
    await store.put(inboundKey(blobId), message);
    return processInboundEmail(
      { runtime: worker, store, domain: DOMAIN, extract, authservId: AUTHSERV, ...over },
      { blobId, sha256: sha256Hex(message), sizeBytes: message.byteLength, recipient: conversationAddress },
    );
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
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
    const registered = { commands: [...kernelCommands, queueMail], queries: [...kernelQueries({ inboundDomain: DOMAIN })] };
    runtime = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registered);
    extract = inProcessExtract();
    for (const key of ['owner', 'other']) {
      users[key] = await upsertIdentity(createDb(pool), { issuer: 'optout', subject: key, email: `${key}@optout.test`, name: null });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Tiên Phong')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('other'), 'Công ty Khác')).orgId;
    await runtime.execute('kernel.conversation.address_issue', {}, { actor: asUser('owner'), orgId });
    const org = await runtime.query<{ conversationAddress?: string | null }>('kernel.org.get', {}, { actor: asUser('owner'), orgId });
    conversationAddress = org.conversationAddress as string;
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

  it('suppresses the sender of a stop reply that names the follow-up mail it answers, once, with the narrow scope, pointing at that mail', async () => {
    const mail = await seedMail(orgId, 'khach@khachhang.test');
    // The words are read case-folded, whatever the polite words around them, the header in any case, and the sender's address in any case.
    expect(await stop({ inReplyTo: mail.header.toUpperCase(), text: 'Xin DỪNG gửi thư nhé ạ', sender: 'Khach@KhachHang.test' })).toEqual({ outcome: 'applied' });
    const rows = await suppressions('khach@khachhang.test');
    expect(rows).toEqual([{ scope: 'followup', reason: 'manual', source_message_id: mail.id, lifted_at: null }]);
    // A second reply, or the same one redelivered, adds nothing.
    expect(await stop({ inReplyTo: mail.header, text: 'STOP' })).toEqual({ outcome: 'already' });
    expect(await suppressions('khach@khachhang.test')).toHaveLength(1);
    // The audit row holds ids only, never the address or the words.
    const audit = await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.mail.reply_stop' ORDER BY occurred_at", [orgId]);
    expect(audit.rows.length).toBeGreaterThan(0);
    expect(audit.rows[0]?.detail).toMatchObject({ message_id: mail.id, outcome: 'applied' });
    expect(JSON.stringify(audit.rows)).not.toContain('khachhang.test');
    expect(JSON.stringify(audit.rows)).not.toContain('STOP');
  });

  it('reads the SES form of the Message-ID the mailer rewrote', async () => {
    const mail = await seedMail(orgId, 'ses@khachhang.test', { provider: 'ses', providerId: '0102abcdef-0000-1111-2222-333344445555-000000' });
    expect(await stop({ sender: 'ses@khachhang.test', inReplyTo: `<${['0102abcdef-0000-1111-2222-333344445555-000000', 'eu-west-1.amazonses.com'].join('@')}>`, text: 'unsubscribe' })).toEqual({ outcome: 'applied' });
    expect((await suppressions('ses@khachhang.test'))[0]?.source_message_id).toBe(mail.id);
  });

  it('suppresses nothing for a reply that is no stop, however it mentions stopping, or whose stop is not the whole message', async () => {
    const mail = await seedMail(orgId, 'honest@khachhang.test');
    const texts = [
      'Cảm ơn bạn', 'không dừng được', 'đừng dừng lại', "please don't stop", 'stop by tomorrow', 'Chào bạn,\nDừng', 'OK\n\nOn Mon, 5 Jan 2026 at 09:00, A wrote:\n> STOP', 'OK\n> Reply to this email to stop receiving follow-up emails.', 'Dừng lại', '',
      // a question, a line that goes on, and the wordings that have a meeting meaning
      'Dừng?', 'Stop?', 'opt out?', 'Dừng\nlại dự án nhé', 'Stop\nthe project now', 'Stop\n\nthe project now', 'Hủy đăng ký', 'huy dang ky', 'Remove me',
    ];
    for (const text of texts) {
      expect(await stop({ sender: 'honest@khachhang.test', inReplyTo: mail.header, text }), JSON.stringify(text)).toEqual({ outcome: 'not_stop' });
    }
    expect(await suppressions('honest@khachhang.test')).toEqual([]);
    // A stop followed by a blank line and a closing is a stop.
    expect(await stop({ sender: 'honest@khachhang.test', inReplyTo: mail.header, text: 'Stop\n\nThanks, An' })).toEqual({ outcome: 'applied' });
  });

  it('answers only for the direct parent: a stop that names the follow-up mail only further up the thread suppresses nothing', async () => {
    const mail = await seedMail(orgId, 'parent@khachhang.test');
    // The Inbox keeps the whole chain, but only the In-Reply-To is the mail the person answered: a reply to something else in the thread is not an answer to this one.
    expect(await stop({ sender: 'parent@khachhang.test', inReplyTo: '<not-the-followup@khachhang.test>' })).toEqual({ outcome: 'no_mail' });
    expect(await suppressions('parent@khachhang.test')).toEqual([]);
    expect(await stop({ sender: 'parent@khachhang.test', inReplyTo: mail.header })).toEqual({ outcome: 'applied' });
  });

  it('suppresses nothing for a stop the receiving server did not vouch for, or that is an auto-reply, and flags the thread of the first', async () => {
    const mail = await seedMail(orgId, 'auth@khachhang.test');
    expect(await stop({ sender: 'auth@khachhang.test', inReplyTo: mail.header, verified: false })).toEqual({ outcome: 'unverified' });
    expect(await stop({ sender: 'auth@khachhang.test', inReplyTo: mail.header, autoReply: true })).toEqual({ outcome: 'auto_reply' });
    expect(await suppressions('auth@khachhang.test')).toEqual([]);
  });

  it('suppresses nothing for a stop from another address than the one the mail went to, or that names no mail of the org', async () => {
    const mail = await seedMail(orgId, 'owner-of-mail@khachhang.test');
    // Someone else who learned the Message-ID (a forward, a copy) cannot stop the recipient's mail.
    expect(await stop({ sender: 'someone-else@khachhang.test', inReplyTo: mail.header })).toEqual({ outcome: 'no_mail' });
    expect(await stop({ sender: 'owner-of-mail@khachhang.test', inReplyTo: '<khong-co@ludy.test>' })).toEqual({ outcome: 'no_mail' });
    expect(await suppressions('owner-of-mail@khachhang.test')).toEqual([]);
    expect(await suppressions('someone-else@khachhang.test')).toEqual([]);
  });

  it('answers only for a mail of the follow-up source that went out, in the same org', async () => {
    const other = await seedMail(orgId, 'other-source@khachhang.test', { source: 'kernel.conversation.reply' });
    expect(await stop({ sender: 'other-source@khachhang.test', inReplyTo: other.header })).toEqual({ outcome: 'no_mail' });
    for (const status of ['queued', 'sending', 'bounced', 'failed', 'suppressed']) {
      const address = `${status}@khachhang.test`;
      const mail = await seedMail(orgId, address, { status });
      expect(await stop({ sender: address, inReplyTo: mail.header }), status).toEqual({ outcome: 'no_mail' });
      expect(await suppressions(address), status).toEqual([]);
    }
    // A mail of another org with the same address and Message-ID stops nothing here, and a stop in this org does not reach the other.
    const theirs = await seedMail(otherOrgId, 'cross@khachhang.test');
    expect(await stop({ sender: 'cross@khachhang.test', inReplyTo: theirs.header }, orgId)).toEqual({ outcome: 'no_mail' });
    expect(await suppressions('cross@khachhang.test', orgId)).toEqual([]);
    expect(await stop({ sender: 'cross@khachhang.test', inReplyTo: theirs.header }, otherOrgId)).toEqual({ outcome: 'applied' });
    expect(await suppressions('cross@khachhang.test', orgId)).toEqual([]);
    expect(await suppressions('cross@khachhang.test', otherOrgId)).toHaveLength(1);
  });

  it('answers a stop to a follow-up mail the recipient reported as spam (complained): the mail reached them, and later follow-ups to them stop', async () => {
    const mail = await seedMail(orgId, 'spam-then-stop@khachhang.test', { status: 'complained' });
    expect(await stop({ sender: 'spam-then-stop@khachhang.test', inReplyTo: mail.header })).toEqual({ outcome: 'applied' });
    expect(await suppressions('spam-then-stop@khachhang.test')).toEqual([{ scope: 'followup', reason: 'manual', source_message_id: mail.id, lifted_at: null }]);
  });

  it('is run by the system only, and rejects an input with an extra key', async () => {
    const mail = await seedMail(orgId, 'user@khachhang.test');
    const input = { sender: 'user@khachhang.test', inReplyTo: mail.header, replyMessageId: '<r@khachhang.test>', text: 'STOP', verified: true, autoReply: false };
    expect(await refuses(runtime.execute('kernel.mail.reply_stop', input, { actor: asUser('owner'), orgId }))).not.toBeNull();
    expect(await refuses(worker.execute('kernel.mail.reply_stop', { ...input, scope: 'all' }, { actor: SYSTEM, orgId }))).not.toBeNull();
    expect(await suppressions('user@khachhang.test')).toEqual([]);
  });

  it('stops the follow-up email alone: a follow-up to the address is suppressed, a mail of another source still goes, and a mail made later is judged the same way', async () => {
    const mail = await seedMail(orgId, 'narrow@khachhang.test');
    expect(await stop({ sender: 'narrow@khachhang.test', inReplyTo: mail.header })).toEqual({ outcome: 'applied' });
    const queue = (source: string) => worker.execute<{ status: string }>('test.queue_mail', { source, to: 'narrow@khachhang.test' }, { actor: SYSTEM, orgId }).then((r) => r.status);
    // What the queue does with it is the kernel's own rule (isSuppressed with the mail's source): the follow-up source is held back, any other is not.
    expect(await queue('meetings.followup')).toBe('suppressed');
    expect(await queue('finance.invoice')).toBe('queued');
    // The same address is on no list for the Email module's marketing consent rules: the row says `manual`, never an opt-out of everything.
    expect((await suppressions('narrow@khachhang.test'))[0]).toMatchObject({ scope: 'followup', reason: 'manual' });
  });

  it('keeps a lifted stop lifted: the same mail does not make it again, a new stop reply to a newer mail does', async () => {
    const mail = await seedMail(orgId, 'lifted@khachhang.test');
    expect(await stop({ sender: 'lifted@khachhang.test', inReplyTo: mail.header })).toEqual({ outcome: 'applied' });
    // An owner lifts it (written here as the lift command writes it).
    await sqlAdmin("UPDATE ludy_kernel.mail_suppression SET lifted_at = now(), lifted_by = $2, lift_reason = 'Khách xin gửi lại' WHERE org_id = $1 AND to_hash = ludy_kernel.mail_address_hash('lifted@khachhang.test') AND lifted_at IS NULL", [orgId, users.owner]);
    expect((await suppressions('lifted@khachhang.test'))[0]?.lifted_at).not.toBeNull();
    // The same mail answered again, or the reply redelivered: nothing new.
    expect(await stop({ sender: 'lifted@khachhang.test', inReplyTo: mail.header })).toEqual({ outcome: 'already' });
    expect((await suppressions('lifted@khachhang.test')).filter((r) => r.lifted_at === null)).toHaveLength(0);
    // A newer follow-up mail answered with a stop is a new request.
    const newer = await seedMail(orgId, 'lifted@khachhang.test');
    expect(await stop({ sender: 'lifted@khachhang.test', inReplyTo: newer.header })).toEqual({ outcome: 'applied' });
    expect((await suppressions('lifted@khachhang.test')).filter((r) => r.lifted_at === null)).toHaveLength(1);
  });

  it('lets an owner lift a followup stop, and the quote preflight and the kernel send path judge it by its scope', async () => {
    const mail = await seedMail(orgId, 'lift-scope@khachhang.test');
    expect(await stop({ sender: 'lift-scope@khachhang.test', inReplyTo: mail.header })).toEqual({ outcome: 'applied' });
    // The quote preflight (a typed address): a `followup` row is no bar, while a `marketing` row on another address is.
    const adminPool = createPool({ connectionString: adminUrl, max: 1 });
    try {
      const preflight = (address: string) => createDb(adminPool).transaction().execute((trx) => checkEmailSuppressionDirect({ trx, orgId }, address));
      expect(await preflight('lift-scope@khachhang.test')).toBeNull();
      await sqlAdmin("INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('quote-block@khachhang.test'), 'marketing', 'manual')", [orgId]);
      expect(await preflight('quote-block@khachhang.test')).toMatchObject({ scope: 'marketing' });
    } finally {
      await adminPool.end();
    }
    // An owner lifts the followup row (the lift takes the scope), and mail of the follow-up source goes to the address again.
    await runtime.execute('kernel.mail.suppression.lift', { email: 'lift-scope@khachhang.test', scope: 'followup', reason: 'Khách xin nhận lại' }, { actor: asUser('owner'), orgId });
    expect((await suppressions('lift-scope@khachhang.test'))[0]?.lifted_at).not.toBeNull();
    expect(await worker.execute<{ status: string }>('test.queue_mail', { source: 'meetings.followup', to: 'lift-scope@khachhang.test' }, { actor: SYSTEM, orgId }).then((r) => r.status)).toBe('queued');
  });

  it('tells nobody when the reply\'s Message-ID belongs to a message of another sender (the thread is found by the Message-ID and its sender)', async () => {
    const victim = await seedMail(orgId, 'nan-nhan@mau.test');
    const forgedId = `<forged-${randomUUID()}@mau.test>`;
    // A message from another address with that Message-ID is in the Inbox; a stop that names its id but comes from the recipient opens no thread of that message.
    expect(await deliver(raw({ from: 'Khác <ke-gia@mau.test>', messageId: forgedId, body: 'Xin chào' }))).toMatchObject({ conversation: 'stored' });
    const before = (await toldOf()).length;
    expect(await stop({ sender: 'nan-nhan@mau.test', inReplyTo: victim.header, replyMessageId: forgedId })).toEqual({ outcome: 'applied' });
    expect((await toldOf()).length).toBe(before);
  });

  describe('through the inbound worker, with real mail', () => {
    it('applies a verified stop to the direct parent, tells the sender of the follow-up mail with a notification that opens the thread, and counts a redelivery as a duplicate that changes nothing', async () => {
      const mail = await seedMail(orgId, 'khach@mau.test');
      const messageId = `<e2e-${randomUUID()}@mau.test>`;
      const message = raw({ from: 'Khách Mẫu <khach@mau.test>', messageId, inReplyTo: mail.header, body: 'Dừng' });
      expect(await deliver(message)).toMatchObject({ conversation: 'stored', followupStop: 'applied' });
      expect(await suppressions('khach@mau.test')).toEqual([{ scope: 'followup', reason: 'manual', source_message_id: mail.id, lifted_at: null }]);
      const told = await toldOf();
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ user_id: users.owner, subject_type: 'kernel.conversation', detail: { outcome: 'applied' } });
      const thread = await sqlAdmin<{ conversation_id: string }>('SELECT conversation_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [orgId, messageId]);
      expect(told[0]?.subject_id).toBe(thread.rows[0]?.conversation_id);
      expect(JSON.stringify(told)).not.toContain('mau.test');
      expect(JSON.stringify(told)).not.toContain('Dừng');
      // The same message delivered again is a duplicate: the stop is idempotent, and the sender is told once.
      expect(await deliver(message)).toMatchObject({ conversation: 'duplicate', followupStop: 'already' });
      expect(await toldOf()).toHaveLength(1);
    });

    it('applies a stop whose reply carries a file the Inbox does not keep: the note about the file is the system\'s, not more words of the customer (#12239)', async () => {
      const mail = await seedMail(orgId, 'the-vcard@mau.test');
      const messageId = `<e2e-${randomUUID()}@mau.test>`;
      const result = await deliver(rawWithCard({ from: 'Khách Mẫu <the-vcard@mau.test>', messageId, inReplyTo: mail.header, body: 'STOP' }));
      expect(result).toMatchObject({ conversation: 'stored', followupStop: 'applied' });
      expect(await suppressions('the-vcard@mau.test')).toEqual([{ scope: 'followup', reason: 'manual', source_message_id: mail.id, lifted_at: null }]);
      // The Inbox still shows the note after the words, as it always did.
      const stored = await sqlAdmin<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [orgId, messageId]);
      expect(stored.rows[0]?.body).toContain('Tệp đính kèm');
    });

    it('still applies nothing when the customer wrote more than the stop word, or wrote nothing and only sent a file', async () => {
      const mail = await seedMail(orgId, 'the-vcard-more@mau.test');
      const more = await deliver(rawWithCard({ from: 'Khách Mẫu <the-vcard-more@mau.test>', messageId: `<e2e-${randomUUID()}@mau.test>`, inReplyTo: mail.header, body: 'Dừng\r\nVà gửi cho tôi hóa đơn tháng trước nhé' }));
      expect(more).toMatchObject({ conversation: 'stored' });
      expect(more).not.toHaveProperty('followupStop');
      const none = await deliver(rawWithCard({ from: 'Khách Mẫu <the-vcard-more@mau.test>', messageId: `<e2e-${randomUUID()}@mau.test>`, inReplyTo: mail.header, body: '' }));
      expect(none).not.toHaveProperty('followupStop');
      expect(await suppressions('the-vcard-more@mau.test')).toEqual([]);
    });

    it('applies nothing for a reply whose Authentication-Results the deployment cannot confirm, and tells the sender of the follow-up mail so', async () => {
      const mail = await seedMail(orgId, 'chua-xac-minh@mau.test');
      const before = (await toldOf()).length;
      expect(await deliver(raw({ from: 'Ai Đó <chua-xac-minh@mau.test>', messageId: `<e2e-${randomUUID()}@mau.test>`, inReplyTo: mail.header, body: 'STOP', auth: 'none' }))).toMatchObject({ conversation: 'stored', followupStop: 'unverified' });
      expect(await suppressions('chua-xac-minh@mau.test')).toEqual([]);
      const told = await toldOf();
      expect(told.length).toBe(before + 1);
      expect(told.at(-1)).toMatchObject({ user_id: users.owner, subject_type: 'kernel.conversation', detail: { outcome: 'unverified' } });
      // Another server's pass is no pass either.
      expect(await deliver(raw({ from: 'Ai Đó <chua-xac-minh@mau.test>', messageId: `<e2e-${randomUUID()}@mau.test>`, inReplyTo: mail.header, body: 'STOP', headers: { 'Authentication-Results': 'mx.evil.test; dkim=pass header.d=mau.test' }, auth: 'none' }))).toMatchObject({ followupStop: 'unverified' });
      expect(await suppressions('chua-xac-minh@mau.test')).toEqual([]);
    });

    it('reads only the In-Reply-To: a stop whose References name the follow-up mail but whose parent is another mail applies nothing', async () => {
      const mail = await seedMail(orgId, 'tham-chieu@mau.test');
      const reply = await deliver(raw({ from: 'Khách <tham-chieu@mau.test>', messageId: `<e2e-${randomUUID()}@mau.test>`, inReplyTo: `<khac-${randomUUID()}@mau.test>`, references: `${mail.header} <khac@mau.test>`, body: 'STOP' }));
      expect(reply).toMatchObject({ conversation: 'stored', followupStop: 'no_mail' });
      expect(await suppressions('tham-chieu@mau.test')).toEqual([]);
    });

    it('costs no stop for a question, for a stop that is only a line of a longer message, or for a mail that is not a reply', async () => {
      const mail = await seedMail(orgId, 'cau-hoi@mau.test');
      for (const body of ['Dừng?', 'Stop\r\nthe project now', 'Chào bạn,\r\nDừng']) {
        const result = await deliver(raw({ from: 'Khách <cau-hoi@mau.test>', messageId: `<e2e-${randomUUID()}@mau.test>`, inReplyTo: mail.header, body }));
        expect(result, JSON.stringify(body)).toMatchObject({ conversation: 'stored' });
        expect((result as { followupStop?: string }).followupStop, JSON.stringify(body)).toBeUndefined();
      }
      const noReply = await deliver(raw({ from: 'Khách <cau-hoi@mau.test>', messageId: `<e2e-${randomUUID()}@mau.test>`, body: 'STOP' }));
      expect((noReply as { followupStop?: string }).followupStop).toBeUndefined();
      expect(await suppressions('cau-hoi@mau.test')).toEqual([]);
    });

    it('does not try the stop for a mail the Inbox ignores (an auto-reply sent by a robot, or from the org\'s own domain) and never loses a reply when the command fails', async () => {
      const mail = await seedMail(orgId, 'tu-dong@mau.test');
      const auto = await deliver(raw({ from: 'Hệ thống <tu-dong@mau.test>', messageId: `<e2e-${randomUUID()}@mau.test>`, inReplyTo: mail.header, body: 'STOP', headers: { 'Auto-Submitted': 'auto-replied' } }));
      expect(auto).toMatchObject({ conversation: 'ignored' });
      expect((auto as { followupStop?: string }).followupStop).toBeUndefined();
      expect(await suppressions('tu-dong@mau.test')).toEqual([]);
      const own = await deliver(raw({ from: `Nội bộ <noi-bo@${DOMAIN}>`, messageId: `<e2e-${randomUUID()}@mau.test>`, inReplyTo: mail.header, body: 'STOP' }));
      expect(own).toMatchObject({ conversation: 'ignored' });
      // A command that throws is swallowed: the reply is stored, the answer says it failed, and the job does not fail (so it is not retried).
      const failing = new Proxy(worker, { get: (target, key) => (key === 'execute' ? async (name: string, ...rest: unknown[]) => (name === 'kernel.mail.reply_stop' ? Promise.reject(new Error('boom')) : (target.execute as (n: string, ...r: unknown[]) => Promise<unknown>).call(target, name, ...rest)) : typeof target[key as keyof Runtime] === 'function' ? (target[key as keyof Runtime] as (...a: unknown[]) => unknown).bind(target) : target[key as keyof Runtime]) }) as Runtime;
      const ok = await seedMail(orgId, 'loi@mau.test');
      expect(await deliver(raw({ from: 'Khách <loi@mau.test>', messageId: `<e2e-${randomUUID()}@mau.test>`, inReplyTo: ok.header, body: 'STOP' }), { runtime: failing })).toMatchObject({ conversation: 'stored', followupStop: 'failed' });
      expect(await suppressions('loi@mau.test')).toEqual([]);
    });
  });
});
