// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 tests for the one-time Ludy Welcome & Quick-Start onboarding email (#10383):
// atomic one-time claim per user across orgs, concurrent claim safety, cross-user WELCOME_MAIL_SELF_ONLY,
// member_briefing AGENT_FORBIDDEN, mail_suppression enforcement, zero-PII audit logs, and RPC org.create / me.get triggers.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  ONBOARDING_WELCOME_MAIL_SOURCE,
  ONBOARDING_WELCOME_MAIL_TEMPLATE,
  createOrg,
  isWelcomeMailPending,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { createRpcHandler } from '../src/rpc.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { contextToken } from './context-token.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('onboarding welcome mail on PostgreSQL (#10383)', () => {
  const dbName = `ludy_test_welcome_mail_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let rpc: ReturnType<typeof createRpcHandler>;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(label: string, name: string | null = null): Promise<{ userId: string; email: string }> {
    const email = `${label}-${randomUUID().slice(0, 8)}@welcome.test`;
    const userId = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email, name });
    return { userId, email };
  }

  async function welcomeMailsFor(userId: string) {
    return admin(async (c) => {
      const { rows } = await c.query<{
        org_id: string;
        stream: string;
        source: string;
        source_id: string | null;
        template_key: string;
        to_address: string;
        status: string;
        payload: Record<string, unknown>;
      }>(
        `SELECT org_id, stream, source, source_id, template_key, to_address, status, payload
           FROM ludy_kernel.mail_message
          WHERE source = $1 AND source_id = $2::uuid
          ORDER BY created_at`,
        [ONBOARDING_WELCOME_MAIL_SOURCE, userId],
      );
      return rows;
    });
  }

  async function callRpc(
    path: string,
    input: unknown,
    ctx: { userId: string; email: string; name?: string | null; acceptLanguage?: string | null },
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await rpc.handle(
      new Request(`https://api.ludy-test.example/api/rpc/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: input }),
      }),
      {
        prefix: '/api/rpc',
        context: {
          user: {
            userId: ctx.userId,
            email: ctx.email,
            name: ctx.name ?? null,
            aal: 'aal1',
            sessionId: randomUUID(),
            mfaAt: null,
          },
          orgSlug: null,
          acceptLanguage: ctx.acceptLanguage ?? null,
        },
      },
    );
    expect(res.matched).toBe(true);
    const status = res.response?.status ?? 0;
    const body = (await res.response?.json().catch(() => ({}))) as Record<string, unknown>;
    return { status, body };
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
    appUrl = app.toString();
    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerUrl = worker.toString();
    pool = createPool({ connectionString: appUrl, max: 8 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    rpc = createRpcHandler(rt);
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('queues exactly one welcome email across multiple orgs, flips welcome_mail_pending, and logs zero PII in audit', async () => {
    const user = await person('multi', 'Trần Lan');
    const org1 = await createOrg(rt, asUser(user.userId), 'Công ty Một', randomUUID(), 'solo');
    const org2 = await createOrg(rt, asUser(user.userId), 'Công ty Hai', randomUUID(), 'team');

    expect(await rt.forUser(asUser(user.userId), (trx) => isWelcomeMailPending(trx, user.userId))).toBe(true);

    const first = await rt.execute<{ state: string }>(
      'kernel.onboarding.welcome.enqueue',
      { orgKind: 'solo', language: 'vi' },
      { actor: asUser(user.userId), orgId: org1.orgId },
    );
    expect(first).toEqual({ state: 'queued' });
    expect(await rt.forUser(asUser(user.userId), (trx) => isWelcomeMailPending(trx, user.userId))).toBe(false);

    // Second org for the same user queues zero additional emails.
    const second = await rt.execute<{ state: string }>(
      'kernel.onboarding.welcome.enqueue',
      { orgKind: 'team', language: 'en' },
      { actor: asUser(user.userId), orgId: org2.orgId },
    );
    expect(second).toEqual({ state: 'already_sent' });

    const mails = await welcomeMailsFor(user.userId);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({
      org_id: org1.orgId,
      stream: 'transactional',
      source: ONBOARDING_WELCOME_MAIL_SOURCE,
      source_id: user.userId,
      template_key: ONBOARDING_WELCOME_MAIL_TEMPLATE,
      to_address: user.email,
      status: 'queued',
      payload: {
        org: 'Công ty Một',
        displayName: 'Trần Lan',
        orgKind: 'solo',
        language: 'vi',
        home: `/${org1.slug}/overview`,
        settings: `/${org1.slug}/notifications`,
      },
    });

    // Audit detail must contain only non-PII metadata (no email, no display name).
    const audits = await admin(async (c) => {
      const { rows } = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'kernel.onboarding.welcome.enqueue'`,
        [org1.orgId],
      );
      return rows;
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.detail).toEqual({ orgKind: 'solo', language: 'vi', mailStatus: 'queued' });
    const serialized = JSON.stringify(audits[0]?.detail);
    expect(serialized).not.toContain(user.email);
    expect(serialized).not.toContain('Trần Lan');
  });

  it('allows at most one queued email under concurrent claims', async () => {
    const user = await person('race', 'Minh Race');
    const org = await createOrg(rt, asUser(user.userId), 'Race Org', randomUUID(), 'team');

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        rt.execute<{ state: string }>(
          'kernel.onboarding.welcome.enqueue',
          { orgKind: 'team', language: 'vi' },
          { actor: asUser(user.userId), orgId: org.orgId },
        ),
      ),
    );
    const states = results.map((r) => r.state).sort();
    expect(states).toEqual(['already_sent', 'already_sent', 'already_sent', 'already_sent', 'queued']);
    expect(await welcomeMailsFor(user.userId)).toHaveLength(1);
  });

  it('refuses cross-user calls with WELCOME_MAIL_SELF_ONLY and member_briefing with AGENT_FORBIDDEN', async () => {
    const owner = await person('owner-guard');
    const other = await person('other-guard');
    const org = await createOrg(rt, asUser(owner.userId), 'Guard Org', randomUUID(), 'team');
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [org.orgId, other.userId]),
    );

    // Cross-user calls in a sealed user context fail with WELCOME_MAIL_SELF_ONLY (42501).
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org.orgId, contextToken(owner.userId, org.orgId)]);
      await expect(client.query('SELECT ludy_kernel.welcome_mail_pending($1::uuid)', [other.userId])).rejects.toMatchObject({
        code: '42501',
        message: 'WELCOME_MAIL_SELF_ONLY',
      });
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [org.orgId, contextToken(owner.userId, org.orgId)]);
      await expect(client.query('SELECT * FROM ludy_kernel.claim_welcome_mail($1::uuid)', [other.userId])).rejects.toMatchObject({
        code: '42501',
        message: 'WELCOME_MAIL_SELF_ONLY',
      });
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }

    // member_briefing sealed context fails with AGENT_FORBIDDEN (42501) on both helpers.
    const briefingMailId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_meetings.morning_notice (org_id, user_id, send_minute, time_zone, language, enabled, content, vy_lines)
         VALUES ($1, $2, 420, 'Asia/Ho_Chi_Minh', 'vi', true, 'full', true)`,
        [org.orgId, owner.userId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.mail_message (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
         VALUES ($1, $2, 'transactional', 'meetings.morning', $3, 'meetings.morning', $4, repeat('b', 64), 'Morning', '{}'::jsonb, $5, 'queued')`,
        [org.orgId, briefingMailId, owner.userId, owner.email, `<${randomUUID()}@welcome.test>`],
      );
    });
    const workerClient = new pg.Client({ connectionString: workerUrl });
    await workerClient.connect();
    try {
      await workerClient.query('BEGIN READ ONLY');
      await workerClient.query('SELECT ludy_kernel.enter_member_briefing_context($1::uuid, $2::uuid, $3::uuid)', [
        org.orgId,
        owner.userId,
        briefingMailId,
      ]);
      await expect(workerClient.query('SELECT ludy_kernel.welcome_mail_pending($1::uuid)', [owner.userId])).rejects.toMatchObject({
        code: '42501',
        message: 'AGENT_FORBIDDEN',
      });
      await workerClient.query('ROLLBACK');

      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_member_briefing_context($1::uuid, $2::uuid, $3::uuid)', [
        org.orgId,
        owner.userId,
        briefingMailId,
      ]);
      await expect(workerClient.query('SELECT * FROM ludy_kernel.claim_welcome_mail($1::uuid)', [owner.userId])).rejects.toMatchObject({
        code: '42501',
        message: 'AGENT_FORBIDDEN',
      });
      await workerClient.query('ROLLBACK');
    } finally {
      await workerClient.end();
    }
  });

  it('respects mail_suppression when queueing the welcome email', async () => {
    const user = await person('suppressed', 'Suppressed User');
    const org = await createOrg(rt, asUser(user.userId), 'Suppressed Org', randomUUID(), 'team');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1, ludy_kernel.mail_address_hash($2), 'all', 'bounce_hard')`,
        [org.orgId, user.email],
      ),
    );

    const res = await rt.execute<{ state: string }>(
      'kernel.onboarding.welcome.enqueue',
      { orgKind: 'firm', language: 'vi' },
      { actor: asUser(user.userId), orgId: org.orgId },
    );
    expect(res).toEqual({ state: 'suppressed' });
    const mails = await welcomeMailsFor(user.userId);
    expect(mails).toHaveLength(1);
    expect(mails[0]?.status).toBe('suppressed');
  });

  it('triggers once from RPC org.create and once from RPC me.get for first-time invited/synced users', async () => {
    // 1) org.create path with Accept-Language: en-US
    const creator = await person('rpc-create', 'Lê An');
    const createRes = await callRpc(
      'org/create',
      { name: 'RPC Solo Org', idempotencyKey: randomUUID(), kind: 'solo' },
      { userId: creator.userId, email: creator.email, name: 'Lê An', acceptLanguage: 'en-US,en;q=0.9' },
    );
    expect(createRes.status).toBe(200);
    const creatorMails = await welcomeMailsFor(creator.userId);
    expect(creatorMails).toHaveLength(1);
    expect(creatorMails[0]?.payload).toMatchObject({ orgKind: 'solo', language: 'en' });

    // 2) me.get path for a newly added member who never ran org.create
    const invited = await person('rpc-me', 'Phạm Bình');
    const hostOrgId = (createRes.body.json as { orgId: string }).orgId;
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [hostOrgId, invited.userId]),
    );

    const firstMe = await callRpc('me/get', {}, { userId: invited.userId, email: invited.email, name: 'Phạm Bình' });
    expect(firstMe.status).toBe(200);
    const invitedMails = await welcomeMailsFor(invited.userId);
    expect(invitedMails).toHaveLength(1);
    expect(invitedMails[0]?.payload).toMatchObject({ orgKind: null, language: 'vi', displayName: 'Phạm Bình' });

    // Returning user calling me.get again queues zero additional emails and writes zero new audit events.
    const auditBefore = await admin(async (c) => {
      const { rows } = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND actor_id = $2::uuid AND command = 'kernel.onboarding.welcome.enqueue'`,
        [hostOrgId, invited.userId],
      );
      return rows[0]?.n ?? 0;
    });
    const secondMe = await callRpc('me/get', {}, { userId: invited.userId, email: invited.email, name: 'Phạm Bình' });
    expect(secondMe.status).toBe(200);
    expect(await welcomeMailsFor(invited.userId)).toHaveLength(1);
    const auditAfter = await admin(async (c) => {
      const { rows } = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND actor_id = $2::uuid AND command = 'kernel.onboarding.welcome.enqueue'`,
        [hostOrgId, invited.userId],
      );
      return rows[0]?.n ?? 0;
    });
    expect(auditAfter).toBe(auditBefore);
  });
});
