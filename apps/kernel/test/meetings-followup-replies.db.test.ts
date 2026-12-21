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
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { AiBudgetExhaustedError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FollowupReplies, FollowupReplyCheckAnswer, FollowupReplyFacts, FollowupReplyStatus } from '@ludy/kernel-contract';
import { DomainError, Runtime, defineQuery, inboundKey, newInboundBlobId, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { followupRepliesQuery, meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { processInboundEmail } from '../src/inbound.ts';
import { followupReplyStatusOf, runMeetingFollowupReply, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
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

  async function seedMeeting(recorder = 'recorder', org = orgId): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp khách', 'vi', now(), now() + interval '30 minutes', 1800, $3, 'org', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [org, id, users[recorder]],
    );
    return id;
  }
  // A follow-up mail that went out: the guard allows only the queue's own steps (queued, sending, sent) and a sent mail carries its send time.
  async function seedSentMail(meetingId: string, to: string, opts: { providerId?: string; messageId?: string; provider?: string; payload?: unknown } = {}, org = orgId): Promise<{ messageId: string; providerId: string }> {
    const messageId = opts.messageId ?? `<fu-${randomUUID()}@ludy.test>`;
    const providerId = opts.providerId ?? `ses-${randomUUID().replaceAll('-', '')}`;
    const id = (await sql<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
       VALUES ($1, 'transactional', 'meetings.followup', $2, 'meetings.followup', $3, repeat('c', 64), 'Tóm tắt', $5::jsonb, $4, 'queued') RETURNING id`,
      [org, meetingId, to, messageId, JSON.stringify(opts.payload ?? {})],
    ))[0]!.id;
    await sql("UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND id = $2", [org, id]);
    await sql("UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now(), provider = $4, provider_message_id = $3 WHERE org_id = $1 AND id = $2", [org, id, providerId, opts.provider ?? 'ses']);
    return { messageId, providerId };
  }
  async function deliver(message: Uint8Array, recipient = inboxAddress) {
    const blobId = newInboundBlobId();
    await store.put(inboundKey(blobId), message);
    return processInboundEmail({ runtime: worker, store, domain: DOMAIN, extract, authservId: AUTHSERV }, { blobId, sha256: sha256Hex(message), sizeBytes: message.byteLength, recipient });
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
    for (const key of ['owner', 'recorder', 'other', 'plain', 'viewer', 'desk', 'limited', 'limitedOut']) {
      users[key] = await upsertIdentity(createDb(appPool), { issuer: 'followup-replies', subject: key, email: `${key}@followup-replies.test`, name: null });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Trả lời')).orgId;
    await sql("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer'), ($1, $6, 'member'), ($1, $7, 'member'), ($1, $8, 'member')", [orgId, users.recorder, users.other, users.plain, users.viewer, users.desk, users.limited, users.limitedOut]);
    setSummaryEnabled(true);
    await runtime.execute('kernel.conversation.address_issue', {}, { actor: asUser('owner'), orgId });
    const detail = await runtime.query<{ conversationAddress?: string | null }>('kernel.org.get', {}, { actor: asUser('owner'), orgId });
    inboxAddress = detail.conversationAddress as string;
  }, 300_000);

  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))),
  );
  afterEach(() => {
    logged.length = 0;
    setSummaryEnabled(true);
  });

  afterAll(async () => {
    spies.forEach((s) => s.mockRestore());
    setSummaryEnabled(false);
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

  async function seedActionItem(meetingId: string, title: string, stage: 'published' | 'draft' = 'published', org = orgId): Promise<string> {
    const id = randomUUID();
    await sql(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, tainted, transcript_seconds)
       VALUES ($1, $2, $3, $4, 'Lan', $5, 'thứ Sáu', $6, 'accepted', false, 15)`,
      [org, id, meetingId, title, users.recorder, stage],
    );
    return id;
  }

  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const replyRunner = (
    pick: (prompt: { system: string; user: string; feature?: string | undefined }) => string,
  ): { deps: MeetingSummaryDeps; calls: () => number; lastUser: () => string } => {
    let n = 0;
    let userText = '';
    const model: ModelPort = {
      generate: async (_who, prompt) => {
        n += 1;
        userText = prompt.user;
        return { text: pick(prompt), usage: { inputTokens: 80, outputTokens: 40 } };
      },
    };
    return {
      deps: { runtime, model, meter: () => meter, budget: new DraftBudget({ perUserPerMinute: 50, perOrgPerMinute: 200 }) },
      calls: () => n,
      lastUser: () => userText,
    };
  };

  it('enforces recorder-only access, inboxAccess, AI switch, and auto_draft gate for meetings.followup.reply_status and reply_facts (#6299)', async () => {
    const m = await seedMeeting();
    expect(await runtime.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId: m }, { actor: asUser('recorder'), orgId })).toEqual({
      meetingId: m,
      enabled: true,
      reason: null,
    });
    expect(await runtime.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId: m }, { actor: asUser('other'), orgId })).toEqual({
      meetingId: m,
      enabled: false,
      reason: 'not_recorder',
    });
    expect(await refuses(runtime.query('meetings.followup.reply_status', { meetingId: m }, { actor: asUser('viewer'), orgId }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.query('meetings.followup.reply_status', { meetingId: m }, { actor: { type: 'system', component: 'test' }, orgId }))).toBe('FORBIDDEN');

    setSummaryEnabled(false);
    expect(await runtime.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId: m }, { actor: asUser('recorder'), orgId })).toEqual({
      meetingId: m,
      enabled: false,
      reason: 'off',
    });
    expect(await followupReplyStatusOf({ runtime, model: replyRunner(() => '{}').deps.model, meter: () => meter }, orgId, asUser('recorder'), m)).toEqual({
      meetingId: m,
      enabled: false,
      reason: 'off',
    });
    expect(await followupReplyStatusOf({ runtime, model: null, meter: () => meter }, orgId, asUser('recorder'), m)).toEqual({
      meetingId: m,
      enabled: false,
      reason: 'off',
    });
    setSummaryEnabled(true);

    const plainMeeting = await seedMeeting('plain');
    expect(await runtime.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId: plainMeeting }, { actor: asUser('plain'), orgId })).toEqual({
      meetingId: plainMeeting,
      enabled: false,
      reason: 'no_inbox_access',
    });
    expect(await runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId: plainMeeting }, { actor: asUser('plain'), orgId })).toMatchObject({
      inboxAccess: false,
      items: [],
      replies: [],
    });

    await runtime.execute('kernel.conversation.auto_draft_set', { autoDraft: false }, { actor: asUser('owner'), orgId });
    try {
      expect(await runtime.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId: m }, { actor: asUser('recorder'), orgId })).toEqual({
        meetingId: m,
        enabled: false,
        reason: 'auto_draft_off',
      });
      expect(await refuses(runtime.query('meetings.followup.reply_facts', { meetingId: m }, { actor: asUser('recorder'), orgId }))).toBe('FOLLOWUP_REPLY_AUTO_DRAFT_OFF');
      expect(await refuses(runtime.execute('meetings.followup.reply_start', { meetingId: m }, { actor: asUser('recorder'), orgId }))).toBe('FOLLOWUP_REPLY_AUTO_DRAFT_OFF');
      const runner = replyRunner(() => '{}');
      expect(await refuses(runMeetingFollowupReply(runner.deps, orgId, asUser('recorder'), m))).toBe('FOLLOWUP_REPLY_AUTO_DRAFT_OFF');
      expect(runner.calls()).toBe(0);
    } finally {
      await runtime.execute('kernel.conversation.auto_draft_set', { autoDraft: true }, { actor: asUser('owner'), orgId });
    }

    // A kill switch of the org stops the button as it stops the click (#7197): the status says so before reply_start would refuse.
    const [engaged] = await sql<{ id: string }>('INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, $2, $3, $4) RETURNING id', [orgId, 'org', '*', users.owner]);
    try {
      expect(await runtime.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId: m }, { actor: asUser('recorder'), orgId })).toEqual({
        meetingId: m,
        enabled: false,
        reason: 'paused',
      });
      // And the runner says what the status says (#7197): a stop answers AI_STOPPED, with no call made.
      const stopped = replyRunner(() => '{}');
      expect(await runMeetingFollowupReply(stopped.deps, orgId, asUser('recorder'), m)).toMatchObject({ state: 'failed', errorCode: 'AI_STOPPED' });
      expect(stopped.calls()).toBe(0);
    } finally {
      await sql('UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = engaged_by WHERE org_id = $1 AND id = $2', [orgId, engaged?.id]);
    }
    expect(await runtime.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId: m }, { actor: asUser('recorder'), orgId })).toEqual({
      meetingId: m,
      enabled: true,
      reason: null,
    });

    expect(await refuses(runtime.query('meetings.followup.reply_facts', { meetingId: m }, { actor: asUser('other'), orgId }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.query('meetings.followup.reply_facts', { meetingId: m }, { actor: asUser('viewer'), orgId }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.execute('meetings.followup.reply_start', { meetingId: m }, { actor: asUser('other'), orgId }))).toBe('FORBIDDEN');
  });

  it('judges a reply only against the items the mail carried as they stood: an item whose words changed or that was added after the send is left out, one only accepted or published later stays (#7191)', async () => {
    const m = await seedMeeting();
    const kept = await seedActionItem(m, 'Gửi báo giá 5 triệu');
    const edited = await seedActionItem(m, 'Gửi hợp đồng bản đầu');
    const fromDraft = await seedActionItem(m, 'Chốt lịch giao hàng', 'draft');
    // The fingerprint of an item's words, as the send writes it (title, who, when as stored).
    const fingerprint = async (id: string): Promise<string> => {
      const row = (await sql<{ title: string; who_drafted: string | null; when_drafted: string | null }>('SELECT title, who_drafted, when_drafted FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, id]))[0]!;
      return sha256Hex(JSON.stringify([row.title, row.who_drafted ?? '', row.when_drafted ?? ''])).slice(0, 32);
    };
    const stamp = [
      { id: kept, fp: await fingerprint(kept) },
      { id: edited, fp: await fingerprint(edited) },
      { id: fromDraft, fp: await fingerprint(fromDraft) },
    ];
    const sent = await seedSentMail(m, 'khach7191@mau.test', { payload: { style: 'personal_note', lang: 'vi', org: 'Ludy', batch: randomUUID(), body: 'Cảm ơn anh.', stamp } });
    // After the send: one item is only touched (accepting an item or publishing moves updated_at, not a word), one has its words changed ("5 triệu" would become "8 triệu"), the draft
    // row the mail was sent from is published, and one item is added.
    await sql("UPDATE ludy_meetings.action_item SET updated_at = now() + interval '5 seconds' WHERE org_id = $1 AND id = $2", [orgId, kept]);
    await sql("UPDATE ludy_meetings.action_item SET title = 'Gửi hợp đồng bản sửa', updated_at = now() + interval '5 seconds' WHERE org_id = $1 AND id = $2", [orgId, edited]);
    await sql("UPDATE ludy_meetings.action_item SET stage = 'published', updated_at = now() + interval '5 seconds' WHERE org_id = $1 AND id = $2", [orgId, fromDraft]);
    await seedActionItem(m, 'Việc thêm sau khi gửi thư');
    await deliver(raw({ from: 'khach7191@mau.test', to: inboxAddress, inReplyTo: sent.messageId, references: sent.messageId, body: 'Các mục anh thấy OK cả.' }));

    const facts = await runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId: m }, { actor: asUser('recorder'), orgId });
    expect(facts.items.map((i) => i.id)).toEqual([kept, fromDraft]);
    expect(facts.replies).toHaveLength(1);
    expect(facts.replies[0]?.itemIds).toEqual([kept, fromDraft]);
  });

  it('binds each reply to the stamp of the specific sent mail it answered so an older reply never confirms an item edited for a later mail (#7508)', async () => {
    const fingerprint = async (id: string): Promise<string> => {
      const row = (await sql<{ title: string; who_drafted: string | null; when_drafted: string | null }>('SELECT title, who_drafted, when_drafted FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, id]))[0]!;
      return sha256Hex(JSON.stringify([row.title, row.who_drafted ?? '', row.when_drafted ?? ''])).slice(0, 32);
    };

    // Case 1a: only itemA exists, edited between Mail 1 (to Lan) and Mail 2 (to Minh); only Lan answers Mail 1 -> no carried items, zero model calls.
    const mOnly = await seedMeeting();
    const onlyA = await seedActionItem(mOnly, 'Gửi hợp đồng bản cuối');
    await sql("UPDATE ludy_meetings.action_item SET when_drafted = '20/12' WHERE org_id = $1 AND id = $2", [orgId, onlyA]);
    const onlyMail1 = await seedSentMail(mOnly, 'lan7508a@mau.test', {
      payload: { style: 'personal_note', lang: 'vi', org: 'Ludy', batch: randomUUID(), body: 'Thư 1.', stamp: [{ id: onlyA, fp: await fingerprint(onlyA) }] },
    });
    await sql("UPDATE ludy_meetings.action_item SET when_drafted = '25/12' WHERE org_id = $1 AND id = $2", [orgId, onlyA]);
    await seedSentMail(mOnly, 'minh7508a@mau.test', {
      payload: { style: 'personal_note', lang: 'vi', org: 'Ludy', batch: randomUUID(), body: 'Thư 2.', stamp: [{ id: onlyA, fp: await fingerprint(onlyA) }] },
    });
    await deliver(raw({ from: 'lan7508a@mau.test', to: inboxAddress, inReplyTo: onlyMail1.messageId, references: onlyMail1.messageId, body: 'OK anh' }));

    const onlyFacts = await runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId: mOnly }, { actor: asUser('recorder'), orgId });
    expect(onlyFacts.items).toEqual([]);
    expect(onlyFacts.replies).toEqual([]);
    const idleRunner = replyRunner(() => '{}');
    expect(await runMeetingFollowupReply(idleRunner.deps, orgId, asUser('recorder'), mOnly)).toEqual({ state: 'none', errorCode: null, items: [], dropped: 0 });
    expect(idleRunner.calls()).toBe(0);

    // Case 1b: two items (itemA edited between Mail 1 and Mail 2, itemB unchanged); only Lan answers Mail 1 -> facts.items has only itemB.
    const m = await seedMeeting();
    const itemA = await seedActionItem(m, 'Gửi hợp đồng bản cuối');
    await sql("UPDATE ludy_meetings.action_item SET when_drafted = '20/12' WHERE org_id = $1 AND id = $2", [orgId, itemA]);
    const itemB = await seedActionItem(m, 'Chốt lịch giao hàng đợt 1');
    const fpB = await fingerprint(itemB);
    const mail1 = await seedSentMail(m, 'lan7508@mau.test', {
      payload: {
        style: 'personal_note',
        lang: 'vi',
        org: 'Ludy',
        batch: randomUUID(),
        body: 'Thư 1.',
        stamp: [
          { id: itemA, fp: await fingerprint(itemA) },
          { id: itemB, fp: fpB },
        ],
      },
    });
    await sql("UPDATE ludy_meetings.action_item SET when_drafted = '25/12' WHERE org_id = $1 AND id = $2", [orgId, itemA]);
    const mail2 = await seedSentMail(m, 'minh7508@mau.test', {
      payload: {
        style: 'personal_note',
        lang: 'vi',
        org: 'Ludy',
        batch: randomUUID(),
        body: 'Thư 2.',
        stamp: [
          { id: itemA, fp: await fingerprint(itemA) },
          { id: itemB, fp: fpB },
        ],
      },
    });
    await deliver(raw({ from: 'lan7508@mau.test', to: inboxAddress, inReplyTo: mail1.messageId, references: mail1.messageId, body: 'OK anh' }));

    const lanOnlyFacts = await runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId: m }, { actor: asUser('recorder'), orgId });
    expect(lanOnlyFacts.items.map((i) => i.id)).toEqual([itemB]);
    expect(lanOnlyFacts.replies).toHaveLength(1);
    expect(lanOnlyFacts.replies[0]?.itemIds).toEqual([itemB]);

    // Case 2: Minh also replies to Mail 2 -> facts.items has both [itemA, itemB], Lan carries [itemB] and Minh carries [itemA, itemB].
    await deliver(raw({ from: 'minh7508@mau.test', to: inboxAddress, inReplyTo: mail2.messageId, references: mail2.messageId, body: 'Đã chốt hạn 25/12' }));
    const bothFacts = await runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId: m }, { actor: asUser('recorder'), orgId });
    expect(bothFacts.items.map((i) => i.id)).toEqual([itemA, itemB]);
    const lanIdx = bothFacts.replies.findIndex((r) => r.address === 'lan7508@mau.test');
    const minhIdx = bothFacts.replies.findIndex((r) => r.address === 'minh7508@mau.test');
    expect(lanIdx).toBeGreaterThanOrEqual(0);
    expect(minhIdx).toBeGreaterThanOrEqual(0);
    expect(bothFacts.replies[lanIdx]?.itemIds).toEqual([itemB]);
    expect(bothFacts.replies[minhIdx]?.itemIds).toEqual([itemA, itemB]);

    // Model cites Lan's older reply for edited itemA -> dropped (no_word, dropped: 1), while Lan for unchanged itemB stands.
    const lanForA = replyRunner(() =>
      JSON.stringify({
        items: [
          { n: 1, status: 'confirmed', r: lanIdx + 1, quote: 'OK anh' },
          { n: 2, status: 'confirmed', r: lanIdx + 1, quote: 'OK anh' },
        ],
      }),
    );
    const outBlocked = await runMeetingFollowupReply(lanForA.deps, orgId, asUser('recorder'), m);
    expect(outBlocked.state).toBe('checked');
    expect(outBlocked.dropped).toBe(1);
    expect(outBlocked.items[0]).toMatchObject({ itemId: itemA, status: 'no_word', quote: null, address: null });
    expect(outBlocked.items[1]).toMatchObject({ itemId: itemB, status: 'confirmed', quote: 'OK anh', address: 'lan7508@mau.test' });

    // Model cites Minh's Mail 2 reply for itemA and Lan's Mail 1 reply for itemB -> both stand (dropped: 0).
    const minhForA = replyRunner(() =>
      JSON.stringify({
        items: [
          { n: 1, status: 'confirmed', r: minhIdx + 1, quote: 'Đã chốt hạn 25/12' },
          { n: 2, status: 'confirmed', r: lanIdx + 1, quote: 'OK anh' },
        ],
      }),
    );
    const outAllowed = await runMeetingFollowupReply(minhForA.deps, orgId, asUser('recorder'), m);
    expect(outAllowed.state).toBe('checked');
    expect(outAllowed.dropped).toBe(0);
    expect(outAllowed.items[0]).toMatchObject({ itemId: itemA, status: 'confirmed', quote: 'Đã chốt hạn 25/12', address: 'minh7508@mau.test' });
    expect(outAllowed.items[1]).toMatchObject({ itemId: itemB, status: 'confirmed', quote: 'OK anh', address: 'lan7508@mau.test' });
  });

  // A reply that quotes our own mail (#7507): the attribution first, or quoted lines among the answers. The text the model reads and a badge quotes is the customer's own words only, never our item line.
  it('reads only the customer\'s own words of a reply that begins with the attribution or mixes quoted lines in with the answers', async () => {
    const m = await seedMeeting();
    await seedActionItem(m, 'Gửi hợp đồng bản cuối');
    const sent = await seedSentMail(m, 'khach7@mau.test');
    await deliver(
      raw({
        from: 'khach7@mau.test',
        to: inboxAddress,
        inReplyTo: sent.messageId,
        references: sent.messageId,
        body: 'On Tue, 3 Nov 2026 at 09:00, Ludy <sales@example.test> wrote:\n> 1. Gửi hợp đồng bản cuối (Lan, thứ Sáu)\n\nKhông được, dời sang tuần sau.',
      }),
    );
    const bottom = await runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId: m }, { actor: asUser('recorder'), orgId });
    expect(bottom.replies.map((r) => r.text)).toEqual(['Không được, dời sang tuần sau.']);

    const mixed = await seedMeeting();
    await seedActionItem(mixed, 'Gửi hợp đồng bản cuối');
    const sent2 = await seedSentMail(mixed, 'khach8@mau.test');
    await deliver(
      raw({
        from: 'khach8@mau.test',
        to: inboxAddress,
        inReplyTo: sent2.messageId,
        references: sent2.messageId,
        body: '> Gửi hợp đồng bản cuối\nOK rồi, gửi đi nhé.\n> dòng khác của thư mình\nCảm ơn nhiều.',
      }),
    );
    const inline = await runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId: mixed }, { actor: asUser('recorder'), orgId });
    expect(inline.replies.map((r) => r.text)).toEqual(['OK rồi, gửi đi nhé.\nCảm ơn nhiều.']);
    expect(JSON.stringify(inline)).not.toContain('dòng khác của thư mình');
  });

  it('runs meetings.followup_reply on verified stripped replies only, drops fabricated quotes, stores counts only, and leaks zero text (#6299)', async () => {
    const m = await seedMeeting();
    const item1 = await seedActionItem(m, 'Gửi hợp đồng bản cuối');
    const item2 = await seedActionItem(m, 'Chốt lịch giao hàng đợt 1');
    const item3 = await seedActionItem(m, 'Cập nhật phụ lục giá');
    await seedActionItem(m, 'Nháp nội bộ không được đưa vào', 'draft');

    const sent = await seedSentMail(m, 'khach2@mau.test');
    const secretReply = 'Mục hợp đồng bản cuối OK rồi, gửi qua ký nhé. Nhưng lịch giao hàng dời sang tuần sau giúp anh.';
    const unverifiedBody = 'Thư giả mạo chưa xác minh không được đọc';
    await deliver(raw({ from: 'khach2@mau.test', to: inboxAddress, inReplyTo: sent.messageId, references: sent.messageId, auth: 'none', body: unverifiedBody }));
    await deliver(
      raw({
        from: 'khach2@mau.test',
        to: inboxAddress,
        inReplyTo: sent.messageId,
        references: sent.messageId,
        body: `${secretReply}\n\nOn Tue, 3 Nov 2026 at 09:00, Ludy <sales@example.test> wrote:\n> Lịch sử trích dẫn cũ cần cắt bỏ`,
      }),
    );

    const facts = await runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId: m }, { actor: asUser('recorder'), orgId });
    expect(facts.items.map((i) => i.id)).toEqual([item1, item2, item3]);
    expect(facts.replies).toHaveLength(1);
    expect(facts.replies[0]?.text).toBe(secretReply);
    expect(facts.replies[0]?.text).not.toContain('Lịch sử trích dẫn cũ');
    expect(JSON.stringify(facts)).not.toContain(unverifiedBody);

    const runner = replyRunner(() =>
      JSON.stringify({
        items: [
          { n: 1, status: 'confirmed', r: 1, quote: 'Mục hợp đồng bản cuối OK rồi, gửi qua ký nhé.' },
          { n: 2, status: 'disputed', r: 1, quote: 'lịch giao hàng dời sang tuần sau giúp anh.' },
          { n: 3, status: 'confirmed', r: 1, quote: 'Câu bịa đặt không có trong thư khách.' },
        ],
      }),
    );
    const out: FollowupReplyCheckAnswer = await runMeetingFollowupReply(runner.deps, orgId, asUser('recorder'), m);
    expect(runner.calls()).toBe(1);
    expect(runner.lastUser()).not.toContain('khach2@mau.test');
    expect(runner.lastUser()).not.toContain(unverifiedBody);
    expect(runner.lastUser()).not.toContain('Lịch sử trích dẫn cũ');
    expect(out.state).toBe('checked');
    expect(out.dropped).toBe(1);
    expect(out.items).toEqual([
      {
        itemId: item1,
        title: 'Gửi hợp đồng bản cuối',
        status: 'confirmed',
        quote: 'Mục hợp đồng bản cuối OK rồi, gửi qua ký nhé.',
        address: 'khach2@mau.test',
        conversationId: facts.replies[0]!.conversationId,
        repliedAt: facts.replies[0]!.receivedAt,
      },
      {
        itemId: item2,
        title: 'Chốt lịch giao hàng đợt 1',
        status: 'disputed',
        quote: 'lịch giao hàng dời sang tuần sau giúp anh.',
        address: 'khach2@mau.test',
        conversationId: facts.replies[0]!.conversationId,
        repliedAt: facts.replies[0]!.receivedAt,
      },
      {
        itemId: item3,
        title: 'Cập nhật phụ lục giá',
        status: 'no_word',
        quote: null,
        address: null,
        conversationId: null,
        repliedAt: null,
      },
    ]);

    const resultRow = await sql<{ status: string; body: string | null }>(
      "SELECT status, body FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND feature = 'meetings.followup_reply' ORDER BY created_at DESC LIMIT 1",
      [orgId],
    );
    expect(resultRow[0]?.status).toBe('ready');
    expect(JSON.parse(resultRow[0]?.body ?? '{}')).toEqual({ v: 1, items: 3, matched: 2, dropped: 1 });

    const vyAudit = await sql<{ text: string }>(
      "SELECT audit_event::text AS text FROM ludy_kernel.audit_event WHERE org_id = $1 AND command IN ('meetings.followup.reply_start', 'meetings.followup.reply_facts')",
      [orgId],
    );
    expect(vyAudit.length).toBeGreaterThanOrEqual(2);
    const serializedAudit = vyAudit.map((r) => r.text).join('\n');
    expect(serializedAudit).not.toContain('khach2@mau.test');
    expect(serializedAudit).not.toContain('OK rồi');
    expect(serializedAudit).not.toContain('dời sang tuần sau');
    expect(logged.join('\n')).not.toContain('khach2@mau.test');
    expect(logged.join('\n')).not.toContain('OK rồi');
  });
  // The people the Inbox lets read email threads without being owner or admin: the desk role holds the permission to read direct conversations (#7510, #7511).
  async function grantDesk(who: string): Promise<void> {
    await sql("INSERT INTO ludy_kernel.role_permission (role_key, permission) VALUES ('desk.agent', 'kernel.conversation.direct.read') ON CONFLICT DO NOTHING");
    await sql("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $3)", [orgId, users[who], users.owner]);
  }
  const factsOf = (who: string, meetingId: string) => runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId }, { actor: asUser(who), orgId });
  const statusOf = (who: string, meetingId: string) => runtime.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId }, { actor: asUser(who), orgId });
  const answer = async (from: string, mail: { messageId: string }, body?: string) =>
    deliver(raw({ from, to: inboxAddress, inReplyTo: mail.messageId, references: mail.messageId, ...(body === undefined ? {} : { body }) }));

  // #7510: row security answers per channel connection, and a member limited to some channels is false for a NULL one, yet reads the threads of the email connection they were given.
  it('tells a member limited to the email channel they may read the replies, and one limited to other channels they may not (#7510)', async () => {
    const m = await seedMeeting('limited');
    const mail = await seedSentMail(m, 'zoe@mau.test');
    await answer('zoe@mau.test', mail);
    const emailConnection = (await sql<{ id: string }>("SELECT id FROM ludy_kernel.channel_connection WHERE org_id = $1 AND provider = 'email' AND status <> 'revoked' ORDER BY connected_at LIMIT 1", [orgId]))[0]!.id;
    const otherConnection = (
      await sql<{ id: string }>(
        "INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, connected_by) VALUES ($1, 'telegram', 'limits-7510', 'Telegram', $2) RETURNING id",
        [orgId, users.owner],
      )
    )[0]!.id;
    await grantDesk('limited');
    await grantDesk('limitedOut');
    await sql('INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)', [orgId, users.limited, emailConnection, users.owner]);
    await sql('INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)', [orgId, users.limitedOut, otherConnection, users.owner]);

    const out = await replies('limited', m);
    expect(out.inboxAccess).toBe(true);
    expect(out.recipients[0]).toMatchObject({ address: 'zoe@mau.test', repliedAt: expect.any(String), conversationId: expect.any(String) });
    expect((await statusOf('limited', m)).reason).not.toBe('no_inbox_access');
    expect((await factsOf('limited', m)).inboxAccess).toBe(true);

    const m2 = await seedMeeting('limitedOut');
    await seedSentMail(m2, 'zoe@mau.test');
    expect((await replies('limitedOut', m2)).inboxAccess).toBe(false);
    expect(await statusOf('limitedOut', m2)).toEqual({ meetingId: m2, enabled: false, reason: 'no_inbox_access' });
    expect(await factsOf('limitedOut', m2)).toMatchObject({ inboxAccess: false, items: [], replies: [] });
    expect(await refuses(runtime.execute('meetings.followup.reply_start', { meetingId: m2 }, { actor: asUser('limitedOut'), orgId }))).toBe('FOLLOWUP_REPLY_NO_INBOX');
  });

  // #7511: a member who is not owner or admin but holds the permission to read direct conversations records a meeting and reads who answered it.
  it('lets a recorder who is neither owner nor admin but may read direct conversations see who answered (#7511)', async () => {
    await grantDesk('desk');
    const m = await seedMeeting('desk');
    const mail = await seedSentMail(m, 'deskreply@mau.test');
    await answer('deskreply@mau.test', mail);
    const out = await replies('desk', m);
    expect(out.inboxAccess).toBe(true);
    expect(out.recipients[0]).toMatchObject({ address: 'deskreply@mau.test', repliedAt: expect.any(String) });
  });

  // #7511: the step 1 read is code only, so it works with Vy switched off.
  it('lists who answered with Vy switched off (#7511)', async () => {
    const m = await seedMeeting();
    const mail = await seedSentMail(m, 'aioff@mau.test');
    await answer('aioff@mau.test', mail);
    setSummaryEnabled(false);
    const out = await replies('recorder', m);
    expect(out.inboxAccess).toBe(true);
    expect(out.recipients[0]).toMatchObject({ address: 'aioff@mau.test', repliedAt: expect.any(String) });
  });

  // #7509 and #7511: the cap of 10 replies goes to the newest reply of each address first, and what the caps leave out is counted.
  it('reads the newest reply of each address before the cap of 10 replies, and counts the replies it left out (#7509, #7511)', async () => {
    const m = await seedMeeting();
    await seedActionItem(m, 'Gửi báo giá tuần này');
    // Eight addresses answer once, then one address answers five times, later: 13 replies, cap 10.
    for (let i = 0; i < 8; i += 1) {
      const address = `once${i}@mau.test`;
      await answer(address, await seedSentMail(m, address), 'Báo giá này anh đồng ý nhé.');
    }
    const busy = await seedSentMail(m, 'busy@mau.test');
    for (let i = 0; i < 5; i += 1) await answer('busy@mau.test', busy, `Thư số ${i + 1} của khách bận, anh đồng ý rồi nhé.`);
    const facts = await factsOf('recorder', m);
    expect(facts.replies).toHaveLength(10);
    // Every one of the nine addresses is read at least once, the busy one more than once, and the three replies left out are counted.
    expect(new Set(facts.replies.map((r) => r.address)).size).toBe(9);
    expect(facts.replies.filter((r) => r.address === 'busy@mau.test').length).toBe(2);
    expect(facts.repliesCut).toBe(3);
    expect(facts.itemsCut).toBeUndefined();
  });

  it('marks a reply longer than the read as clipped, and no other (#7623)', async () => {
    const m = await seedMeeting();
    await seedActionItem(m, 'Gửi báo giá tuần này');
    // One reply of 1,501 characters and one short one: only the long one is cut, and says so.
    const filler = 'Cảm ơn anh đã gửi thư. '.repeat(70);
    expect(filler.trim().length).toBeGreaterThan(1500);
    await answer('long@mau.test', await seedSentMail(m, 'long@mau.test'), `${filler}Rồi, báo giá này anh đồng ý nhé.`);
    await answer('short@mau.test', await seedSentMail(m, 'short@mau.test'), 'Báo giá này anh đồng ý nhé.');
    const facts = await factsOf('recorder', m);
    const long = facts.replies.find((r) => r.address === 'long@mau.test');
    const short = facts.replies.find((r) => r.address === 'short@mau.test');
    expect(long?.clipped).toBe(true);
    expect(long?.text.length).toBeLessThanOrEqual(1500);
    expect(short?.clipped).toBeUndefined();
  });

  it('reads the first 20 published action items and counts the ones past the cap (#7509, #7511)', async () => {
    const m = await seedMeeting();
    for (let i = 0; i < 22; i += 1) await seedActionItem(m, `Việc số ${i + 1} của buổi họp`);
    const mail = await seedSentMail(m, 'many@mau.test');
    await answer('many@mau.test', mail, 'Các việc này anh đồng ý rồi nhé.');
    const facts = await factsOf('recorder', m);
    expect(facts.items).toHaveLength(20);
    expect(facts.itemsCut).toBe(2);
    expect(facts.repliesCut).toBeUndefined();
    expect(facts.replies[0]?.itemIds).toHaveLength(20);
    // The check says it too: the panel shows the line from the answer.
    const runner = replyRunner(() => JSON.stringify({ items: [{ n: 1, status: 'confirmed', r: 1, quote: 'anh đồng ý rồi nhé.' }] }));
    const out = await runMeetingFollowupReply(runner.deps, orgId, asUser('recorder'), m);
    expect(out.state).toBe('checked');
    expect(out.itemsCut).toBe(2);
    expect(out.repliesCut).toBeUndefined();
  });

  it('never reads a reply the platform removed (#7511)', async () => {
    const m = await seedMeeting();
    await seedActionItem(m, 'Gửi báo giá bản cuối');
    const mail = await seedSentMail(m, 'removed@mau.test');
    await answer('removed@mau.test', mail, 'Anh đồng ý báo giá bản cuối nhé.');
    expect((await factsOf('recorder', m)).replies).toHaveLength(1);
    // The platform removes the message: the database blanks the body and the attachments with the removal time.
    await sql("UPDATE ludy_kernel.conversation_message SET platform_removed_at = now(), body = '', attachments = '{}' WHERE org_id = $1 AND direction = 'in' AND email_refs @> ARRAY[$2]::text[]", [orgId, mail.messageId]);
    const after = await factsOf('recorder', m);
    expect(after.replies).toEqual([]);
    expect(after.items).toEqual([]);
  });

  // #7511: a mail sent before the stamps existed (no stamp in its payload) vouches for the live items only while no stamped mail exists for the meeting.
  it('reads a reply to an unstamped mail against the live items only when no stamped mail exists (#7511)', async () => {
    const legacyOnly = await seedMeeting();
    const a = await seedActionItem(legacyOnly, 'Gửi hợp đồng bản đầu');
    const b = await seedActionItem(legacyOnly, 'Chốt lịch bàn giao');
    await answer('oldmail@mau.test', await seedSentMail(legacyOnly, 'oldmail@mau.test'), 'Hai việc này anh thấy ổn cả.');
    const onlyFacts = await factsOf('recorder', legacyOnly);
    expect(onlyFacts.items.map((i) => i.id)).toEqual([a, b]);
    expect(onlyFacts.replies[0]?.itemIds).toEqual([a, b]);

    const mixed = await seedMeeting();
    const c = await seedActionItem(mixed, 'Gửi báo giá đợt hai');
    const fp = async (id: string): Promise<string> => {
      const row = (await sql<{ title: string; who_drafted: string | null; when_drafted: string | null }>('SELECT title, who_drafted, when_drafted FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, id]))[0]!;
      return sha256Hex(JSON.stringify([row.title, row.who_drafted ?? '', row.when_drafted ?? ''])).slice(0, 32);
    };
    const stamped = await seedSentMail(mixed, 'stamped7511@mau.test', { payload: { style: 'personal_note', lang: 'vi', org: 'Ludy', batch: randomUUID(), body: 'Thư mới.', stamp: [{ id: c, fp: await fp(c) }] } });
    const legacy = await seedSentMail(mixed, 'legacy7511@mau.test');
    await answer('stamped7511@mau.test', stamped, 'Việc này anh đồng ý.');
    await answer('legacy7511@mau.test', legacy, 'Việc này anh cũng đồng ý.');
    const mixedFacts = await factsOf('recorder', mixed);
    // The reply to the unstamped mail carries nothing once a stamped mail exists, so only the stamped one is read.
    expect(mixedFacts.replies.map((r) => r.address)).toEqual(['stamped7511@mau.test']);
    expect(mixedFacts.replies[0]?.itemIds).toEqual([c]);
  });

  // #7511: the meter says no at the moment of the model call (not only in the status read before it): the run fails with the budget code and the stored result says failed.
  it('fails with the budget code when the meter refuses at the model call, and stores a failed result (#7511)', async () => {
    const m = await seedMeeting();
    await seedActionItem(m, 'Gửi báo giá cuối tuần');
    await answer('budget7511@mau.test', await seedSentMail(m, 'budget7511@mau.test'), 'Báo giá này anh đồng ý.');
    const model: ModelPort = {
      generate: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
    };
    const deps: MeetingSummaryDeps = { runtime, model, meter: () => meter, budget: new DraftBudget({ perUserPerMinute: 50, perOrgPerMinute: 200 }) };
    expect(await runMeetingFollowupReply(deps, orgId, asUser('recorder'), m)).toEqual({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED', items: [], dropped: 0 });
    const row = await sql<{ status: string }>("SELECT status FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND feature = 'meetings.followup_reply' ORDER BY created_at DESC LIMIT 1", [orgId]);
    expect(row[0]?.status).toBe('failed');
  });
  // #7511, #7629: an organization never reads another's conversation or identity ids, even for the same address and the same Message-ID. Both organizations hold a published item, an Inbox address, an email identity
  // of the very same customer and a verified reply that names the very same Message-ID: each one sees its own reply and nothing of the other's.
  it('reads no reply of another organization for the same address and the same Message-ID (#7511, #7629)', async () => {
    const shared = '<shared-xorg-7629@ludy.test>';
    const customer = 'xorg@mau.test';
    const mA = await seedMeeting();
    await seedActionItem(mA, 'Gửi báo giá bên A');
    await seedSentMail(mA, customer, { messageId: shared });
    await answer(customer, { messageId: shared }, 'Anh đồng ý báo giá bên A nhé.');

    const orgB = (await createOrg(runtime, asUser('owner'), 'Công ty Khác Trả lời')).orgId;
    await sql("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [orgB, users.recorder]);
    await runtime.execute('kernel.conversation.address_issue', {}, { actor: asUser('owner'), orgId: orgB });
    const addressB = ((await runtime.query<{ conversationAddress?: string | null }>('kernel.org.get', {}, { actor: asUser('owner'), orgId: orgB })).conversationAddress ?? '') as string;
    expect(addressB).not.toBe('');
    expect(addressB).not.toBe(inboxAddress);
    const mB = await seedMeeting('recorder', orgB);
    await seedActionItem(mB, 'Gửi hợp đồng bên B', 'published', orgB);
    await seedSentMail(mB, customer, { messageId: shared }, orgB);
    // First the pure negative: org B has sent the very same Message-ID to the very same address, but holds no reply of it yet, while org A does. Nothing of org A's reply, identity or conversation shows in org B.
    const beforeB = await runtime.query<FollowupReplies>('meetings.followup.replies', { meetingId: mB }, { actor: asUser('recorder'), orgId: orgB });
    expect(beforeB.inboxAccess).toBe(true);
    expect(beforeB.recipients).toEqual([{ address: customer, repliedAt: null, conversationId: null }]);
    expect(beforeB.unverified).toBe(0);
    const factsBeforeB = await runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId: mB }, { actor: asUser('recorder'), orgId: orgB });
    expect(factsBeforeB.replies).toEqual([]);
    expect(factsBeforeB.items).toEqual([]);
    await deliver(raw({ from: customer, to: addressB, inReplyTo: shared, references: shared, body: 'Chị đồng ý hợp đồng bên B nhé.' }), addressB);

    // Each organization holds its own identity of the customer and its own conversation.
    const identities = await sql<{ org_id: string }>("SELECT org_id FROM ludy_kernel.conversation_identity WHERE provider = 'email' AND external_user_id = $1 AND org_id = ANY($2::uuid[])", [customer, [orgId, orgB]]);
    expect(identities.map((i) => i.org_id).sort()).toEqual([orgId, orgB].sort());

    const asA = await replies('recorder', mA);
    const asB = await runtime.query<FollowupReplies>('meetings.followup.replies', { meetingId: mB }, { actor: asUser('recorder'), orgId: orgB });
    expect(asA.recipients).toEqual([{ address: customer, repliedAt: expect.any(String), conversationId: expect.any(String) }]);
    expect(asB.recipients).toEqual([{ address: customer, repliedAt: expect.any(String), conversationId: expect.any(String) }]);
    expect(asA.unverified).toBe(0);
    expect(asB.unverified).toBe(0);
    expect(asA.recipients[0]!.conversationId).not.toBe(asB.recipients[0]!.conversationId);
    const orgOfConversation = async (id: string) => (await sql<{ org_id: string }>('SELECT org_id FROM ludy_kernel.conversation WHERE id = $1', [id]))[0]?.org_id;
    expect(await orgOfConversation(asA.recipients[0]!.conversationId as string)).toBe(orgId);
    expect(await orgOfConversation(asB.recipients[0]!.conversationId as string)).toBe(orgB);

    const factsA = await factsOf('recorder', mA);
    const factsB = await runtime.query<FollowupReplyFacts>('meetings.followup.reply_facts', { meetingId: mB }, { actor: asUser('recorder'), orgId: orgB });
    expect(factsA.replies.map((r) => r.text)).toEqual([expect.stringContaining('bên A')]);
    expect(factsB.replies.map((r) => r.text)).toEqual([expect.stringContaining('bên B')]);
    expect(factsA.items.map((i) => i.title)).toEqual(['Gửi báo giá bên A']);
    expect(factsB.items.map((i) => i.title)).toEqual(['Gửi hợp đồng bên B']);
    expect(JSON.stringify(factsA)).not.toContain('bên B');
    expect(JSON.stringify(factsB)).not.toContain('bên A');
  });

  // #7511, #7629: the newest 500 sent mails are read, the older ones are counted; a reply that names one of the older mails matches nothing, one that names the oldest mail still read does.
  it('reads the newest 500 sent mails of a meeting and counts the older ones it left out (#7511, #7629)', async () => {
    const m = await seedMeeting();
    await seedActionItem(m, 'Gửi báo giá tháng này');
    // 501 mails to one address, one second apart, oldest first: the first one is the oldest and is not read.
    await sql(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at)
       SELECT $1, 'transactional', 'meetings.followup', $2, 'meetings.followup', 'cap500@mau.test', repeat('c', 64), 'Tóm tắt', '{}'::jsonb, '<cap-' || n || '@ludy.test>', 'queued', now() - interval '1 hour' + n * interval '1 second'
       FROM generate_series(1, 501) AS n`,
      [orgId, m],
    );
    await sql("UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND source_id = $2", [orgId, m]);
    await sql("UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now(), provider = 'other', provider_message_id = 'p-' || message_id_header WHERE org_id = $1 AND source_id = $2", [orgId, m]);
    await answer('cap500@mau.test', { messageId: '<cap-1@ludy.test>' }, 'Anh đồng ý bản này nhé, thư thứ nhất.');
    expect((await replies('recorder', m)).recipients).toEqual([{ address: 'cap500@mau.test', repliedAt: null, conversationId: null }]);
    expect((await factsOf('recorder', m)).replies).toEqual([]);
    await answer('cap500@mau.test', { messageId: '<cap-2@ludy.test>' }, 'Anh đồng ý bản này nhé, thư thứ hai.');
    expect((await replies('recorder', m)).recipients[0]).toMatchObject({ address: 'cap500@mau.test', repliedAt: expect.any(String), conversationId: expect.any(String) });
    const facts = await factsOf('recorder', m);
    expect(facts.replies.map((r) => r.text)).toEqual([expect.stringContaining('thư thứ hai')]);
    expect(JSON.stringify(facts)).not.toContain('thư thứ nhất');
    expect(facts.mailsCut).toBe(1);
    // A meeting with no more than 500 mails reports no cut.
    const small = await seedMeeting();
    await seedActionItem(small, 'Gửi hợp đồng');
    await answer('small500@mau.test', await seedSentMail(small, 'small500@mau.test'), 'Anh đồng ý hợp đồng nhé.');
    expect((await factsOf('recorder', small)).mailsCut).toBeUndefined();
  });

  // #7511 (security review of #7551): the cut counts stay on the answer when there is nothing to check.
  it('keeps the cut counts when nothing is left to check (#7511)', async () => {
    const m = await seedMeeting();
    const ids: string[] = [];
    for (let i = 0; i < 22; i += 1) ids.push(await seedActionItem(m, `Việc số ${i + 1} cần theo dõi`));
    const fp = async (id: string): Promise<string> => {
      const row = (await sql<{ title: string; who_drafted: string | null; when_drafted: string | null }>('SELECT title, who_drafted, when_drafted FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, id]))[0]!;
      return sha256Hex(JSON.stringify([row.title, row.who_drafted ?? '', row.when_drafted ?? ''])).slice(0, 32);
    };
    // The only mail carried items 21 and 22, which the read does not reach: its reply judges none of the 20 items read.
    const mail = await seedSentMail(m, 'cut21@mau.test', { payload: { style: 'personal_note', lang: 'vi', org: 'Ludy', batch: randomUUID(), body: 'Thư.', stamp: [{ id: ids[20] as string, fp: await fp(ids[20] as string) }, { id: ids[21] as string, fp: await fp(ids[21] as string) }] } });
    await answer('cut21@mau.test', mail, 'Hai việc cuối anh đồng ý nhé.');
    const facts = await factsOf('recorder', m);
    expect(facts.items).toEqual([]);
    expect(facts.replies).toEqual([]);
    expect(facts.itemsCut).toBe(2);
    const runner = replyRunner(() => '{}');
    const out = await runMeetingFollowupReply(runner.deps, orgId, asUser('recorder'), m);
    expect(out).toEqual({ state: 'none', errorCode: null, items: [], dropped: 0, itemsCut: 2 });
    expect(runner.calls()).toBe(0);
  });

  // #10227 (1): case-insensitive and whitespace-safe Amazon SES provider ID matching across SQL and JS.
  it('matches mixed-case and whitespace-padded Amazon SES provider IDs in both replies and reply_facts (#10227)', async () => {
    const m = await seedMeeting();
    await seedActionItem(m, 'Chốt điều khoản giao hàng');
    const sent = await seedSentMail(m, 'sescase10227@mau.test', { provider: 'ses', providerId: '  SeS-CaSe-10227-AbC  ' });
    const upperRef = `<${sent.providerId.trim().toUpperCase()}@EU-WEST-1.AMAZONSES.COM>`;
    await deliver(raw({ from: 'sescase10227@mau.test', to: inboxAddress, inReplyTo: upperRef, references: upperRef, body: 'Anh xác nhận điều khoản giao hàng rồi.' }));

    const r1 = await replies('recorder', m);
    expect(r1.recipients).toEqual([{ address: 'sescase10227@mau.test', repliedAt: expect.any(String), conversationId: expect.any(String) }]);
    const f1 = await factsOf('recorder', m);
    expect(f1.replies).toHaveLength(1);
    expect(f1.replies[0]?.text).toContain('điều khoản giao hàng');

    // Pad the stored email_refs entry with leading/trailing whitespace to verify both SQL btrim and JS trim().
    await sql(
      "UPDATE ludy_kernel.conversation_message SET email_refs = ARRAY[$2]::text[] WHERE org_id = $1 AND conversation_id = $3 AND direction = 'in'",
      [orgId, `  ${upperRef}  `, r1.recipients[0]!.conversationId],
    );
    const r2 = await replies('recorder', m);
    expect(r2.recipients).toEqual([{ address: 'sescase10227@mau.test', repliedAt: expect.any(String), conversationId: r1.recipients[0]!.conversationId }]);
    const f2 = await factsOf('recorder', m);
    expect(f2.replies).toHaveLength(1);
    expect(f2.replies[0]?.address).toBe('sescase10227@mau.test');
  });

  // #10227 (2): filter platform-removed messages and resolve equal-timestamp ties deterministically by highest message id in meetings.followup.replies.
  it('excludes platform-removed replies and breaks equal-timestamp ties by highest message id in meetings.followup.replies (#10227)', async () => {
    const m = await seedMeeting();
    const mailVer = await seedSentMail(m, 'rmver10227@mau.test');
    const mailUnv = await seedSentMail(m, 'rmunv10227@mau.test');
    await deliver(raw({ from: 'rmver10227@mau.test', to: inboxAddress, inReplyTo: mailVer.messageId, references: mailVer.messageId }));
    await deliver(raw({ from: 'rmunv10227@mau.test', to: inboxAddress, inReplyTo: mailUnv.messageId, references: mailUnv.messageId, auth: 'none' }));

    const before = await replies('recorder', m);
    expect(before.unverified).toBe(1);
    expect(before.recipients.find((r) => r.address === 'rmver10227@mau.test')?.repliedAt).toEqual(expect.any(String));

    await sql(
      "UPDATE ludy_kernel.conversation_message SET platform_removed_at = now(), body = '', attachments = '{}' WHERE org_id = $1 AND direction = 'in' AND (email_refs @> ARRAY[$2]::text[] OR email_refs @> ARRAY[$3]::text[])",
      [orgId, mailVer.messageId, mailUnv.messageId],
    );
    const after = await replies('recorder', m);
    expect(after.unverified).toBe(0);
    expect(after.recipients).toEqual([
      { address: 'rmunv10227@mau.test', repliedAt: null, conversationId: null },
      { address: 'rmver10227@mau.test', repliedAt: null, conversationId: null },
    ]);

    // Equal-timestamp tie across two distinct conversations of the same recipient: highest m.id wins deterministically.
    const mTie = await seedMeeting();
    const tieMail1 = await seedSentMail(mTie, 'tie10227@mau.test');
    const tieMail2 = await seedSentMail(mTie, 'tie10227@mau.test');
    await deliver(raw({ from: 'tie10227@mau.test', to: inboxAddress, inReplyTo: tieMail1.messageId, references: tieMail1.messageId }));
    await deliver(raw({ from: 'tie10227@mau.test', to: inboxAddress, inReplyTo: tieMail2.messageId, references: tieMail2.messageId }));
    const tiedRows = await sql<{ id: string; conversation_id: string }>(
      "SELECT id, conversation_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND direction = 'in' AND (email_refs @> ARRAY[$2]::text[] OR email_refs @> ARRAY[$3]::text[]) ORDER BY id DESC",
      [orgId, tieMail1.messageId, tieMail2.messageId],
    );
    expect(tiedRows).toHaveLength(2);
    expect(tiedRows[0]!.conversation_id).not.toBe(tiedRows[1]!.conversation_id);
    await sql(
      "UPDATE ludy_kernel.conversation_message SET received_at = now() + interval '2 seconds' WHERE org_id = $1 AND id = ANY($2::uuid[])",
      [orgId, tiedRows.map((row) => row.id)],
    );
    const tieRes = await replies('recorder', mTie);
    expect(tieRes.recipients[0]?.conversationId).toBe(tiedRows[0]!.conversation_id);
  });

  // #10227 (3): case-insensitive identity lookup, accurate inboxAccess on 0-mail meetings, and ignoring blank provider_message_id matchers.
  it('matches mixed-case Inbox identities, checks inboxAccess when zero mails exist, and skips blank provider_message_id matchers (#10227)', async () => {
    const mZeroPlain = await seedMeeting('plain');
    expect(await replies('plain', mZeroPlain)).toEqual({ meetingId: mZeroPlain, recipients: [], unverified: 0, inboxAccess: false });
    const mZeroAdmin = await seedMeeting('recorder');
    expect(await replies('recorder', mZeroAdmin)).toEqual({ meetingId: mZeroAdmin, recipients: [], unverified: 0, inboxAccess: true });

    const mCase = await seedMeeting();
    await seedActionItem(mCase, 'Xác nhận lịch nghiệm thu');
    const mailCase = await seedSentMail(mCase, 'mixedcase10227@mau.test');
    await deliver(raw({ from: 'mixedcase10227@mau.test', to: inboxAddress, inReplyTo: mailCase.messageId, references: mailCase.messageId, body: 'Anh đồng ý lịch nghiệm thu.' }));
    await sql(
      "UPDATE ludy_kernel.conversation_identity SET external_user_id = '  MixedCase10227@Mau.Test  ' WHERE org_id = $1 AND provider = 'email' AND external_user_id = 'mixedcase10227@mau.test'",
      [orgId],
    );
    const caseReplies = await replies('recorder', mCase);
    expect(caseReplies.recipients).toEqual([{ address: 'mixedcase10227@mau.test', repliedAt: expect.any(String), conversationId: expect.any(String) }]);
    const caseFacts = await factsOf('recorder', mCase);
    expect(caseFacts.replies).toHaveLength(1);
    expect(caseFacts.replies[0]?.address).toBe('mixedcase10227@mau.test');

    // A blank/whitespace provider_message_id must not generate a bogus SES regex matching empty-local-part refs.
    const mBlank = await seedMeeting();
    await seedActionItem(mBlank, 'Kiểm tra mã nhà cung cấp rỗng');
    await seedSentMail(mBlank, 'blank10227@mau.test', { provider: 'ses', providerId: '   ' });
    await deliver(raw({ from: 'blank10227@mau.test', to: inboxAddress, body: 'Thư không liên quan' }));
    await sql(
      `UPDATE ludy_kernel.conversation_message m
          SET email_refs = ARRAY['<@eu-west-1.amazonses.com>', '<   @eu-west-1.amazonses.com>']::text[]
         FROM ludy_kernel.conversation c
         JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
        WHERE m.org_id = $1 AND c.org_id = m.org_id AND c.id = m.conversation_id
          AND i.external_user_id = 'blank10227@mau.test' AND m.direction = 'in'`,
      [orgId],
    );
    expect(await replies('recorder', mBlank)).toEqual({
      meetingId: mBlank,
      recipients: [{ address: 'blank10227@mau.test', repliedAt: null, conversationId: null }],
      unverified: 0,
      inboxAccess: true,
    });
    expect(await factsOf('recorder', mBlank)).toMatchObject({ inboxAccess: true, items: [], replies: [] });
  });

  // #10227 (4a): prevent FOLLOWUP_REPLY_MESSAGES_MAX cap starvation when 10+ addresses have newer itemIds: [] replies above older item-carrying replies alongside direct answers.
  it('prevents cap starvation by prioritizing direct item replies ahead of retraction bundles (#10227)', async () => {
    const fingerprint = async (id: string): Promise<string> => {
      const row = (await sql<{ title: string; who_drafted: string | null; when_drafted: string | null }>('SELECT title, who_drafted, when_drafted FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, id]))[0]!;
      return sha256Hex(JSON.stringify([row.title, row.who_drafted ?? '', row.when_drafted ?? ''])).slice(0, 32);
    };

    const mMix = await seedMeeting();
    const itemMix = await seedActionItem(mMix, 'Gửi phụ lục hợp đồng đợt 2');
    const fpMix = await fingerprint(itemMix);
    const stalePayload = JSON.stringify({ style: 'personal_note', lang: 'vi', org: 'Ludy', batch: randomUUID(), body: 'Thư cũ.', stamp: [{ id: itemMix, fp: '0'.repeat(32) }] });
    const freshPayload = JSON.stringify({ style: 'personal_note', lang: 'vi', org: 'Ludy', batch: randomUUID(), body: 'Thư hiện tại.', stamp: [{ id: itemMix, fp: fpMix }] });

    const directMails = Array.from({ length: 2 }, (_, i) => ({
      addr: `direct10227-${i}@mau.test`,
      messageId: `<fu-${randomUUID()}@ludy.test>`,
      offsetSec: 10 + i,
      body: `Khách trực tiếp ${i} đồng ý phụ lục.`,
    }));
    const retractPairs = Array.from({ length: 10 }, (_, i) => ({
      addr: `retract10227-${i}@mau.test`,
      currentId: `<fu-${randomUUID()}@ludy.test>`,
      staleId: `<fu-${randomUUID()}@ludy.test>`,
      currentOffsetSec: 20 + i,
      staleOffsetSec: 50 + i,
      currentBody: `Khách ${i} đồng ý ban đầu.`,
      staleBody: `Khách ${i} rút lại ý kiến.`,
    }));

    // Bulk-seed all sent mails in one connection to avoid per-row TCP handshakes.
    await admin(async (c) => {
      for (const d of directMails) {
        await c.query(
          `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
           VALUES ($1, 'transactional', 'meetings.followup', $2, 'meetings.followup', $3, repeat('c', 64), 'Tóm tắt', $4::jsonb, $5, 'queued')`,
          [orgId, mMix, d.addr, freshPayload, d.messageId],
        );
      }
      for (const p of retractPairs) {
        await c.query(
          `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
           VALUES ($1, 'transactional', 'meetings.followup', $2, 'meetings.followup', $3, repeat('c', 64), 'Tóm tắt', $4::jsonb, $5, 'queued'),
                  ($1, 'transactional', 'meetings.followup', $2, 'meetings.followup', $3, repeat('c', 64), 'Tóm tắt', $6::jsonb, $7, 'queued')`,
          [orgId, mMix, p.addr, freshPayload, p.currentId, stalePayload, p.staleId],
        );
      }
      await c.query("UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND source_id = $2", [orgId, mMix]);
      await c.query("UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now(), provider = 'other', provider_message_id = 'p-' || id::text WHERE org_id = $1 AND source_id = $2", [orgId, mMix]);
    });

    for (const d of directMails) {
      await deliver(raw({ from: d.addr, to: inboxAddress, inReplyTo: d.messageId, references: d.messageId, body: d.body }));
    }
    for (const p of retractPairs) {
      await deliver(raw({ from: p.addr, to: inboxAddress, inReplyTo: p.currentId, references: p.currentId, body: p.currentBody }));
      await deliver(raw({ from: p.addr, to: inboxAddress, inReplyTo: p.staleId, references: p.staleId, body: p.staleBody }));
    }

    await admin(async (c) => {
      for (const d of directMails) {
        await c.query(
          "UPDATE ludy_kernel.conversation_message SET received_at = now() + ($3 * interval '1 second') WHERE org_id = $1 AND direction = 'in' AND email_refs @> ARRAY[$2]::text[]",
          [orgId, d.messageId, d.offsetSec],
        );
      }
      for (const p of retractPairs) {
        await c.query(
          "UPDATE ludy_kernel.conversation_message SET received_at = now() + ($3 * interval '1 second') WHERE org_id = $1 AND direction = 'in' AND email_refs @> ARRAY[$2]::text[]",
          [orgId, p.currentId, p.currentOffsetSec],
        );
        await c.query(
          "UPDATE ludy_kernel.conversation_message SET received_at = now() + ($3 * interval '1 second') WHERE org_id = $1 AND direction = 'in' AND email_refs @> ARRAY[$2]::text[]",
          [orgId, p.staleId, p.staleOffsetSec],
        );
      }
    });

    const mixFacts = await factsOf('recorder', mMix);
    expect(mixFacts.items.map((i) => i.id)).toEqual([itemMix]);
    expect(mixFacts.replies).toHaveLength(10);
    expect(mixFacts.repliesCut).toBe(12);
    // Both direct 1-slot addresses are prioritized ahead of 2-slot retraction bundles.
    expect(mixFacts.replies.filter((r) => r.address === 'direct10227-0@mau.test')).toHaveLength(1);
    expect(mixFacts.replies.filter((r) => r.address === 'direct10227-1@mau.test')).toHaveLength(1);
    // Every selected retract address keeps both its newer itemIds: [] reply and its older item-carrying reply; no orphan itemIds: [] entries.
    const byAddrMix = new Map<string, FollowupReplyFacts['replies']>();
    for (const r of mixFacts.replies) {
      const list = byAddrMix.get(r.address) ?? [];
      list.push(r);
      byAddrMix.set(r.address, list);
    }
    for (const [addr, list] of byAddrMix) {
      if (addr.startsWith('retract10227-')) {
        expect(list).toHaveLength(2);
        expect(list[0]!.itemIds).toEqual([]);
        expect(list[1]!.itemIds).toEqual([itemMix]);
        expect(Date.parse(list[0]!.receivedAt)).toBeGreaterThan(Date.parse(list[1]!.receivedAt));
      }
    }
  }, 60_000);

  // #10227 (4b): when all 10+ addresses have newer itemIds: [] replies above older item-carrying replies, select complete retraction+item bundles without starvation and preserve retraction safety end-to-end.
  it('selects complete retraction+item bundles without starvation when every address has a newer retraction (#10227)', async () => {
    const fingerprint = async (id: string): Promise<string> => {
      const row = (await sql<{ title: string; who_drafted: string | null; when_drafted: string | null }>('SELECT title, who_drafted, when_drafted FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, id]))[0]!;
      return sha256Hex(JSON.stringify([row.title, row.who_drafted ?? '', row.when_drafted ?? ''])).slice(0, 32);
    };

    const mAll = await seedMeeting();
    const itemAll = await seedActionItem(mAll, 'Chốt tiến độ bàn giao');
    const fpAll = await fingerprint(itemAll);
    const freshPayload = JSON.stringify({ style: 'personal_note', lang: 'vi', org: 'Ludy', batch: randomUUID(), body: 'Thư hiện tại.', stamp: [{ id: itemAll, fp: fpAll }] });
    const stalePayload = JSON.stringify({ style: 'personal_note', lang: 'vi', org: 'Ludy', batch: randomUUID(), body: 'Thư cũ.', stamp: [{ id: itemAll, fp: '0'.repeat(32) }] });

    const bundlePairs = Array.from({ length: 10 }, (_, i) => ({
      addr: `bundle10227-${i}@mau.test`,
      currentId: `<fu-${randomUUID()}@ludy.test>`,
      staleId: `<fu-${randomUUID()}@ludy.test>`,
      currentOffsetSec: 10 + i,
      staleOffsetSec: 40 + i,
      currentBody: `Khách gói ${i} xác nhận tiến độ bàn giao.`,
      staleBody: `Khách gói ${i} tạm hoãn lại nhé.`,
    }));

    await admin(async (c) => {
      for (const p of bundlePairs) {
        await c.query(
          `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
           VALUES ($1, 'transactional', 'meetings.followup', $2, 'meetings.followup', $3, repeat('c', 64), 'Tóm tắt', $4::jsonb, $5, 'queued'),
                  ($1, 'transactional', 'meetings.followup', $2, 'meetings.followup', $3, repeat('c', 64), 'Tóm tắt', $6::jsonb, $7, 'queued')`,
          [orgId, mAll, p.addr, freshPayload, p.currentId, stalePayload, p.staleId],
        );
      }
      await c.query("UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND source_id = $2", [orgId, mAll]);
      await c.query("UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now(), provider = 'other', provider_message_id = 'p-' || id::text WHERE org_id = $1 AND source_id = $2", [orgId, mAll]);
    });

    for (const p of bundlePairs) {
      await deliver(raw({ from: p.addr, to: inboxAddress, inReplyTo: p.currentId, references: p.currentId, body: p.currentBody }));
      await deliver(raw({ from: p.addr, to: inboxAddress, inReplyTo: p.staleId, references: p.staleId, body: p.staleBody }));
    }

    await admin(async (c) => {
      for (const p of bundlePairs) {
        await c.query(
          "UPDATE ludy_kernel.conversation_message SET received_at = now() + ($3 * interval '1 second') WHERE org_id = $1 AND direction = 'in' AND email_refs @> ARRAY[$2]::text[]",
          [orgId, p.currentId, p.currentOffsetSec],
        );
        await c.query(
          "UPDATE ludy_kernel.conversation_message SET received_at = now() + ($3 * interval '1 second') WHERE org_id = $1 AND direction = 'in' AND email_refs @> ARRAY[$2]::text[]",
          [orgId, p.staleId, p.staleOffsetSec],
        );
      }
    });

    const allFacts = await factsOf('recorder', mAll);
    expect(allFacts.items.map((i) => i.id)).toEqual([itemAll]);
    expect(allFacts.replies).toHaveLength(10);
    expect(allFacts.repliesCut).toBe(10);
    const olderIdx = allFacts.replies.findIndex((r) => (r.itemIds?.length ?? 0) > 0);
    expect(olderIdx).toBeGreaterThanOrEqual(0);
    const olderReply = allFacts.replies[olderIdx]!;
    // Retraction safety end-to-end: trying to confirm via the older reply is dropped because the strictly newer retraction of the same address is present.
    const runner = replyRunner(() => JSON.stringify({ items: [{ n: 1, status: 'confirmed', r: olderIdx + 1, quote: olderReply.text }] }));
    const checked = await runMeetingFollowupReply(runner.deps, orgId, asUser('recorder'), mAll);
    expect(checked.state).toBe('checked');
    expect(checked.dropped).toBe(1);
    expect(checked.items[0]).toMatchObject({ itemId: itemAll, status: 'no_word', quote: null });
  }, 60_000);

  // #10227 (5): lock meeting row and re-verify retention under lock in meetings.followup.reply_start, and guard isConversationAutoDraftEnabled errors.
  it('locks the meeting row in reply_start to block retention races and guards auto_draft lookup errors (#10227)', async () => {
    const mLock = await seedMeeting();
    const locker = new pg.Client({ connectionString: adminUrl });
    await locker.connect();
    let settled = false;
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, mLock]);

      const startPromise = runtime.execute('meetings.followup.reply_start', { meetingId: mLock }, { actor: asUser('recorder'), orgId });
      void startPromise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );

      // Wait deterministically until reply_start blocks on the meeting row lock.
      const deadline = Date.now() + 5000;
      let waiting = false;
      while (Date.now() < deadline) {
        const rows = await sql<{ n: string }>(
          "SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'",
        );
        if (Number(rows[0]?.n ?? 0) > 0) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(waiting).toBe(true);
      expect(settled).toBe(false);

      // Expire text retention while holding the lock, then commit: reply_start must re-verify and reject with MEETING_NOT_FOUND.
      await locker.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, mLock]);
      await locker.query('COMMIT');

      expect(await refuses(startPromise)).toBe('MEETING_NOT_FOUND');
      const startedAudits = await sql<{ id: string }>(
        "SELECT id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.followup.reply_start' AND target_id = $2 AND outcome = 'ok'",
        [orgId, mLock],
      );
      expect(startedAudits).toEqual([]);
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      await locker.end();
    }

    // isConversationAutoDraftEnabled degrades DomainError(MODULE_OFF | FORBIDDEN) to false while propagating unexpected errors.
    const mGuard = await seedMeeting();
    let autoDraftMode: 'module_off' | 'forbidden' | 'domain_other' | 'unexpected' = 'module_off';
    const stubAutoDraft = defineQuery({
      name: 'kernel.conversation.auto_draft',
      input: z.strictObject({}),
      access: ['owner', 'admin', 'member', 'viewer'],
      handler: async () => {
        if (autoDraftMode === 'module_off') throw new DomainError('MODULE_OFF', 404, 'Module disabled');
        if (autoDraftMode === 'forbidden') throw new DomainError('FORBIDDEN', 403, 'Forbidden');
        if (autoDraftMode === 'domain_other') throw new DomainError('UPSTREAM_FAIL', 503, 'Upstream error');
        throw new Error('auto-draft boom');
      },
    });
    const guarded = new Runtime(createDb(pools[0]!), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: DOMAIN }).filter((q) => q.name !== 'kernel.conversation.auto_draft'), stubAutoDraft, ...meetingsQueries],
    });

    autoDraftMode = 'module_off';
    expect(await guarded.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId: mGuard }, { actor: asUser('recorder'), orgId })).toEqual({
      meetingId: mGuard,
      enabled: false,
      reason: 'auto_draft_off',
    });
    expect(await refuses(guarded.query('meetings.followup.reply_facts', { meetingId: mGuard }, { actor: asUser('recorder'), orgId }))).toBe('FOLLOWUP_REPLY_AUTO_DRAFT_OFF');
    expect(await refuses(guarded.execute('meetings.followup.reply_start', { meetingId: mGuard }, { actor: asUser('recorder'), orgId }))).toBe('FOLLOWUP_REPLY_AUTO_DRAFT_OFF');

    autoDraftMode = 'forbidden';
    expect(await guarded.query<FollowupReplyStatus>('meetings.followup.reply_status', { meetingId: mGuard }, { actor: asUser('recorder'), orgId })).toEqual({
      meetingId: mGuard,
      enabled: false,
      reason: 'auto_draft_off',
    });
    expect(await refuses(guarded.query('meetings.followup.reply_facts', { meetingId: mGuard }, { actor: asUser('recorder'), orgId }))).toBe('FOLLOWUP_REPLY_AUTO_DRAFT_OFF');
    expect(await refuses(guarded.execute('meetings.followup.reply_start', { meetingId: mGuard }, { actor: asUser('recorder'), orgId }))).toBe('FOLLOWUP_REPLY_AUTO_DRAFT_OFF');

    autoDraftMode = 'domain_other';
    expect(await refuses(guarded.query('meetings.followup.reply_status', { meetingId: mGuard }, { actor: asUser('recorder'), orgId }))).toBe('UPSTREAM_FAIL');

    autoDraftMode = 'unexpected';
    expect(await refuses(guarded.query('meetings.followup.reply_status', { meetingId: mGuard }, { actor: asUser('recorder'), orgId }))).toBe('INTERNAL');
  });
});
