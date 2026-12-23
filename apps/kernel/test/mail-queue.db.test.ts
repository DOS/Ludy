// Queued mail, Email E1b (#548), on a real PostgreSQL 17: the worker's sweep finds what is due and puts it on the right
// queue; one send per attempt through external_call; the suppression list read again before a send; an unknown outcome
// left ambiguous, sent again only by a mailer that dedupes and never for marketing; a send lost with its worker
// recorded as ambiguous; mail off, a missing template and a refused recipient recorded as failures; the retention
// purge of addresses, subjects and merge data; and the commands and definers kept to the worker. Set
// LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createMailMessage, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, defineCommand, type UserActor } from '@ludy/kernel-runtime';
import { createLogProvider, createPostmarkProvider, type MailProvider, type OutboundMail, type SendResult } from '@ludy/mail';
import { MAIL_BULK_QUEUE, MAIL_SEND_QUEUE, purgeMail, runMailJob, sweepMail, type MailJob, type MailTemplates } from '../src/mail-queue.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// A command that queues a mail the way a module does: the row 'queued', with its merge data.
const queueTest = defineCommand({
  sideEffect: 'none',
  name: 'kernel.mail_test.queue',
  input: z.object({ to: z.string(), stream: z.enum(['system', 'transactional', 'marketing']), template: z.string().optional() }),
  risk: 'R1',
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx, input) =>
    createMailMessage(ctx, {
      stream: input.stream,
      source: 'kernel.mail_test.queue',
      templateKey: input.template ?? 'kernel.mail_test',
      to: input.to,
      subject: 'Báo cáo tuần',
      payload: { reach: 1200 },
      status: 'queued',
    }),
});

const TEMPLATES: MailTemplates = {
  'kernel.mail_test': {
    render: async ({ subject, payload, publicUrl }) =>
      typeof payload.reach === 'number' ? { subject: subject ?? 'Báo cáo', text: `Tiếp cận ${payload.reach}\n${publicUrl}`, html: `<p>Tiếp cận ${payload.reach}</p>` } : null,
  },
};

// A mailer that answers from a script and keeps what it was given.
function scripted(answers: SendResult[], safety: MailProvider['sendRetrySafety'] = 'never') {
  const sent: OutboundMail[] = [];
  const mailer: MailProvider = {
    name: 'resend',
    enabled: true,
    sendRetrySafety: safety,
    send: async (mail) => {
      sent.push(mail);
      return answers.shift() ?? { status: 'accepted', providerMessageId: `em_${randomUUID()}` };
    },
  };
  return { mailer, sent };
}

