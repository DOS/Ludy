// SPDX-License-Identifier: AGPL-3.0-only
// Email's wake rules for Uy against a real database (#6441, scope 3; epic #3857, #3862; ADR-0051 decision 13): the sweep reads `email.mcp.campaigns` as the grant, in its sealed context, and sends
//   - `engage.email_campaign_sent` once for a campaign that finished sending in the last week (not a draft, not one sent long ago), and not again on the next pass;
//   - `engage.email_marketing_paused` once per day the guard paused the org's marketing, and not again while it still holds;
//   - only to a company grant that holds the Engage write scope with the read scope, never to a read-only or a member-bound grant;
//   - ids and days only: no campaign name, subject or recipient in any body.
// Self-contained (its own database and runtimes). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EmailCampaign, EmailTopic } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { configureEmail, emailCommands, emailQueries } from '@ludy/mod-email';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { wakeBody } from '../src/mcp-wake-body.ts';
import { engageWakeFeed } from '../src/mcp-wake-engage.ts';
import { runWakeSweep } from '../src/mcp-wake-sweep.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
// Words a campaign carries: none may reach a wake body.
const CANARY_NAME = 'Chiến dịch bí mật Canary 4242';
const CANARY_SUBJECT = 'Tiêu đề bí mật Canary 4343';

