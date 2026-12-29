// SPDX-License-Identifier: AGPL-3.0-only
// Customer care figures of the weekly sales summary (#13654, epic #13364 Slice 3):
// - an inquiry is a customer who started waiting, so several messages in a row are one inquiry;
// - an automatic reply or a failed send is no answer; a hidden, removed or spam message does not wait;
// - the median reply time is whole minutes; `waiting` counts only threads still open in the inbox;
// - only the Monday to Sunday week in Vietnam time counts, and only direct and email threads;
// - a member limited to one channel gets that channel's figures, and no other org's rows ever count.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { SalesWeekSummary } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Monday 2026-11-30 to Sunday 2026-12-06, Vietnam time (UTC+7).
const WEEK_START = '2026-11-30';

interface Message {
  dir: 'in' | 'out';
  at: string;
  auto?: boolean;
  state?: 'sent' | 'failed';
  hidden?: boolean;
  removed?: boolean;
  bot?: boolean;
  arrived?: string;
  attempt?: number;
}

suite('weekly sales summary: customer care (#13654)', () => {
  const dbName = `ludy_test_sales_week_support_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  const person = async (label: string) =>
    (await upsertIdentity(createDb(pool), { issuer: 'test', subject: randomUUID(), email: `${label}-${randomUUID().slice(0, 8)}@support.test`, name: null })) as string;

  async function makeOrg(label: string) {
    const owner = await person(label);
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await rt.execute('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const facebook = randomUUID();
    const zalo = randomUUID();
    const email = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'facebook_page', $4, 'FB', $5), ($1, $3, 'zalo_oa', $6, 'Zalo', $5), ($1, $7, 'email', 'inbox', 'Email', $5)`,
      [orgId, facebook, zalo, `fb-${facebook}`, owner, `zalo-${zalo}`, email],
    );
    const thread = async (channel: string, messages: readonly Message[], opts: { status?: 'new' | 'pending' | 'resolved'; kind?: 'direct' | 'email' | 'comment_thread'; intent?: string } = {}) => {
      const id = randomUUID();
      const kind = opts.kind ?? 'direct';
      const status = opts.status ?? 'new';
      const last = messages.map((m) => m.arrived ?? m.at).sort().at(-1);
      await rows(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, external_post_id, status, resolved_at, opened_at, last_seq, last_inbound_at, last_message_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
        [orgId, id, channel, kind, `t-${id}`, kind === 'comment_thread' ? `p-${id}` : null, status, status === 'resolved' ? last : null, messages[0]!.at, messages.length, last],
      );
      // A thread starts with no label (conversation_intent_guard), so the label is a later update.
      if (opts.intent) await rows('UPDATE ludy_kernel.conversation SET intent = $3, intent_set_by = $4, intent_set_at = $5 WHERE org_id = $1 AND id = $2', [orgId, id, opts.intent, owner, last]);
      for (const [index, m] of messages.entries()) {
        const out = m.dir === 'out';
        await rows(
          `INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, author_user_id, body, send_state, tainted, is_auto_reply, auto_reply_kind, hidden_at, platform_removed_at, from_bot, send_attempt)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $16, $8, $9, 'Nội dung bí mật', $10, $11, $12, $13, $14, $15, $17, $18)`,
          [
            orgId, id, channel, kind, index + 1, m.dir, m.at, out ? (m.auto ? 'system' : 'member') : 'contact', out && !m.auto ? owner : null,
            out ? (m.state ?? 'sent') : null, !out, m.auto === true, m.auto ? 'away' : null, m.hidden ? m.at : null, m.removed ? m.at : null,
            m.arrived ?? m.at, m.bot === true, out ? (m.attempt ?? 1) : 0,
          ],
        );
      }
      return id;
    };
    const support = async (userId = owner) =>
      (await rt.query<SalesWeekSummary>('crm.sales_week.summary', { weekStart: WEEK_START }, { actor: asUser(userId), orgId })).support;
    return { orgId, owner, facebook, zalo, email, thread, support };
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    rt = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('counts who started waiting, who was answered by a person and how fast', async () => {
    const o = await makeOrg('A');
    expect(await o.support()).toEqual({ inquiries: 0, answered: 0, waiting: 0, medianReplyMinutes: null, partial: false });

    // Three messages in a row are one inquiry, timed from the first: 10 minutes. The customer comes back: a second inquiry, 30 minutes.
    await o.thread(o.facebook, [
      { dir: 'in', at: '2026-12-01T02:00:00Z' },
      { dir: 'in', at: '2026-12-01T02:03:00Z' },
      { dir: 'in', at: '2026-12-01T02:05:00Z' },
      { dir: 'out', at: '2026-12-01T02:10:00Z' },
      { dir: 'in', at: '2026-12-02T02:00:00Z' },
      { dir: 'out', at: '2026-12-02T02:30:00Z' },
    ]);
    expect(await o.support()).toEqual({ inquiries: 2, answered: 2, waiting: 0, medianReplyMinutes: 20, partial: false });

    // An automatic reply and a failed send are no answer: this customer still waits.
    await o.thread(o.facebook, [
      { dir: 'in', at: '2026-12-03T02:00:00Z' },
      { dir: 'out', at: '2026-12-03T02:00:05Z', auto: true },
      { dir: 'out', at: '2026-12-03T02:20:00Z', state: 'failed' },
      { dir: 'in', at: '2026-12-03T03:00:00Z' },
    ]);
    expect(await o.support()).toEqual({ inquiries: 3, answered: 2, waiting: 1, medianReplyMinutes: 20, partial: false });

    // Closed with no reply: an inquiry, neither answered nor waiting.
    await o.thread(o.facebook, [{ dir: 'in', at: '2026-12-03T05:00:00Z' }], { status: 'resolved' });
    expect(await o.support()).toEqual({ inquiries: 4, answered: 2, waiting: 1, medianReplyMinutes: 20, partial: false });

    // None of these count: hidden, removed, spam and a public comment.
    await o.thread(o.facebook, [{ dir: 'in', at: '2026-12-03T06:00:00Z', hidden: true }]);
    await o.thread(o.facebook, [{ dir: 'in', at: '2026-12-03T06:00:00Z', removed: true }]);
    await o.thread(o.facebook, [{ dir: 'in', at: '2026-12-03T06:00:00Z' }], { intent: 'spam' });
    await o.thread(o.facebook, [{ dir: 'in', at: '2026-12-03T06:00:00Z' }], { kind: 'comment_thread' });
    expect(await o.support()).toEqual({ inquiries: 4, answered: 2, waiting: 1, medianReplyMinutes: 20, partial: false });
  }, 60_000);

  it('keeps a customer whose reply failed, skips bots and late old replies, and dates an email by its arrival', async () => {
    const o = await makeOrg('Edge');
    // Sending set the thread to pending and the send failed: the customer still waits.
    await o.thread(o.facebook, [{ dir: 'in', at: '2026-12-01T02:00:00Z' }, { dir: 'out', at: '2026-12-01T02:05:00Z', state: 'failed' }], { status: 'pending' });
    expect(await o.support()).toEqual({ inquiries: 1, answered: 0, waiting: 1, medianReplyMinutes: null, partial: false });
    // A bot's message is no inquiry and does not hide the person's who writes after it: 15 minutes.
    await o.thread(o.facebook, [
      { dir: 'in', at: '2026-12-01T03:00:00Z', bot: true },
      { dir: 'in', at: '2026-12-01T03:10:00Z' },
      { dir: 'out', at: '2026-12-01T03:25:00Z' },
    ]);
    expect(await o.support()).toEqual({ inquiries: 2, answered: 1, waiting: 1, medianReplyMinutes: 15, partial: false });
    // A reply stored late but dated before the message does not answer it; the later one does: 45 minutes, so the median is 30.
    await o.thread(o.facebook, [
      { dir: 'in', at: '2026-12-01T04:00:00Z' },
      { dir: 'out', at: '2026-12-01T01:00:00Z' },
      { dir: 'out', at: '2026-12-01T04:45:00Z' },
    ]);
    expect(await o.support()).toEqual({ inquiries: 3, answered: 2, waiting: 1, medianReplyMinutes: 30, partial: false });
    // The sender's clock is a year off; the mail arrived in the week and was answered 30 minutes later.
    await o.thread(o.email, [{ dir: 'in', at: '2025-12-01T05:00:00Z', arrived: '2026-12-01T05:00:00Z' }, { dir: 'out', at: '2026-12-01T05:30:00Z' }], { kind: 'email' });
    expect(await o.support()).toEqual({ inquiries: 4, answered: 3, waiting: 1, medianReplyMinutes: 30, partial: false });
    // A resent reply keeps its first attempt's time: it answers, and its time stays out of the median.
    await o.thread(o.facebook, [{ dir: 'in', at: '2026-12-01T06:00:00Z' }, { dir: 'out', at: '2026-12-01T06:01:00Z', attempt: 2 }]);
    expect(await o.support()).toEqual({ inquiries: 5, answered: 4, waiting: 1, medianReplyMinutes: 30, partial: false });
    // A late-synced reply dated before the previous customer message does not split one waiting turn into two (#13694).
    await o.thread(o.facebook, [
      { dir: 'in', at: '2026-12-02T10:00:00Z' },
      { dir: 'out', at: '2026-12-02T09:59:00Z' },
      { dir: 'in', at: '2026-12-02T10:01:00Z' },
    ]);
    expect(await o.support()).toEqual({ inquiries: 6, answered: 4, waiting: 2, medianReplyMinutes: 30, partial: false });
    // A reply dated between the two customer messages still ends the first turn and starts a second inquiry (30 min keeps median at 30).
    await o.thread(o.facebook, [
      { dir: 'in', at: '2026-12-02T11:00:00Z' },
      { dir: 'out', at: '2026-12-02T11:30:00Z' },
      { dir: 'in', at: '2026-12-02T11:35:00Z' },
    ]);
    expect(await o.support()).toEqual({ inquiries: 8, answered: 5, waiting: 3, medianReplyMinutes: 30, partial: false });
    // Late-synced reply dated between two earlier messages does not hide a newer unanswered turn (#13694).
    await o.thread(o.facebook, [
      { dir: 'in', at: '2026-12-02T12:00:00Z' },
      { dir: 'in', at: '2026-12-02T12:05:00Z' },
      { dir: 'out', at: '2026-12-02T12:03:00Z' },
      { dir: 'in', at: '2026-12-02T12:06:00Z' },
    ]);
    expect(await o.support()).toEqual({ inquiries: 10, answered: 6, waiting: 4, medianReplyMinutes: 30, partial: false });
  }, 60_000);

  it('keeps to the Vietnam week, and an answer after it still counts', async () => {
    const o = await makeOrg('Week');
    // Sunday 23:59 before the week and Monday 00:00 after it are out. The wait that began before the week stays out when the customer writes again in it.
    await o.thread(o.facebook, [
      { dir: 'in', at: '2026-11-29T16:59:00Z' },
      { dir: 'in', at: '2026-11-30T03:00:00Z' },
    ]);
    await o.thread(o.facebook, [{ dir: 'in', at: '2026-12-06T17:00:00Z' }]);
    expect(await o.support()).toEqual({ inquiries: 0, answered: 0, waiting: 0, medianReplyMinutes: null, partial: false });
    // Monday 00:00 is in; Sunday 23:30, answered on Monday 00:30, is in with its real 60 minutes.
    await o.thread(o.facebook, [{ dir: 'in', at: '2026-11-29T17:00:00Z' }]);
    await o.thread(o.facebook, [
      { dir: 'in', at: '2026-12-06T16:30:00Z' },
      { dir: 'out', at: '2026-12-06T17:30:00Z' },
    ]);
    expect(await o.support()).toEqual({ inquiries: 2, answered: 1, waiting: 1, medianReplyMinutes: 60, partial: false });
  }, 60_000);

  it('gives a member the channels they may read, never another org, and only counts', async () => {
    const a = await makeOrg('Scope');
    const b = await makeOrg('Other');
    const answered = (minute: string): Message[] => [
      { dir: 'in', at: '2026-12-01T02:00:00Z' },
      { dir: 'out', at: `2026-12-01T02:${minute}:00Z` },
    ];
    await a.thread(a.facebook, answered('10'));
    const hidden = await a.thread(a.zalo, answered('50'));
    await b.thread(b.facebook, answered('01'));

    const member = await person('member');
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [a.orgId, member]);
    await rows("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $3)", [a.orgId, member, a.owner]);
    await rows('INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)', [a.orgId, member, a.facebook, a.owner]);

    expect(await a.support()).toEqual({ inquiries: 2, answered: 2, waiting: 0, medianReplyMinutes: 30, partial: false });
    expect(await a.support(member)).toEqual({ inquiries: 1, answered: 1, waiting: 0, medianReplyMinutes: 10, partial: false });
    expect(await b.support()).toEqual({ inquiries: 1, answered: 1, waiting: 0, medianReplyMinutes: 1, partial: false });

    const summary = await rt.query<SalesWeekSummary>('crm.sales_week.summary', { weekStart: WEEK_START }, { actor: asUser(a.owner), orgId: a.orgId });
    // The sales figures never carry a customer care number: the draft check reads `support` itself.
    expect(summary.figures).not.toContain('30');
    expect(JSON.stringify(summary)).not.toContain('Nội dung bí mật');
    expect(JSON.stringify(summary)).not.toContain(hidden);
  }, 60_000);
});