suite('queued mail (#548)', () => {
  const dbName = `ludy_test_mail_queue_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let orgId = '';
  let otherOrgId = '';
  let owner: UserActor;

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  // Moves a row's clock back past the guards (they keep created_at and started_at fixed).
  const backdate = (statement: string, params: unknown[]) =>
    admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      await c.query(statement, params);
    });
  const actor = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', sessionId: randomUUID(), mfaAt: null });
  const queue = async (to: string, stream: 'system' | 'transactional' | 'marketing' = 'transactional', template?: string, org = orgId) =>
    String((await runtime.execute<{ id: string }>('kernel.mail_test.queue', { to, stream, ...(template ? { template } : {}) }, { actor: owner, orgId: org })).id);
  const deps = (mailer: MailProvider) => ({ runtime: workerRuntime, mailer, templates: TEMPLATES, publicUrl: 'https://ludy.example', bounceDomain: 'in.ludy.example', sleep: async () => {} });
  const row = (id: string) =>
    admin(
      async (c) =>
        (
          await c.query<{ status: string; attempts: number; provider_message_id: string | null; error_code: string | null; to_address: string | null; subject: string | null; payload: unknown; to_hash: string }>(
            'SELECT status, attempts, provider_message_id, error_code, to_address, subject, payload, to_hash FROM ludy_kernel.mail_message WHERE id = $1',
            [id],
          )
        ).rows[0],
    );
  const calls = (id: string) =>
    admin(async (c) => (await c.query<{ key: string; state: string; error_kind: string | null }>('SELECT key, state, error_kind FROM ludy_kernel.external_call WHERE key LIKE $1 ORDER BY key', [`mail:${id}:%`])).rows);
  // The sweep with a stand-in for pg-boss.
  async function sweep(mailer: MailProvider) {
    const jobs: { queue: string; data: MailJob }[] = [];
    await sweepMail({ send: async (q, data) => jobs.push({ queue: q, data }) }, workerDb, workerRuntime, mailer);
    return jobs;
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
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
    db = createDb(pool);
    workerDb = createDb(workerPool);
    const registry = { commands: [...kernelCommands, queueTest], queries: kernelQueries({ inboundDomain: null }) };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
    owner = actor(await upsertIdentity(db, { issuer: 'mail-queue', subject: `owner-${randomUUID()}`, email: `owner-${dbName}@mail.test`, name: null }));
    orgId = (await createOrg(runtime, owner, 'Công ty Hàng đợi')).orgId;
    otherOrgId = (await createOrg(runtime, owner, 'Công ty Khác')).orgId;
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  // #886: the operator's mail switch holds every org's mail; it stays queued and goes out once released.
  it('holds queued mail while the deployment-wide mail switch is engaged, and sends it once released', async () => {
    const id = await queue('giu@example.vn', 'transactional');
    const { mailer, sent } = scripted([{ status: 'accepted', providerMessageId: 'em_held' }]);
    const set = (engaged: boolean) => admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('mail', $1, 'diễn tập', 'ops')`, [engaged]));
    await set(true);
    try {
      expect(await sweep(mailer)).toEqual([]);
      // A job queued before the switch went on leaves the mail untouched.
      expect(await runMailJob({ ...deps(mailer), workerDb }, { orgId, messageId: id })).toEqual({ action: 'none', reason: 'held' });
      expect(sent).toHaveLength(0);
      expect(await row(id)).toMatchObject({ status: 'queued', attempts: 0 });
    } finally {
      await set(false);
    }
    expect((await sweep(mailer)).map((j) => j.data.messageId)).toContain(id);
    expect(await runMailJob({ ...deps(mailer), workerDb }, { orgId, messageId: id })).toEqual({ action: 'recorded', outcome: 'sent', code: null });
    expect(sent).toHaveLength(1);
  });

  it('queues due mail by stream and sends each once, rendered, through one external call', async () => {
    const invoice = await queue('Khach@Example.vn ', 'transactional');
    const campaign = await queue('ban@example.vn', 'marketing');
    const { mailer, sent } = scripted([{ status: 'accepted', providerMessageId: 'em_1' }]);
    const jobs = await sweep(mailer);
    expect(jobs.filter((j) => [invoice, campaign].includes(j.data.messageId))).toEqual([
      { queue: MAIL_SEND_QUEUE, data: { orgId, messageId: invoice } },
      { queue: MAIL_BULK_QUEUE, data: { orgId, messageId: campaign } },
    ]);

    expect(await runMailJob(deps(mailer), { orgId, messageId: invoice })).toEqual({ action: 'recorded', outcome: 'sent', code: null });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'khach@example.vn', subject: 'Báo cáo tuần', text: 'Tiếp cận 1200\nhttps://ludy.example' });
    expect(sent[0]?.messageId).toMatch(/^<[0-9a-f-]{36}@ludy\.invalid>$/);
    expect(sent[0]?.returnPath).toMatch(/^bounce\+[^@]+@in\.ludy\.example$/);
    expect(await row(invoice)).toMatchObject({ status: 'sent', attempts: 1, provider_message_id: 'em_1', error_code: null });
    expect(await calls(invoice)).toEqual([{ key: `mail:${invoice}:1`, state: 'succeeded', error_kind: null }]);
    // A second job for the same mail (a retried job, a duplicate) sends nothing, and the sweep no longer finds it.
    expect(await runMailJob(deps(mailer), { orgId, messageId: invoice })).toEqual({ action: 'none', reason: 'SENT' });
    expect(sent).toHaveLength(1);
    expect((await sweep(mailer)).map((j) => j.data.messageId)).not.toContain(invoice);
    // A job naming another org finds nothing there.
    expect(await runMailJob(deps(mailer), { orgId: otherOrgId, messageId: campaign })).toEqual({ action: 'none', reason: 'NOT_FOUND' });
  });

  it('puts a campaign behind every other mail in a pass, and takes an unsendable mail out of the queue', async () => {
    const campaign = [await queue('a@example.vn', 'marketing'), await queue('b@example.vn', 'marketing'), await queue('c@example.vn', 'marketing')];
    const invoice = await queue('hoa-don@example.vn', 'transactional');
    const { rows } = await workerPool.query<{ message_id: string }>('SELECT message_id FROM ludy_kernel.mail_queued_due(2, 600, false)');
    const due = rows.map((r) => r.message_id);
    expect(due).toContain(invoice);
    expect(due.filter((id) => campaign.includes(id)).length).toBeLessThan(2);

    // A queued mail that lost its address (an erasure) fails once instead of coming back every pass.
    await backdate('UPDATE ludy_kernel.mail_message SET to_address = NULL WHERE id = $1', [invoice]);
    const { mailer, sent } = scripted([]);
    expect(await runMailJob(deps(mailer), { orgId, messageId: invoice })).toEqual({ action: 'none', reason: 'NO_ADDRESS' });
    expect(sent).toHaveLength(0);
    expect(await row(invoice)).toMatchObject({ status: 'failed', error_code: 'NO_ADDRESS' });
    for (const id of campaign) await runMailJob(deps(mailer), { orgId, messageId: id });
  });

  it('reads the suppression list again before a send', async () => {
    const id = await queue('da-chan@example.vn');
    await runtime.execute('kernel.mail.suppression.add', { email: 'da-chan@example.vn', scope: 'all' }, { actor: owner, orgId });
    const { mailer, sent } = scripted([]);
    expect(await runMailJob(deps(mailer), { orgId, messageId: id })).toEqual({ action: 'suppressed' });
    expect(sent).toHaveLength(0);
    expect(await row(id)).toMatchObject({ status: 'suppressed', attempts: 0 });
    expect(await calls(id)).toEqual([]);
  });

  it('leaves an unknown outcome ambiguous, sends it again only through a mailer that dedupes, and never for marketing', async () => {
    const id = await queue('mo-ho@example.vn');
    const news = await queue('tin@example.vn', 'marketing');
    const unknown = scripted([{ status: 'unknown', code: 'http_502' }, { status: 'unknown', code: 'http_502' }]);
    expect(await runMailJob(deps(unknown.mailer), { orgId, messageId: id })).toEqual({ action: 'recorded', outcome: 'ambiguous', code: 'HTTP_502' });
    expect(await runMailJob(deps(unknown.mailer), { orgId, messageId: news })).toMatchObject({ outcome: 'ambiguous' });
    expect(await calls(id)).toEqual([{ key: `mail:${id}:1`, state: 'ambiguous', error_kind: 'unknown' }]);
    await backdate("UPDATE ludy_kernel.mail_message SET updated_at = now() - interval '10 minutes' WHERE id = ANY ($1)", [[id, news]]);

    // SMTP cannot dedupe: nothing is sent again, and a job that runs anyway is refused.
    const smtp = scripted([], 'never');
    expect((await sweep(smtp.mailer)).map((j) => j.data.messageId)).not.toContain(id);
    expect(await runMailJob(deps(smtp.mailer), { orgId, messageId: id })).toEqual({ action: 'none', reason: 'NOT_REPEATABLE' });

    // A mailer that dedupes on the Message-ID sends the transactional mail again, as attempt 2; marketing stays.
    const resend = scripted([{ status: 'accepted', providerMessageId: 'em_2' }], 'idempotent');
    const again = (await sweep(resend.mailer)).map((j) => j.data.messageId);
    expect(again).toContain(id);
    expect(again).not.toContain(news);
    expect(await runMailJob(deps(resend.mailer), { orgId, messageId: id })).toMatchObject({ outcome: 'sent' });
    expect(resend.sent[0]?.messageId).toBe(unknown.sent[0]?.messageId);
    expect(await row(id)).toMatchObject({ status: 'sent', attempts: 2, provider_message_id: 'em_2' });
    expect(await runMailJob(deps(resend.mailer), { orgId, messageId: news })).toEqual({ action: 'none', reason: 'MARKETING_NOT_REPEATED' });
  });

  // #12233: after a switch of the platform's provider, begin refuses the old provider's ambiguous mail and leaves it as it is, so the scan must not
  // offer it: 200 such rows would fill every pass.
  it('does not offer an ambiguous mail of the previous platform provider, which would fill the pass', async () => {
    const legacy = await queue('nha-cung-cap-cu@example.vn');
    const current = await queue('nha-cung-cap-moi@example.vn');
    const ses = { ...scripted([{ status: 'unknown', code: 'http_502' }]).mailer, name: 'ses' };
    expect(await runMailJob(deps(ses), { orgId, messageId: legacy })).toMatchObject({ outcome: 'ambiguous' });
    const lost = scripted([{ status: 'unknown', code: 'http_502' }], 'idempotent');
    expect(await runMailJob(deps(lost.mailer), { orgId, messageId: current })).toMatchObject({ outcome: 'ambiguous' });
    await backdate("UPDATE ludy_kernel.mail_message SET updated_at = now() - interval '10 minutes' WHERE id = ANY ($1)", [[legacy, current]]);
    // The oldest due mail of the database, so a pass of one row shows whether it takes the place of another.
    await backdate("UPDATE ludy_kernel.mail_message SET created_at = now() - interval '2 days' WHERE id = $1", [legacy]);

    const resend = scripted([], 'idempotent');
    const due = (await sweep(resend.mailer)).map((j) => j.data.messageId);
    expect(due).toContain(current);
    expect(due).not.toContain(legacy);
    expect(await runMailJob(deps(resend.mailer), { orgId, messageId: legacy })).toEqual({ action: 'none', reason: 'PROVIDER_CHANGED' });
    expect(resend.sent).toHaveLength(0);

    const first = async (provider: string) => {
      const client = await workerPool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT pg_catalog.set_config('ludy.platform_mail_provider', $1, true)", [provider]);
        return (await client.query<{ message_id: string }>('SELECT message_id FROM ludy_kernel.mail_queued_due(1, 600, true)')).rows.map((r) => r.message_id);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    expect(await first('resend')).not.toContain(legacy);
    // The provider it was sent through, and a worker of the previous release (which names none), still find it.
    expect(await first('ses')).toEqual([legacy]);
    expect(await first('')).toEqual([legacy]);
  });

  // A quote's PDF (#2695) is rendered by the template at each send and is bytes: a transient refusal inside one attempt and a second attempt after an
  // unknown outcome both carry the same bytes, and the mail is sent once.
  it('carries a bytes attachment, the same bytes, through a retry inside an attempt and through a second attempt', async () => {
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x00, 0xff, 0x80]);
    const templates: MailTemplates = {
      ...TEMPLATES,
      'kernel.mail_test_pdf': { render: async ({ subject }) => ({ subject: subject ?? 'Báo giá', text: 'Báo giá đính kèm', html: '<p>Báo giá đính kèm</p>', attachments: [{ filename: 'bao-gia.pdf', contentType: 'application/pdf', content: new Uint8Array(pdf) }] }) },
    };
    const withTemplates = (mailer: MailProvider) => ({ ...deps(mailer), templates });
    const id = await queue('khach@example.vn', 'transactional', 'kernel.mail_test_pdf');
    // Attempt 1: a transient refusal, then the provider takes it; both sends carry the file.
    const first = scripted([{ status: 'rejected', error: 'transient', code: 'http_503' }, { status: 'accepted', providerMessageId: 'em_pdf' }], 'idempotent');
    expect(await runMailJob(withTemplates(first.mailer), { orgId, messageId: id })).toMatchObject({ outcome: 'sent' });
    expect(first.sent).toHaveLength(2);
    for (const mail of first.sent) {
      expect(mail.attachments).toHaveLength(1);
      expect(mail.attachments?.[0]).toMatchObject({ filename: 'bao-gia.pdf', contentType: 'application/pdf' });
      expect(Buffer.from(mail.attachments?.[0]?.content as Uint8Array)).toEqual(Buffer.from(pdf));
    }
    expect(await row(id)).toMatchObject({ status: 'sent', attempts: 1, provider_message_id: 'em_pdf' });
    expect(await calls(id)).toEqual([{ key: `mail:${id}:1`, state: 'succeeded', error_kind: null }]);
    // A second job for a mail already sent sends nothing more.
    const again = scripted([], 'idempotent');
    expect(await runMailJob(withTemplates(again.mailer), { orgId, messageId: id })).toEqual({ action: 'none', reason: 'SENT' });
    expect(again.sent).toHaveLength(0);
    // Attempt 2 after an unknown outcome: rendered again, the same bytes.
    const lost = await queue('khach2@example.vn', 'transactional', 'kernel.mail_test_pdf');
    const unknown = scripted([{ status: 'unknown', code: 'http_502' }], 'idempotent');
    expect(await runMailJob(withTemplates(unknown.mailer), { orgId, messageId: lost })).toMatchObject({ outcome: 'ambiguous' });
    await backdate("UPDATE ludy_kernel.mail_message SET updated_at = now() - interval '10 minutes' WHERE id = $1", [lost]);
    const retry = scripted([{ status: 'accepted', providerMessageId: 'em_pdf2' }], 'idempotent');
    expect(await runMailJob(withTemplates(retry.mailer), { orgId, messageId: lost })).toMatchObject({ outcome: 'sent' });
    expect(Buffer.from(retry.sent[0]?.attachments?.[0]?.content as Uint8Array)).toEqual(Buffer.from(unknown.sent[0]?.attachments?.[0]?.content as Uint8Array));
    expect(await row(lost)).toMatchObject({ status: 'sent', attempts: 2, provider_message_id: 'em_pdf2' });
  });

  it('records a send lost with its worker as ambiguous', async () => {
    const id = await queue('mat@example.vn');
    const begun = await workerRuntime.execute<{ action: string; attempt: number }>('kernel.mail.queue.begin', { messageId: id, provider: 'resend', safety: 'never' }, { actor: { type: 'system', component: 'kernel.mail' }, orgId });
    expect(begun).toMatchObject({ action: 'send', attempt: 1 });
    const { mailer } = scripted([]);
    // Not stale yet: left alone.
    await sweep(mailer);
    expect(await row(id)).toMatchObject({ status: 'sending' });
    await backdate("UPDATE ludy_kernel.external_call SET started_at = now() - interval '20 minutes' WHERE key = $1", [`mail:${id}:1`]);
    await sweep(mailer);
    expect(await row(id)).toMatchObject({ status: 'ambiguous', error_code: 'WORKER_LOST' });
    expect(await calls(id)).toEqual([{ key: `mail:${id}:1`, state: 'ambiguous', error_kind: 'unknown' }]);
  });

  it('records mail off, a missing template, bad merge data and a refused recipient as failures', async () => {
    const off = await queue('tat@example.vn');
    expect(await runMailJob(deps(createLogProvider(() => {})), { orgId, messageId: off })).toEqual({ action: 'recorded', outcome: 'failed', code: 'MAIL_OFF' });
    const unknownTemplate = await queue('mau@example.vn', 'transactional', 'kernel.mail_missing');
    const { mailer } = scripted([
      { status: 'rejected', error: 'transient', code: 'smtp_421' },
      { status: 'rejected', error: 'invalid_recipient', code: 'smtp_550' },
    ]);
    expect(await runMailJob(deps(mailer), { orgId, messageId: unknownTemplate })).toMatchObject({ outcome: 'failed', code: 'TEMPLATE_UNKNOWN' });
    // A busy server is asked again; a recipient it refuses stops the org's mail to the address.
    const refused = await queue('khong-co@example.vn');
    expect(await runMailJob(deps(mailer), { orgId, messageId: refused })).toEqual({ action: 'recorded', outcome: 'failed', code: 'SMTP_550' });
    expect(await calls(refused)).toEqual([{ key: `mail:${refused}:1`, state: 'failed', error_kind: 'bad_request' }]);
    const stop = await admin(async (c) => (await c.query<{ scope: string; reason: string }>('SELECT scope, reason FROM ludy_kernel.mail_suppression WHERE source_message_id = $1', [refused])).rows);
    expect(stop).toEqual([{ scope: 'all', reason: 'hard_bounce' }]);
    expect(await row(off)).toMatchObject({ status: 'failed', error_code: 'MAIL_OFF' });
  });

  it('scopes a Postmark broadcast-stream 406 suppression to marketing while keeping transactional mail deliverable (#11939)', async () => {
    const recipient = 'stream-scoped@example.vn';
    const seenStreams: string[] = [];
    const postmark = createPostmarkProvider({
      serverToken: 'pm-test-token-0123456789abcdef',
      from: 'noreply@mail.example.com',
      messageStream: 'outbound',
      broadcastMessageStream: 'broadcast',
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { MessageStream?: string };
        seenStreams.push(body.MessageStream ?? '');
        if (body.MessageStream === 'broadcast') {
          return Response.json({ ErrorCode: 406, Message: 'Inactive recipient' }, { status: 422 });
        }
        return Response.json({ MessageID: 'pm-tx-ok-1' }, { status: 200 });
      },
    });

    const marketingFirst = await queue(recipient, 'marketing');
    const marketingQueued = await queue(recipient, 'marketing');
    expect(await runMailJob(deps(postmark), { orgId, messageId: marketingFirst })).toEqual({
      action: 'recorded',
      outcome: 'failed',
      code: 'POSTMARK_422_406',
    });
    const suppressions = await admin(
      async (c) =>
        (await c.query<{ scope: string; reason: string }>('SELECT scope, reason FROM ludy_kernel.mail_suppression WHERE source_message_id = $1', [marketingFirst])).rows,
    );
    expect(suppressions).toEqual([{ scope: 'marketing', reason: 'provider' }]);

    // An already-queued marketing mail is suppressed before sending, and a newly queued one starts suppressed.
    expect(await runMailJob(deps(postmark), { orgId, messageId: marketingQueued })).toEqual({ action: 'suppressed' });
    const marketingAfter = await queue(recipient, 'marketing');
    expect(await row(marketingAfter)).toMatchObject({ status: 'suppressed', attempts: 0 });

    // A transactional mail (invoice/invite) to the same address still sends on the transactional stream.
    const transactional = await queue(recipient, 'transactional');
    expect(await runMailJob(deps(postmark), { orgId, messageId: transactional })).toEqual({
      action: 'recorded',
      outcome: 'sent',
      code: null,
    });
    expect(seenStreams).toEqual(['broadcast', 'outbound']);
  });

  it('drops addresses and subjects after 13 months and merge data 30 days after a final status, keeping the hash', async () => {
    const old = await queue('cu@example.vn');
    const recent = await queue('moi@example.vn');
    const { mailer } = scripted([]);
    await runMailJob(deps(mailer), { orgId, messageId: old });
    await runMailJob(deps(mailer), { orgId, messageId: recent });
    await backdate("UPDATE ludy_kernel.mail_message SET created_at = now() - interval '14 months', updated_at = now() - interval '31 days' WHERE id = $1", [old]);
    const before = await row(old);
    const cleared = await purgeMail(workerDb);
    expect(cleared['kernel.mail_message.address']).toBeGreaterThanOrEqual(1);
    expect(cleared['kernel.mail_message.payload']).toBeGreaterThanOrEqual(1);
    expect(await row(old)).toMatchObject({ to_address: null, subject: null, payload: null, to_hash: before?.to_hash, status: 'sent' });
    expect(await row(recent)).toMatchObject({ to_address: 'moi@example.vn', subject: 'Báo cáo tuần', payload: { reach: 1200 } });
  });

  it('keeps the queue commands to the worker and the definers to its role', async () => {
    const id = await queue('rieng@example.vn');
    for (const name of ['kernel.mail.queue.begin', 'kernel.mail.queue.record']) {
      const input = name.endsWith('begin') ? { messageId: id, provider: 'resend', safety: 'never' } : { messageId: id, attempt: 1, outcome: 'sent' };
      const refused = await runtime.execute(name, input, { actor: owner, orgId }).then(
        () => 'resolved',
        (error: unknown) => (error instanceof DomainError ? error.status : String(error)),
      );
      expect(refused).toBe(403);
    }
    const grants = await admin(
      async (c) =>
        (
          await c.query<{ routine_name: string; grantee: string }>(
            "SELECT routine_name, grantee FROM information_schema.role_routine_grants WHERE routine_schema = 'ludy_kernel' AND routine_name IN ('mail_queued_due', 'mail_retention_purge') AND grantee <> 'postgres' ORDER BY 1, 2",
          )
        ).rows,
    );
    expect(grants).toEqual([
      { routine_name: 'mail_queued_due', grantee: 'ludy_worker' },
      { routine_name: 'mail_retention_purge', grantee: 'ludy_worker' },
    ]);
    const app = new pg.Client({ connectionString: pool.options.connectionString });
    await app.connect();
    try {
      await expect(app.query('SELECT * FROM ludy_kernel.mail_queued_due(10, 600, true)')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await app.end();
    }
    expect(await row(id)).toMatchObject({ status: 'queued' });
  });
});
