// SPDX-License-Identifier: AGPL-3.0-only
// Security, opt-out-only, proposal, wake, and PII-isolation invariants for Issue #8187:
//   - `email.mcp.opt_out` (`ludy_email_opt_out`, R1, scope `ludy.engage.write`) records contact opt-out with inbound
//     `messageId` evidence, suppresses marketing mail when opting out of all topics, and NEVER opts anyone in.
//   - Database RLS + `agent_write_guard` enforce opt-out-only writes under `mcp_engage_write`: raw `ludy_app` SQL
//     cannot insert `opt_in`/`confirm` consent events, cannot set subscription to `subscribed`/`pending`, cannot
//     write directly to `ludy_kernel.mail_suppression`, and cannot call `chat_opt_out_suppress` without a valid
//     inbound customer message.
//   - `email.contact.invite_approved` (`ludy_email_contact_invite`, R2, scope `ludy.engage.write`) queues nothing
//     until a human approves; after approval it queues double opt-in confirmation only (`pending`, never `subscribed`),
//     skips suppressed contacts, and is swept on PDPL erasure (`engage_proposal_erase_gone`).
//   - Zero PII (email, name, or message body) in audit rows or `engage.email_welcome_missing` wake bodies.
//   - `email.wake.facts` is accessible to company grants only (member grants and plain browser sessions refused).
// Self-contained invariant suite file: imports only workspace packages, app code under test, and `./fixtures/*`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { configureEmail, emailCommands, emailQueries } from '@ludy/mod-email';
import { wakeBody } from '../../src/mcp-wake-body.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY_NAME = 'Trần Thị Bí Mật 8187';
const CANARY_EMAIL = 'bimat-8187@example.com';
const CANARY_MSG = 'Đừng gửi email quảng cáo cho tôi nữa nhé bí mật 8187';
const CANARY_TOPIC = 'Chủ Đề Bí Mật 8187';

