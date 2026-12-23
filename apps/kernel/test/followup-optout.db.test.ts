// SPDX-License-Identifier: AGPL-3.0-only
// The opt-out of the follow-up email by reply on PostgreSQL 17 (#12178): `kernel.mail.reply_stop` puts a sender on the org's suppression list only for a reply whose first line is a stop word, that the receiving server vouched for, that
// is no auto-reply, and that names (Message-ID or the SES form) a follow-up mail of THIS org that went out to that very address. Everything else suppresses nothing, a second reply adds nothing, and only the system may run it.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the opt-out of the follow-up email by reply (#12178)', () => {
  const dbName = `ludy_test_followup_optout_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let runtime: Runtime;
  let orgId = '';
  let otherOrgId = '';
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

  // A mail of the org that went to `to`: by default a follow-up mail that was sent, with a Message-ID of its own.
  async function seedMail(org: string, to: string, over: { source?: string; status?: string; provider?: string; providerId?: string } = {}): Promise<{ id: string; header: string }> {
    const header = `<${randomUUID()}@ludy.test>`;
    const status = over.status ?? 'sent';
    const { rows } = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, message_id_header, status, provider, provider_message_id, sent_at)
       VALUES ($1, 'transactional', $2, $3, 'meetings.followup', $4, ludy_kernel.mail_address_hash($4), $5, $6, $7, $8, CASE WHEN $6 IN ('sent', 'delivered', 'bounced', 'complained') THEN now() ELSE NULL END) RETURNING id`,
      [org, over.source ?? 'meetings.followup', randomUUID(), to, header, status, over.provider ?? null, over.providerId ?? null],
    );
    return { id: rows[0]!.id, header };
  }
  const stop = (over: Record<string, unknown> = {}, org = orgId) =>
    runtime.execute<{ outcome: string }>('kernel.mail.reply_stop', { sender: 'khach@khachhang.test', refs: [], text: 'STOP', verified: true, autoReply: false, ...over }, { actor: SYSTEM, orgId: org });
  const suppressions = (address: string, org = orgId) =>
    sqlAdmin<{ scope: string; reason: string; source_message_id: string | null; lifted_at: Date | null }>(
      'SELECT scope, reason, source_message_id, lifted_at FROM ludy_kernel.mail_suppression WHERE org_id = $1 AND to_hash = ludy_kernel.mail_address_hash($2) ORDER BY created_at',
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw' });
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    pool = createPool({ connectionString: url.toString(), max: 4 });
    runtime = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    for (const key of ['owner', 'other']) {
      users[key] = await upsertIdentity(createDb(pool), { issuer: 'optout', subject: key, email: `${key}@optout.test`, name: null });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Tiên Phong')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('other'), 'Công ty Khác')).orgId;
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('suppresses the sender of a stop reply that names the follow-up mail it answers, once, pointing at that mail', async () => {
    const mail = await seedMail(orgId, 'khach@khachhang.test');
    // The words are read case-folded, whatever the polite words around them, and the sender's address in any case.
    expect(await stop({ refs: ['<khac@x.test>', mail.header.toUpperCase()], text: 'Xin DỪNG gửi thư nhé ạ', sender: 'Khach@KhachHang.test' })).toEqual({ outcome: 'applied' });
    const rows = await suppressions('khach@khachhang.test');
    expect(rows).toEqual([{ scope: 'all', reason: 'unsubscribe_all', source_message_id: mail.id, lifted_at: null }]);
    // A second reply, or the same one redelivered, adds nothing.
    expect(await stop({ refs: [mail.header], text: 'STOP' })).toEqual({ outcome: 'already' });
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
    expect(await stop({ sender: 'ses@khachhang.test', refs: ['<0102abcdef-0000-1111-2222-333344445555-000000@eu-west-1.amazonses.com>'], text: 'unsubscribe' })).toEqual({ outcome: 'applied' });
    expect((await suppressions('ses@khachhang.test'))[0]?.source_message_id).toBe(mail.id);
  });

  it('suppresses nothing for a reply that is no stop, however it mentions stopping, or whose stop is not on the first line of the sender\'s own words', async () => {
    const mail = await seedMail(orgId, 'honest@khachhang.test');
    for (const text of ['Cảm ơn bạn', 'không dừng được', 'đừng dừng lại', "please don't stop", 'stop by tomorrow', 'Chào bạn,\nDừng', 'OK\n\nOn Mon, 5 Jan 2026 at 09:00, A wrote:\n> STOP', 'OK\n> Reply to this email to stop receiving follow-up emails.', 'Dừng lại', '']) {
      expect(await stop({ sender: 'honest@khachhang.test', refs: [mail.header], text }), JSON.stringify(text)).toEqual({ outcome: 'not_stop' });
    }
    expect(await suppressions('honest@khachhang.test')).toEqual([]);
  });

  it('suppresses nothing for a stop the receiving server did not vouch for, or that is an auto-reply', async () => {
    const mail = await seedMail(orgId, 'auth@khachhang.test');
    expect(await stop({ sender: 'auth@khachhang.test', refs: [mail.header], verified: false })).toEqual({ outcome: 'unverified' });
    expect(await stop({ sender: 'auth@khachhang.test', refs: [mail.header], autoReply: true })).toEqual({ outcome: 'auto_reply' });
    expect(await suppressions('auth@khachhang.test')).toEqual([]);
  });

  it('suppresses nothing for a stop from another address than the one the mail went to, or that names no mail of the org', async () => {
    const mail = await seedMail(orgId, 'owner-of-mail@khachhang.test');
    // Someone else who learned the Message-ID (a forward, a copy) cannot stop the recipient's mail.
    expect(await stop({ sender: 'someone-else@khachhang.test', refs: [mail.header] })).toEqual({ outcome: 'no_mail' });
    expect(await stop({ sender: 'owner-of-mail@khachhang.test', refs: ['<khong-co@ludy.test>'] })).toEqual({ outcome: 'no_mail' });
    expect(await stop({ sender: 'owner-of-mail@khachhang.test', refs: [] })).toEqual({ outcome: 'no_mail' });
    expect(await suppressions('owner-of-mail@khachhang.test')).toEqual([]);
    expect(await suppressions('someone-else@khachhang.test')).toEqual([]);
  });

  it('answers only for a mail of the follow-up source that went out, in the same org', async () => {
    const other = await seedMail(orgId, 'other-source@khachhang.test', { source: 'kernel.conversation.reply' });
    expect(await stop({ sender: 'other-source@khachhang.test', refs: [other.header] })).toEqual({ outcome: 'no_mail' });
    for (const status of ['queued', 'sending', 'bounced', 'failed', 'suppressed']) {
      const address = `${status}@khachhang.test`;
      const mail = await seedMail(orgId, address, { status });
      expect(await stop({ sender: address, refs: [mail.header] }), status).toEqual({ outcome: 'no_mail' });
      expect(await suppressions(address), status).toEqual([]);
    }
    // A mail of another org with the same address and Message-ID stops nothing here, and a stop in this org does not reach the other.
    const theirs = await seedMail(otherOrgId, 'cross@khachhang.test');
    expect(await stop({ sender: 'cross@khachhang.test', refs: [theirs.header] }, orgId)).toEqual({ outcome: 'no_mail' });
    expect(await suppressions('cross@khachhang.test', orgId)).toEqual([]);
    expect(await stop({ sender: 'cross@khachhang.test', refs: [theirs.header] }, otherOrgId)).toEqual({ outcome: 'applied' });
    expect(await suppressions('cross@khachhang.test', orgId)).toEqual([]);
    expect(await suppressions('cross@khachhang.test', otherOrgId)).toHaveLength(1);
  });

  it('is run by the system only, and rejects an input with an extra key', async () => {
    const mail = await seedMail(orgId, 'user@khachhang.test');
    const input = { sender: 'user@khachhang.test', refs: [mail.header], text: 'STOP', verified: true, autoReply: false };
    expect(await refuses(runtime.execute('kernel.mail.reply_stop', input, { actor: asUser('owner'), orgId }))).not.toBeNull();
    expect(await refuses(runtime.execute('kernel.mail.reply_stop', { ...input, scope: 'all' }, { actor: SYSTEM, orgId }))).not.toBeNull();
    expect(await suppressions('user@khachhang.test')).toEqual([]);
  });

  it('keeps a lifted stop lifted: a new live row is made only by a new stop reply', async () => {
    const mail = await seedMail(orgId, 'lifted@khachhang.test');
    expect(await stop({ sender: 'lifted@khachhang.test', refs: [mail.header] })).toEqual({ outcome: 'applied' });
    // An owner lifts it (written here as the lift command writes it).
    await sqlAdmin("UPDATE ludy_kernel.mail_suppression SET lifted_at = now(), lifted_by = $2, lift_reason = 'Khách xin gửi lại' WHERE org_id = $1 AND to_hash = ludy_kernel.mail_address_hash('lifted@khachhang.test') AND lifted_at IS NULL", [orgId, users.owner]);
    expect((await suppressions('lifted@khachhang.test'))[0]?.lifted_at).not.toBeNull();
    expect(await stop({ sender: 'lifted@khachhang.test', refs: [mail.header] })).toEqual({ outcome: 'applied' });
    expect((await suppressions('lifted@khachhang.test')).filter((r) => r.lifted_at === null)).toHaveLength(1);
  });
});