suite('Email wake rules on PostgreSQL (#6441)', () => {
  const dbName = `ludy_test_email_wake_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  // The campaign and the guard have triggers that only the system may satisfy (a campaign becomes `sent` after its mail went, the guard pauses on a rate): a fixture sets the state as the schema holds it once
  // those steps ran, with the table's guard off for the one statement.
  const forced = (table: 'campaign' | 'marketing_setting', text: string, params: unknown[] = []) =>
    admin(async (c) => {
      const trigger = table === 'campaign' ? 'b_campaign_guard' : 'b_marketing_setting_guard';
      await c.query('BEGIN');
      try {
        await c.query(`ALTER TABLE ludy_email.${table} DISABLE TRIGGER ${trigger}`);
        await c.query(text, params);
        await c.query(`ALTER TABLE ludy_email.${table} ENABLE TRIGGER ${trigger}`);
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      }
    });
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@wake.test`, name: null }) as Promise<string>;

  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const exec = <T>(command: string, input: unknown) => rt.execute<T>(command, input, { actor: asUser(owner), orgId });
    const topic = (await exec<EmailTopic>('email.topic.create', { name: 'Bản tin tháng', preferenceText: 'Cập nhật mỗi tháng', isDefault: true })).id;
    const audience = (await exec<{ id: string }>('email.audience.create', { kind: 'list', name: 'Tệp tháng 12' })).id;
    const campaign = async (daysAgoSent: number | null) => {
      const id = (await exec<EmailCampaign>('email.campaign.create', { name: CANARY_NAME, topicId: topic, audienceId: audience, locale: 'vi', fromLocalPart: 'news', subject: CANARY_SUBJECT, preheader: '', blocks: [{ type: 'text', text: 'Xin chào bạn' }] })).id;
      if (daysAgoSent !== null) {
        await forced(
          'campaign',
          `UPDATE ludy_email.campaign SET status = 'sent', scheduled_at = now() - make_interval(days => $3::int, hours => 1), started_at = now() - make_interval(days => $3::int, hours => 1), sent_at = now() - make_interval(days => $3::int), recipient_snapshot_done = true WHERE org_id = $1 AND id = $2`,
          [orgId, id, daysAgoSent],
        );
      }
      return id;
    };
    // The marketing guard paused all sending `hoursAgo` hours ago.
    const pauseGuard = (hoursAgo: number) =>
      forced(
        'marketing_setting',
        `INSERT INTO ludy_email.marketing_setting (org_id, guard_paused_at, guard_pause_reason) VALUES ($1, now() - make_interval(hours => $2::int), 'complaint_rate')
         ON CONFLICT (org_id) DO UPDATE SET guard_paused_at = EXCLUDED.guard_paused_at, guard_pause_reason = EXCLUDED.guard_pause_reason`,
        [orgId, hoursAgo],
      );
    const wakeUp = async (scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Uy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, owner, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? owner : null],
      );
      const made = makeWakeSecret(vault, orgId, grantId);
      await exec('kernel.mcp.wake.set', { grantId, url: 'https://hooks.example.com/ludy', credential: made.credential, schedule: 'off', enabled: true });
      return grantId;
    };
    const deliveries = (grantId: string) => rows<{ type: string; body: { data: Record<string, string> } }>(`SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 ORDER BY created_at, id`, [orgId, grantId]);
    const sweep = () => runWakeSweep({ runtime: worker, workerDb, send: async () => undefined, evaluate: async () => ({ items: [], complete: [] }), feeds: [engageWakeFeed(worker)] });
    // Makes the grant's signals due again (the sweep looks at a grant every five minutes).
    const due = (grantId: string) => rows("UPDATE ludy_kernel.agent_grant_wake SET signals_checked_at = now() - interval '6 minutes' WHERE grant_id = $1", [grantId]);
    return { orgId, owner, exec, campaign, pauseGuard, wakeUp, deliveries, sweep, due };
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
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    db = createDb(appPool);
    workerDb = createDb(workerPool);
    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-test.example', complaintsSupported: true });
    const registered = { commands: [...kernelCommands, ...emailCommands], queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('wakes a grant once for a campaign sent in the last week, not for a draft or an old send, and not again on the next pass', async () => {
    const o = await org();
    const recent = await o.campaign(1);
    await o.campaign(null);
    await o.campaign(20);
    const grantId = await o.wakeUp(['ludy.read', 'ludy.engage.write']);
    await o.sweep();
    const first = (await o.deliveries(grantId)).filter((d) => d.type.startsWith('engage.email_'));
    expect(first.map((d) => [d.type, d.body.data.campaign_id])).toEqual([['engage.email_campaign_sent', recent]]);
    // No guard row, no pause event.
    expect(first.some((d) => d.type === 'engage.email_marketing_paused')).toBe(false);
    // Five minutes on, the same campaign holds and nothing is sent twice.
    await o.due(grantId);
    await o.sweep();
    expect((await o.deliveries(grantId)).filter((d) => d.type.startsWith('engage.email_'))).toHaveLength(1);
    // Another campaign that finishes later is its own event.
    const later = await o.campaign(0);
    await o.due(grantId);
    await o.sweep();
    expect((await o.deliveries(grantId)).filter((d) => d.type === 'engage.email_campaign_sent').map((d) => d.body.data.campaign_id).sort()).toEqual([recent, later].sort());
    // Nothing a person typed left: ids and days only, and each body is one the builder accepts.
    const all = await o.deliveries(grantId);
    const text = JSON.stringify(all.map((d) => d.body));
    for (const secret of [CANARY_NAME, CANARY_SUBJECT, 'Canary']) expect(text).not.toContain(secret);
    for (const d of all) expect(() => wakeBody(d.body)).not.toThrow();
  });

  it('wakes a grant once when the marketing guard pauses, and again only for a new day of pause', async () => {
    const o = await org();
    const grantId = await o.wakeUp(['ludy.read', 'ludy.engage.write']);
    await o.pauseGuard(2);
    await o.sweep();
    const paused = () => o.deliveries(grantId).then((all) => all.filter((d) => d.type === 'engage.email_marketing_paused'));
    expect((await paused()).map((d) => d.body.data.subject_id)).toEqual([o.orgId]);
    await o.due(grantId);
    await o.sweep();
    expect(await paused()).toHaveLength(1);
    // The guard was resumed and paused again on another day: a new window, a new event.
    await o.pauseGuard(24 * 3 + 2);
    await o.due(grantId);
    await o.sweep();
    expect(await paused()).toHaveLength(2);
  });

  it('sends nothing to a grant that only reads, one that holds another line\'s scope, or one bound to a member', async () => {
    const o = await org();
    await o.campaign(1);
    await o.pauseGuard(2);
    const readOnly = await o.wakeUp(['ludy.read']);
    const social = await o.wakeUp(['ludy.read', 'ludy.social.draft']);
    const memberBound = await o.wakeUp(['ludy.read'], 'member');
    // The control: a grant that holds the Engage write scope in the same org is woken by the same data, so the negatives below are real.
    const control = await o.wakeUp(['ludy.read', 'ludy.engage.write']);
    await o.sweep();
    expect((await o.deliveries(control)).filter((d) => d.type.startsWith('engage.email_'))).toHaveLength(2);
    for (const grantId of [readOnly, social, memberBound]) expect((await o.deliveries(grantId)).filter((d) => d.type.startsWith('engage.email_'))).toHaveLength(0);
  });
});
