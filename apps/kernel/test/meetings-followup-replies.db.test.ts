// SPDX-License-Identifier: AGPL-3.0-only
// Who answered a meeting's follow-up mail (Meetings #6102, step 1 of proposal 4 on #932) on PostgreSQL 17, driven by real MIME messages through the real inbound parser:
// - a recipient whose verified reply names our Message-ID is listed with the day the platform received it and the Inbox thread to open;
// - the same reply through Amazon SES, which rewrites the Message-ID to the provider's id on its own host, is matched by the provider's id;
// - a reply the receiving server did not vouch for is counted and never listed or linked; a reply from another address, a reply that names no mail of this meeting and a mail of another meeting match nothing;
// - only the meeting's recorder reads it, the audit row names the meeting and no address or text, and no reply text is ever selected.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FollowupReplies } from '@ludy/kernel-contract';
import { Runtime, inboundKey, newInboundBlobId, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { followupRepliesQuery, meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { processInboundEmail } from '../src/inbound.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const DOMAIN = 'in.test';
const AUTHSERV = 'mx.in.test';
const suite = ADMIN ? describe : describe.skip;
// Text no audit row may hold.
const REPLY_TEXT = 'Tôi đồng ý báo giá số 0912345678 của anh';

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

interface MailParts {
  from: string;
  to: string;
  inReplyTo?: string;
  references?: string;
  // 'pass' (the default): the receiving server vouches for the sender; 'none': no Authentication-Results header.
  auth?: 'pass' | 'none';
  body?: string;
}
const domainOf = (from: string) => /@([a-z0-9.-]+)/i.exec(from)?.[1] ?? 'mau.test';
function raw(parts: MailParts): Uint8Array {
  const lines = [
    `From: Khách Mẫu <${parts.from}>`,
    `To: ${parts.to}`,
    'Subject: Re: Tóm tắt cuộc họp',
    `Message-ID: <${randomUUID()}@mau.test>`,
    `Date: ${new Date().toUTCString()}`,
    ...(parts.inReplyTo ? [`In-Reply-To: ${parts.inReplyTo}`] : []),
    ...(parts.references ? [`References: ${parts.references}`] : []),
    ...(parts.auth === 'none' ? [] : [`Authentication-Results: ${AUTHSERV}; dkim=pass header.d=${domainOf(parts.from)}; dmarc=pass header.from=${domainOf(parts.from)}`]),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    parts.body ?? REPLY_TEXT,
  ];
  return new TextEncoder().encode(lines.join('\r\n'));
}

suite('who answered a meeting follow-up on PostgreSQL (#6102)', () => {
  const dbName = `ludy_test_followup_replies_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let inboxAddress = '';
  let runtime: Runtime;
  let worker: Runtime;
  // The same query with a cap of three messages, to show that the references filter (not the cap) decides which messages are read.
  let capped: Runtime;
  let extract: ExtractClient;
  const store = new MemoryStore();
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const sql = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<R>(text, params)).rows);
  const replies = (who: string, meetingId: string) => runtime.query<FollowupReplies>('meetings.followup.replies', { meetingId }, { actor: asUser(who), orgId });

  async function seedMeeting(recorder = 'recorder'): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp khách', 'vi', now(), now() + interval '30 minutes', 1800, $3, 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, id, users[recorder]],
    );
    return id;
  }
  // A follow-up mail that went out: the guard allows only the queue's own steps (queued, sending, sent) and a sent mail carries its send time.
  async function seedSentMail(meetingId: string, to: string, opts: { providerId?: string; messageId?: string; provider?: string } = {}): Promise<{ messageId: string; providerId: string }> {
    const messageId = opts.messageId ?? `<fu-${randomUUID()}@ludy.test>`;
    const providerId = opts.providerId ?? `ses-${randomUUID().replaceAll('-', '')}`;
    const id = (await sql<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
       VALUES ($1, 'transactional', 'meetings.followup', $2, 'meetings.followup', $3, repeat('c', 64), 'Tóm tắt', '{}'::jsonb, $4, 'queued') RETURNING id`,
      [orgId, meetingId, to, messageId],
    ))[0]!.id;
    await sql("UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND id = $2", [orgId, id]);
    await sql("UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now(), provider = $4, provider_message_id = $3 WHERE org_id = $1 AND id = $2", [orgId, id, providerId, opts.provider ?? 'ses']);
    return { messageId, providerId };
  }
  async function deliver(message: Uint8Array) {
    const blobId = newInboundBlobId();
    await store.put(inboundKey(blobId), message);
    return processInboundEmail({ runtime: worker, store, domain: DOMAIN, extract, authservId: AUTHSERV }, { blobId, sha256: sha256Hex(message), sizeBytes: message.byteLength, recipient: inboxAddress });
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
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    pools.push(appPool, workerPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: DOMAIN }), ...meetingsQueries] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
    capped = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: DOMAIN }), followupRepliesQuery(3)] });
    extract = inProcessExtract();
    for (const key of ['owner', 'recorder', 'other', 'plain']) {
      users[key] = await upsertIdentity(createDb(appPool), { issuer: 'followup-replies', subject: key, email: `${key}@followup-replies.test`, name: null });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Trả lời')).orgId;
    await sql("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')", [orgId, users.recorder, users.other, users.plain]);
    await runtime.execute('kernel.conversation.address_issue', {}, { actor: asUser('owner'), orgId });
    const detail = await runtime.query<{ conversationAddress?: string | null }>('kernel.org.get', {}, { actor: asUser('owner'), orgId });
    inboxAddress = detail.conversationAddress as string;
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lists a recipient whose verified reply names our Message-ID, with the day it was received and the Inbox thread, and no one else', async () => {
    const m = await seedMeeting();
    const a = await seedSentMail(m, 'lan@mau.test');
    await seedSentMail(m, 'minh@mau.test');
    expect(await deliver(raw({ from: 'lan@mau.test', to: inboxAddress, inReplyTo: a.messageId, references: a.messageId }))).toMatchObject({ conversation: 'stored' });
    const result = await replies('recorder', m);
    expect(result.meetingId).toBe(m);
    expect(result.unverified).toBe(0);
    expect(result.inboxAccess).toBe(true);
    expect(result.recipients.map((r) => r.address)).toEqual(['lan@mau.test', 'minh@mau.test']);
    const lan = result.recipients[0]!;
    expect(lan.conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(Math.abs(Date.now() - Date.parse(lan.repliedAt as string))).toBeLessThan(60_000);
    // The link is a conversation of the org whose customer is that address; the other recipient did not answer.
    const thread = await sql<{ identity: string }>('SELECT i.external_user_id AS identity FROM ludy_kernel.conversation c JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id WHERE c.org_id = $1 AND c.id = $2', [orgId, lan.conversationId]);
    expect(thread[0]?.identity).toBe('lan@mau.test');
    expect(result.recipients[1]).toEqual({ address: 'minh@mau.test', repliedAt: null, conversationId: null });
    // The result carries no text: a field name or a value of the reply would show here.
    expect(JSON.stringify(result)).not.toContain('báo giá');
    expect(Object.keys(lan).sort()).toEqual(['address', 'conversationId', 'repliedAt']);
  });

  it('matches the Amazon SES form of the Message-ID by the provider id the send recorded', async () => {
    const m = await seedMeeting();
    const sent = await seedSentMail(m, 'ses@mau.test');
    // SES rewrites the Message-ID of the mail it sends, so the customer's reply names the provider's id on the amazonses.com host.
    const rewritten = `<${sent.providerId}@eu-west-1.amazonses.com>`;
    await deliver(raw({ from: 'ses@mau.test', to: inboxAddress, inReplyTo: rewritten, references: rewritten }));
    const result = await replies('recorder', m);
    expect(result.recipients).toEqual([{ address: 'ses@mau.test', repliedAt: expect.any(String), conversationId: expect.any(String) }]);
    // Another provider id on the same host matches nothing.
    const m2 = await seedMeeting();
    await seedSentMail(m2, 'ses2@mau.test');
    const wrong = `<${'ses-'.padEnd(36, '0')}@eu-west-1.amazonses.com>`;
    await deliver(raw({ from: 'ses2@mau.test', to: inboxAddress, inReplyTo: wrong, references: wrong }));
    expect((await replies('recorder', m2)).recipients).toEqual([{ address: 'ses2@mau.test', repliedAt: null, conversationId: null }]);
  });

  it('counts a reply the receiving server did not vouch for, and never lists or links it', async () => {
    const m = await seedMeeting();
    const a = await seedSentMail(m, 'lieu@mau.test');
    await deliver(raw({ from: 'lieu@mau.test', to: inboxAddress, inReplyTo: a.messageId, references: a.messageId, auth: 'none' }));
    const result = await replies('recorder', m);
    expect(result.unverified).toBe(1);
    expect(result.recipients).toEqual([{ address: 'lieu@mau.test', repliedAt: null, conversationId: null }]);
    // A verified reply that follows lists the recipient, and the unverified one stays counted.
    await deliver(raw({ from: 'lieu@mau.test', to: inboxAddress, inReplyTo: a.messageId, references: a.messageId }));
    const after = await replies('recorder', m);
    expect(after.unverified).toBe(1);
    expect(after.recipients[0]).toMatchObject({ address: 'lieu@mau.test', repliedAt: expect.any(String), conversationId: expect.any(String) });
  });

  it('does not list a reply that comes from another address than the one the mail went to, even when it names the Message-ID', async () => {
    const m = await seedMeeting();
    const a = await seedSentMail(m, 'chu@mau.test');
    // A forward, an alias or a third party who learned the id: the exact recipient address is the only one that counts.
    await deliver(raw({ from: 'khac@mau.test', to: inboxAddress, inReplyTo: a.messageId, references: a.messageId }));
    await deliver(raw({ from: 'chu+alias@mau.test', to: inboxAddress, inReplyTo: a.messageId, references: a.messageId }));
    const result = await replies('recorder', m);
    expect(result.recipients).toEqual([{ address: 'chu@mau.test', repliedAt: null, conversationId: null }]);
    expect(result.unverified).toBe(0);
  });

  it('does not list a reply that names no mail of this meeting, or a mail of another meeting', async () => {
    const m = await seedMeeting();
    const other = await seedMeeting();
    await seedSentMail(m, 'chung@mau.test');
    const elsewhere = await seedSentMail(other, 'chung@mau.test');
    // The customer answers the mail of the OTHER meeting: this meeting lists nothing, the other lists the address.
    await deliver(raw({ from: 'chung@mau.test', to: inboxAddress, inReplyTo: elsewhere.messageId, references: elsewhere.messageId }));
    // And a mail of the same customer that names nothing of ours.
    await deliver(raw({ from: 'chung@mau.test', to: inboxAddress }));
    expect((await replies('recorder', m)).recipients).toEqual([{ address: 'chung@mau.test', repliedAt: null, conversationId: null }]);
    expect((await replies('recorder', other)).recipients[0]).toMatchObject({ address: 'chung@mau.test', repliedAt: expect.any(String) });
  });

  it('lists nothing for a meeting with no follow-up sent, and ignores a mail that did not go out', async () => {
    const m = await seedMeeting();
    expect(await replies('recorder', m)).toEqual({ meetingId: m, recipients: [], unverified: 0, inboxAccess: true });
    // A queued mail has not gone out: its recipient is not listed.
    const messageId = `<fu-${randomUUID()}@ludy.test>`;
    await sql(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
       VALUES ($1, 'transactional', 'meetings.followup', $2, 'meetings.followup', 'cho@mau.test', repeat('c', 64), 'Tóm tắt', '{}'::jsonb, $3, 'queued')`,
      [orgId, m, messageId],
    );
    expect((await replies('recorder', m)).recipients).toEqual([]);
  });

  it('lists only mails that reached the person: a bounced, failed, suppressed or address-erased mail names no recipient, and an old mail with no address breaks nothing', async () => {
    const m = await seedMeeting();
    await seedSentMail(m, 'ok@mau.test');
    const bounced = await seedSentMail(m, 'bounce@mau.test');
    await sql("UPDATE ludy_kernel.mail_message SET status = 'bounced' WHERE org_id = $1 AND message_id_header = $2", [orgId, bounced.messageId]);
    const erased = await seedSentMail(m, 'erased@mau.test');
    // The retention worker nulls the address of a mail older than 13 months; the guard lets a column only be nulled.
    await sql('UPDATE ludy_kernel.mail_message SET to_address = NULL WHERE org_id = $1 AND message_id_header = $2', [orgId, erased.messageId]);
    for (const [to, status] of [['failed@mau.test', 'failed'], ['suppressed@mau.test', 'suppressed']] as const) {
      const id = (await sql<{ id: string }>(
        `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
         VALUES ($1, 'transactional', 'meetings.followup', $2, 'meetings.followup', $3, repeat('c', 64), 'Tóm tắt', '{}'::jsonb, $4, $5) RETURNING id`,
        [orgId, m, to, `<fu-${randomUUID()}@ludy.test>`, status === 'failed' ? 'queued' : 'suppressed'],
      ))[0]!.id;
      if (status === 'failed') await sql("UPDATE ludy_kernel.mail_message SET status = 'failed' WHERE org_id = $1 AND id = $2", [orgId, id]);
    }
    expect((await replies('recorder', m)).recipients).toEqual([{ address: 'ok@mau.test', repliedAt: null, conversationId: null }]);
  });

  it('does not match a Message-ID that appears only in the text of a mail, or the SES form of a mail another provider sent', async () => {
    const m = await seedMeeting();
    const a = await seedSentMail(m, 'text@mau.test');
    // The reply carries our id in its body and nowhere in its headers: not a reply to our mail.
    await deliver(raw({ from: 'text@mau.test', to: inboxAddress, body: `Về thư ${a.messageId} của anh` }));
    const b = await seedSentMail(m, 'other@mau.test', { provider: 'other' });
    const rewritten = `<${b.providerId}@eu-west-1.amazonses.com>`;
    await deliver(raw({ from: 'other@mau.test', to: inboxAddress, inReplyTo: rewritten, references: rewritten }));
    expect((await replies('recorder', m)).recipients).toEqual([
      { address: 'other@mau.test', repliedAt: null, conversationId: null },
      { address: 'text@mau.test', repliedAt: null, conversationId: null },
    ]);
  });

  it('still lists the verified reply after other mail from the same address, because the references filter runs before the cap', async () => {
    const m = await seedMeeting();
    const a = await seedSentMail(m, 'flood@mau.test');
    await deliver(raw({ from: 'flood@mau.test', to: inboxAddress, inReplyTo: a.messageId, references: a.messageId }));
    // Five later mails of that address that name nothing of ours, more than the cap of three of the second runtime.
    for (let i = 0; i < 5; i += 1) await deliver(raw({ from: 'flood@mau.test', to: inboxAddress }));
    const result = await capped.query<FollowupReplies>('meetings.followup.replies', { meetingId: m }, { actor: asUser('recorder'), orgId });
    expect(result.recipients[0]).toMatchObject({ address: 'flood@mau.test', repliedAt: expect.any(String), conversationId: expect.any(String) });
    expect((await replies('recorder', m)).recipients[0]?.repliedAt).toEqual(expect.any(String));
  });

  it('says so when the recorder may not read email threads in the Inbox, and lists no one as answered then', async () => {
    // A plain member (no desk role) is hidden the Inbox's email threads by row security: the lookup would find none, so the answer carries the flag instead of a false "no reply".
    const m = await seedMeeting('plain');
    const a = await seedSentMail(m, 'han@mau.test');
    await deliver(raw({ from: 'han@mau.test', to: inboxAddress, inReplyTo: a.messageId, references: a.messageId }));
    expect(await replies('plain', m)).toEqual({ meetingId: m, recipients: [{ address: 'han@mau.test', repliedAt: null, conversationId: null }], unverified: 0, inboxAccess: false });
    // The same reply is listed for an admin who records a meeting sent to that address.
    const m2 = await seedMeeting();
    const b = await seedSentMail(m2, 'han@mau.test');
    await deliver(raw({ from: 'han@mau.test', to: inboxAddress, inReplyTo: b.messageId, references: b.messageId }));
    expect((await replies('recorder', m2)).recipients[0]).toMatchObject({ address: 'han@mau.test', repliedAt: expect.any(String) });
  });

  it('is the recorder\'s alone, and the audit row names the meeting and holds no address or text', async () => {
    const m = await seedMeeting();
    const a = await seedSentMail(m, 'kin@mau.test');
    await deliver(raw({ from: 'kin@mau.test', to: inboxAddress, inReplyTo: a.messageId, references: a.messageId }));
    expect(await refuses(replies('other', m))).toBe('FORBIDDEN');
    expect(await refuses(replies('owner', m))).toBe('FORBIDDEN');
    expect(await refuses(runtime.query('meetings.followup.replies', { meetingId: m }, { actor: { type: 'system', component: 'test' }, orgId }))).toBe('FORBIDDEN');
    await replies('recorder', m);
    const audit = await sql<{ detail: unknown; target_id: string }>("SELECT detail, target_id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.followup.replies' AND outcome = 'ok'", [orgId]);
    expect(audit.length).toBeGreaterThanOrEqual(1);
    expect(audit.map((r) => r.target_id)).toContain(m);
    const text = JSON.stringify(audit);
    expect(text).not.toContain('kin@mau.test');
    expect(text).not.toContain('báo giá');
  });
});