suite('Email welcome, chat opt-out, invite, and wake invariants (#8187)', () => {
  const dbName = `ludy_test_mcp_email_8187_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appPool!: pg.Pool;
  let runtime!: Runtime;
  let workerRuntime!: Runtime;

  const users: Record<string, string> = {};
  let orgId = '';

  const asUser = (who: string): UserActor => ({ type: 'user', userId: users[who]!, sessionId: randomUUID(), aal: 'aal1' });
  const asMfa = (who: string): UserActor => ({
    type: 'user',
    userId: users[who]!,
    sessionId: randomUUID(),
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin((c) => c.query<R>(text, params));

  async function insertGrant(userId: string, kind: 'company' | 'member', scopes: readonly string[]): Promise<string> {
    const grantId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Dy', 'dy.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, $7, $8)`,
      [orgId, grantId, userId, `client-${grantId.slice(0, 8)}`, scopes, `oauth-${grantId}`, kind, kind === 'member' ? userId : null],
    );
    return grantId;
  }

  const grantActor = (who: string, grantId: string, kind: 'company' | 'member', scopes: readonly string[]): UserActor => ({
    type: 'user',
    userId: users[who]!,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId.slice(0, 8)}`, clientName: 'Dy', scopes: [...scopes], kind },
  });

  async function seedContactWithChat(email: string, name: string, messageBody: string) {
    const partyId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust)
       VALUES ($1, $2, 'person', $3, $4, 'user')`,
      [orgId, partyId, name, email],
    );
    const channelId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'facebook_page', $3, 'Trang thử nghiệm', $4)`,
      [orgId, channelId, `ext-${channelId.slice(0, 8)}`, users.owner!],
    );
    const identityId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name, party_id)
       VALUES ($1, $2, 'facebook', $3, $4, $5)`,
      [orgId, identityId, `user-${identityId.slice(0, 8)}`, name, partyId],
    );
    const convId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, status, last_seq, last_inbound_at)
       VALUES ($1, $2, $3, 'direct', $4, $5, $6, 'new', 1, now())`,
      [orgId, convId, channelId, `thread-${convId.slice(0, 8)}`, identityId, partyId],
    );
    const msgId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body, tainted)
       VALUES ($1, $2, $3, $4, 'direct', 1, 'in', now(), now(), 'contact', $5, true)`,
      [orgId, msgId, convId, channelId, messageBody],
    );
    return { partyId, convId, msgId };
  }

  beforeAll(async () => {
    const root = createDbClient({ connectionString: ADMIN! });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createDbPool({ connectionString: login(dbIds.roleName('ludy_app'), 'test-app-pw'), max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: login(dbIds.roleName('ludy_worker'), 'test-worker-pw'), max: 4 }, dbIds);
    pools.push(appPool, workerPool);

    const db = createDb(appPool);
    const workerDb = createDb(workerPool);
    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-test.example', complaintsSupported: true });
    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS, mcpEntry: 'worker' }).register(registered);

    const mkUser = async (tag: string) =>
      upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${tag}-${randomUUID().slice(0, 8)}@inv.test`, name: tag });
    users.owner = await mkUser('owner');
    users.admin = await mkUser('admin');
    users.member = await mkUser('member');

    const created = await createOrg(runtime, asUser('owner'), 'Org 8187 Invariant');
    orgId = created.orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [orgId, users.admin!, users.member!],
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = createDbClient({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('enforces opt-out-only on email.mcp.opt_out, adds marketing suppression, keeps audit rows PII-free, and refuses raw DB opt-in attempts', async () => {
    const topic = await runtime.execute<{ id: string }>(
      'email.topic.create',
      { name: CANARY_TOPIC, preferenceText: 'Tin khuyến mãi định kỳ', isDefault: true },
      { actor: asUser('owner'), orgId },
    );
    const contact = await seedContactWithChat(CANARY_EMAIL, CANARY_NAME, CANARY_MSG);

    // Subscribe the contact first as a human so opt-out has live state to unsubscribe.
    await runtime.execute(
      'email.contact.create',
      {
        email: CANARY_EMAIL,
        name: CANARY_NAME,
        partyId: contact.partyId,
        topicIds: [topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      },
      { actor: asUser('owner'), orgId },
    );

    const engageGrantId = await insertGrant(users.owner!, 'company', ['ludy.read', 'ludy.engage.write']);
    const dy = grantActor('owner', engageGrantId, 'company', ['ludy.read', 'ludy.engage.write']);

    // Read-only grant and member-bound grant are refused.
    const readOnlyId = await insertGrant(users.owner!, 'company', ['ludy.read']);
    await expect(
      runtime.execute('email.mcp.opt_out', { partyId: contact.partyId, messageId: contact.msgId }, { actor: grantActor('owner', readOnlyId, 'company', ['ludy.read']), orgId }),
    ).rejects.toMatchObject({ status: 403 });

    const memberGrantId = await insertGrant(users.member!, 'member', ['ludy.member.read']);
    await expect(
      runtime.execute('email.mcp.opt_out', { partyId: contact.partyId, messageId: contact.msgId }, { actor: grantActor('member', memberGrantId, 'member', ['ludy.member.read', 'ludy.engage.write']), orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Execute opt-out across all topics via MCP R1 write.
    const out = await runtime.execute<{ partyId: string; scope: string; unsubscribedCount: number; suppressedCount: number }>(
      'email.mcp.opt_out',
      { partyId: contact.partyId, messageId: contact.msgId },
      { actor: dy, orgId },
    );
    expect(out).toMatchObject({ partyId: contact.partyId, scope: 'all', unsubscribedCount: 1, suppressedCount: 1 });

    // Verify subscription is unsubscribed, consent_event carries messageId evidence, and marketing suppression exists.
    const subs = (
      await sqlAdmin<{ status: string }>(`SELECT status FROM ludy_email.subscription WHERE org_id = $1 AND topic_id = $2`, [orgId, topic.id])
    ).rows;
    expect(subs.map((r) => r.status)).toEqual(['unsubscribed']);

    const evs = (
      await sqlAdmin<{ action: string; source: string; evidence: Record<string, unknown> }>(
        `SELECT action, source, evidence FROM ludy_email.consent_event WHERE org_id = $1 AND source = 'chat:opt_out' ORDER BY created_at DESC LIMIT 1`,
        [orgId],
      )
    ).rows;
    expect(evs[0]).toMatchObject({
      action: 'opt_out',
      source: 'chat:opt_out',
      evidence: { channel: 'chat', messageId: contact.msgId },
    });
    expect(JSON.stringify(evs[0])).not.toContain(CANARY_EMAIL);
    expect(JSON.stringify(evs[0])).not.toContain(CANARY_NAME);
    expect(JSON.stringify(evs[0])).not.toContain(CANARY_MSG);

    const sups = (
      await sqlAdmin<{ scope: string; reason: string; lifted_at: Date | null }>(
        `SELECT scope, reason, lifted_at FROM ludy_kernel.mail_suppression WHERE org_id = $1 AND scope = 'marketing' AND reason = 'unsubscribe_all'`,
        [orgId],
      )
    ).rows;
    expect(sups).toHaveLength(1);
    expect(sups[0]?.lifted_at).toBeNull();

    // Audit row carries zero PII (no address, name, or message text).
    const audits = (
      await sqlAdmin<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'email.mcp.opt_out' ORDER BY id DESC LIMIT 1`,
        [orgId],
      )
    ).rows;
    const auditJson = JSON.stringify(audits[0]?.detail ?? {});
    expect(auditJson).toContain(contact.msgId);
    expect(auditJson).not.toContain(CANARY_EMAIL);
    expect(auditJson).not.toContain(CANARY_NAME);
    expect(auditJson).not.toContain(CANARY_MSG);

    // Raw DB defense-in-depth under mcp_engage_write context: NEVER allows opt_in, subscribed, direct suppression write, or suppress without valid messageId.
    const cpRow = (
      await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_kernel.contact_point WHERE org_id = $1 AND party_id = $2 AND kind = 'email' LIMIT 1`, [orgId, contact.partyId])
    ).rows[0]!;
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, 'ludy.engage.write'::text)`,
        [orgId, engageGrantId],
      );

      // 1. Direct INSERT of opt_in consent_event is refused by RLS / agent_write_guard.
      await client.query('SAVEPOINT sp1');
      await expect(
        client.query(
          `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
           VALUES ($1, $2, $3, 'opt_in', 'api', 'chat:opt_out', $4::jsonb, now())`,
          [orgId, cpRow.id, topic.id, JSON.stringify({ channel: 'chat', messageId: contact.msgId, recordedBy: users.owner! })],
        ),
      ).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT sp1');

      // 2. Direct UPDATE of subscription to 'subscribed' is refused.
      await client.query('SAVEPOINT sp2');
      await expect(
        client.query(
          `UPDATE ludy_email.subscription SET status = 'subscribed', updated_at = now()
            WHERE org_id = $1 AND contact_point_id = $2 AND topic_id = $3`,
          [orgId, cpRow.id, topic.id],
        ),
      ).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT sp2');

      // 3. Direct INSERT into ludy_kernel.mail_suppression is refused by mcp_sealed_closed RLS.
      await client.query('SAVEPOINT sp3');
      await expect(
        client.query(
          `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
           VALUES ($1, repeat('a', 64), 'marketing', 'unsubscribe_all')`,
          [orgId],
        ),
      ).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT sp3');

      // 4. Calling chat_opt_out_suppress without a valid inbound customer messageId under mcp_engage_write is refused.
      await client.query('SAVEPOINT sp4');
      await expect(
        client.query(`SELECT ludy_email.chat_opt_out_suppress($1::uuid, NULL::uuid)`, [contact.partyId]),
      ).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT sp4');

      // 5. Append-only / hardening guarantees (NB2): INSERT DEFAULT VALUES and DELETE on consent_event / subscription are refused.
      await client.query('SAVEPOINT sp5');
      await expect(client.query(`INSERT INTO ludy_email.consent_event DEFAULT VALUES`)).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT sp5');

      await client.query('SAVEPOINT sp6');
      await expect(client.query(`INSERT INTO ludy_email.subscription DEFAULT VALUES`)).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT sp6');

      await client.query('SAVEPOINT sp7');
      await expect(
        client.query(`DELETE FROM ludy_email.consent_event WHERE org_id = $1 AND contact_point_id = $2`, [orgId, cpRow.id]),
      ).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT sp7');

      await client.query('SAVEPOINT sp8');
      await expect(
        client.query(`DELETE FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2`, [orgId, cpRow.id]),
      ).rejects.toThrow();
      await client.query('ROLLBACK TO SAVEPOINT sp8');

      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('keeps email.contact.invite_approved strictly proposal-gated, double_opt_in pending only, and sweeps on PDPL erasure', async () => {
    const topic = await runtime.execute<{ id: string }>(
      'email.topic.create',
      { name: 'Bản tin mời từ chat', preferenceText: 'Bản tin sản phẩm', isDefault: false },
      { actor: asUser('owner'), orgId },
    );
    const contact = await seedContactWithChat('invite-inv-8187@example.com', 'Lê Văn Mời', 'Cho mình đăng ký nhận bản tin nhé');

    const engageGrantId = await insertGrant(users.owner!, 'company', ['ludy.read', 'ludy.engage.write']);
    const dy = grantActor('owner', engageGrantId, 'company', ['ludy.read', 'ludy.engage.write']);

    // Direct call to original email.contact.invite is refused for MCP.
    await expect(
      runtime.execute('email.contact.invite', { partyId: contact.partyId, topicId: topic.id, messageId: contact.msgId }, { actor: dy, orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Proposal twin creates a pending proposal; zero subscriptions and zero mail_message rows yet.
    const proposed = await runtime.execute<{ proposalId: string; status: string }>(
      'email.contact.invite_approved',
      { payload: { partyId: contact.partyId, topicId: topic.id, messageId: contact.msgId } },
      { actor: dy, orgId },
    );
    expect(proposed.status).toBe('pending');
    expect(
      (await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'email.contact.invite'`, [orgId])).rows[0]?.n,
    ).toBe('0');

    // Four-eyes human approval by admin executes the invite -> queues double_opt_in mail, subscription stays pending (never subscribed).
    await runtime.execute(
      'kernel.proposal.approve',
      { proposalId: proposed.proposalId },
      { actor: asMfa('admin'), orgId },
    );

    const subRows = (
      await sqlAdmin<{ status: string }>(
        `SELECT s.status FROM ludy_email.subscription s
          JOIN ludy_kernel.contact_point cp ON cp.org_id = s.org_id AND cp.id = s.contact_point_id
         WHERE s.org_id = $1 AND cp.party_id = $2 AND s.topic_id = $3`,
        [orgId, contact.partyId, topic.id],
      )
    ).rows;
    expect(subRows.map((r) => r.status)).toEqual(['pending']);

    const mailRows = (
      await sqlAdmin<{ source: string; template_key: string; stream: string }>(
        `SELECT source, template_key, stream FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'email.contact.invite'`,
        [orgId],
      )
    ).rows;
    expect(mailRows).toEqual([{ source: 'email.contact.invite', template_key: 'email.signup_confirm', stream: 'transactional' }]);

    // PDPL erasure sweeps and rejects any pending email.contact.invite_approved proposal referencing an erased party.
    const eraseContact = await seedContactWithChat('erase-inv-8187@example.com', 'Phạm Thị Xóa', 'Cho mình nhận tin');
    const pendingErase = await runtime.execute<{ proposalId: string; status: string }>(
      'email.contact.invite_approved',
      { payload: { partyId: eraseContact.partyId, topicId: topic.id, messageId: eraseContact.msgId } },
      { actor: dy, orgId },
    );
    expect(pendingErase.status).toBe('pending');

    await runtime.execute(
      'kernel.personal_data.erase',
      { value: 'erase-inv-8187@example.com' },
      { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() },
    );

    const swept = (
      await sqlAdmin<{ status: string; payload: Record<string, unknown> }>(
        `SELECT status, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [orgId, pendingErase.proposalId],
      )
    ).rows[0];
    expect(swept?.status).toBe('rejected');
    expect(swept?.payload).toEqual({ erased: true });
  });

  it('restricts email.wake.facts to company grants and emits zero PII in engage.email_welcome_missing bodies', async () => {
    const topic = await runtime.execute<{ id: string }>(
      'email.topic.create',
      { name: 'Chủ Đề Wake Bí Mật 8187', preferenceText: 'Bí mật wake', isDefault: false },
      { actor: asUser('owner'), orgId },
    );
    const cp = await runtime.execute<{ id: string }>(
      'email.contact.create',
      {
        email: 'wake-secret-8187@example.com',
        name: 'Khách Wake Bí Mật',
        topicIds: [topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      },
      { actor: asUser('owner'), orgId },
    );
    // Insert a confirm consent_event in this week to simulate double opt-in confirmation.
    await sqlAdmin(
      `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
       VALUES ($1, $2, $3, 'confirm', 'double_opt_in', 'double_opt_in', '{}'::jsonb, now())`,
      [orgId, cp.id, topic.id],
    );

    // Browser session and member-bound grant are refused.
    await expect(runtime.query('email.wake.facts', {}, { actor: asUser('owner'), orgId })).rejects.toBeInstanceOf(DomainError);
    const memberGrantId = await insertGrant(users.member!, 'member', ['ludy.member.read']);
    await expect(
      workerRuntime.query('email.wake.facts', {}, { actor: grantActor('member', memberGrantId, 'member', ['ludy.member.read', 'ludy.engage.write']), orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Company grant succeeds and returns only { topicId, on } (zero PII, zero topic names).
    const companyGrantId = await insertGrant(users.owner!, 'company', ['ludy.read', 'ludy.engage.write']);
    const facts = await workerRuntime.query<{ welcomeMissing: Array<{ topicId: string; on: string }> }>(
      'email.wake.facts',
      {},
      { actor: grantActor('owner', companyGrantId, 'company', ['ludy.read', 'ludy.engage.write']), orgId },
    );
    const match = facts.welcomeMissing.find((r) => r.topicId === topic.id);
    expect(match).toBeDefined();
    expect(Object.keys(match!).sort()).toEqual(['on', 'topicId']);
    expect(match!.on).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain('Chủ Đề Wake Bí Mật 8187');
    expect(serialized).not.toContain('wake-secret-8187@example.com');
    expect(serialized).not.toContain('Khách Wake Bí Mật');

    // wakeBody accepts { topic_id, on } and rejects extra/PII fields.
    const body = wakeBody({
      id: randomUUID(),
      type: 'engage.email_welcome_missing',
      created_at: new Date().toISOString(),
      org: orgId,
      grant: companyGrantId,
      data: { topic_id: match!.topicId, on: match!.on },
    });
    expect(body.data).toEqual({ topic_id: match!.topicId, on: match!.on });
    expect(() =>
      wakeBody({
        id: randomUUID(),
        type: 'engage.email_welcome_missing',
        created_at: new Date().toISOString(),
        org: orgId,
        grant: companyGrantId,
        data: { topic_id: match!.topicId, on: match!.on, topic_name: 'Chủ Đề' },
      }),
    ).toThrow();
  });
});
