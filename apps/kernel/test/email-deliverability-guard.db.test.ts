// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for #10875: multi-domain default selection, DMARC policy persistence,
// External API 7-day bounce/complaint circuit breaker (evaluate + human-only R2 resume), and unified deliverability health query.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type QueuedMailBegin } from '@ludy/kernel';
import type {
  EmailApiGuardEvaluateResult,
  EmailApiGuardResumeResult,
  EmailDeliverabilityHealth,
  EmailFrom,
  EmailSenderDomain,
  EmailSenderDomainList,
} from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { EMAIL_DKIM_PROVIDER, configureEmail, emailCommands, emailQueries, newDomainMaterial } from '@ludy/mod-email';
import { processMailEvent } from '../src/mail-events.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'email' };

suite('email multi-domain default, API deliverability guard & health dashboard on PostgreSQL (#10875)', () => {
  const dbName = `ludy_test_email_guard_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  let ownerId = '';
  let memberId = '';
  let orgId = '';
  let mcpGrantId = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMcpGrant = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId: mcpGrantId, clientId: `client-${mcpGrantId}`, clientName: 'Test MCP', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
  });

  const admin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  };

  async function addDomain(domain: string): Promise<EmailSenderDomain> {
    const material = await newDomainMaterial();
    const sealed = vault.seal(material.privateKeyPem, { orgId, provider: EMAIL_DKIM_PROVIDER, externalAccountId: domain });
    return api.execute<EmailSenderDomain>(
      'email.sender_domain.add',
      {
        domain,
        dkimSelector: material.dkimSelector,
        dkimPublicKey: material.dkimPublicKey,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(ownerId), orgId },
    );
  }

  async function seedQueuedMail(opts: { stream: 'marketing' | 'transactional'; source: string }): Promise<string> {
    const rows = await admin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (
         org_id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at
       )
       VALUES ($1, $2, $3, $4, $5, ludy_kernel.mail_address_hash($5), 'Test', '{}'::jsonb, $6, 'queued', now() - interval '1 minute')
       RETURNING id`,
      [orgId, opts.stream, opts.source, opts.source, `user-${randomUUID().slice(0, 8)}@example.test`, `<${randomUUID()}@acme.test>`],
    );
    return rows[0]!.id;
  }

  async function seedMail(opts: {
    stream: 'marketing' | 'transactional';
    source: string;
    status: 'sent' | 'delivered' | 'bounced' | 'complained';
    sentAt?: Date;
    providerMessageId?: string;
  }): Promise<string> {
    const sentAt = opts.sentAt ?? new Date(Date.now() - 60_000);
    const providerMessageId = opts.providerMessageId ?? `prov-${randomUUID()}`;
    const rows = await admin<{ id: string }>(
      `INSERT INTO ludy_kernel.mail_message (
         org_id, stream, source, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at
       )
       VALUES ($1, $2, $3, $4, $5, ludy_kernel.mail_address_hash($5), 'Test', '{}'::jsonb, $6, 'queued', $7)
       RETURNING id`,
      [orgId, opts.stream, opts.source, opts.source, `user-${randomUUID().slice(0, 8)}@example.test`, `<${randomUUID()}@acme.test>`, sentAt],
    );
    const id = rows[0]!.id;
    await admin(`UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND id = $2`, [orgId, id]);
    await admin(
      `UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = $3, provider = 'ses', provider_message_id = $4 WHERE org_id = $1 AND id = $2`,
      [orgId, id, sentAt, providerMessageId],
    );
    if (opts.status !== 'sent') {
      await admin(`UPDATE ludy_kernel.mail_message SET status = $3 WHERE org_id = $1 AND id = $2`, [orgId, id, opts.status]);
    }
    return id;
  }

  async function seedMailEvent(
    messageId: string,
    kind: 'delivered' | 'bounce_hard' | 'bounce_soft' | 'complaint',
    occurredAt = new Date(Date.now() - 30_000),
  ): Promise<void> {
    await admin(
      `INSERT INTO ludy_kernel.mail_event (org_id, message_id, provider, provider_event_id, kind, occurred_at, detail)
       VALUES ($1, $2, 'ses', $3, $4, $5, '{}'::jsonb)`,
      [orgId, messageId, `evt-${randomUUID()}`, kind, occurredAt],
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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);

    const registered = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    };
    api = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

    configureEmail({
      spfInclude: 'amazonses.com',
      deploymentFrom: 'Ludy <noreply@ludy.test>',
      mailProvider: 'ses',
      complaintsSupported: true,
      requireVerifiedApiDomain: true,
    });

    const db = createDb(pool);
    ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: `owner-${randomUUID().slice(0, 8)}`,
      email: `owner-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Owner',
    });
    memberId = await upsertIdentity(db, {
      issuer: 'test',
      subject: `member-${randomUUID().slice(0, 8)}`,
      email: `member-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Member',
    });
    const org = await createOrg(api, asUser(ownerId), 'Cong ty Deliverability', randomUUID());
    orgId = org.orgId;
    await admin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, memberId]);
    mcpGrantId = randomUUID();
    await admin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test MCP', 'mcp.example.org', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgId, mcpGrantId, ownerId, `client-${mcpGrantId}`, `oauth-${mcpGrantId}`],
    );
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('sets default verified domain atomically, records dmarcPolicy, clears is_default on failure, and rejects pending/member/MCP callers', async () => {
    const d1 = await addDomain('alpha-guard.vn');
    const d2 = await addDomain('zeta-guard.vn');
    const pending = await addDomain('pending-guard.vn');

    // Pending domain cannot be set as default.
    await expect(
      api.execute('email.sender_domain.set_default', { id: pending.id }, { actor: asUser(ownerId), orgId }),
    ).rejects.toMatchObject({ code: 'SENDER_DOMAIN_NOT_VERIFIED', status: 422 });

    // Verify both domains with distinct DMARC policies.
    await worker.execute(
      'email.sender_domain.record_check',
      { id: d1.id, txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, dmarcPolicy: 'none', unavailable: false },
      { actor: SYSTEM, orgId },
    );
    await worker.execute(
      'email.sender_domain.record_check',
      { id: d2.id, txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, dmarcPolicy: 'reject', unavailable: false },
      { actor: SYSTEM, orgId },
    );

    // Member and MCP grant are refused.
    await expect(
      api.execute('email.sender_domain.set_default', { id: d2.id }, { actor: asUser(memberId), orgId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      api.execute('email.sender_domain.set_default', { id: d2.id }, { actor: asMcpGrant(ownerId), orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Pin zeta-guard.vn as default (overrides alphabetical alpha-guard.vn in resolveFrom).
    const pinned = await api.execute<EmailSenderDomain>(
      'email.sender_domain.set_default',
      { id: d2.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(pinned).toMatchObject({ id: d2.id, isDefault: true, dmarcPolicy: 'reject' });
    expect(
      await api.query<EmailFrom>('email.sender.from', { stream: 'transactional' }, { actor: asUser(ownerId), orgId }),
    ).toMatchObject({ ok: true, domain: 'zeta-guard.vn' });

    // Switching default to alpha-guard.vn atomically clears zeta-guard.vn.
    await api.execute('email.sender_domain.set_default', { id: d1.id }, { actor: asUser(ownerId), orgId });
    const listed = await api.query<EmailSenderDomainList>('email.sender_domain.list', {}, { actor: asUser(ownerId), orgId });
    expect(listed.domains.find((d) => d.id === d1.id)).toMatchObject({ isDefault: true, dmarcPolicy: 'none' });
    expect(listed.domains.find((d) => d.id === d2.id)).toMatchObject({ isDefault: false, dmarcPolicy: 'reject' });

    // When alpha-guard.vn turns failing, the trigger clears is_default so no non-verified domain stays default.
    await worker.execute(
      'email.sender_domain.record_check',
      { id: d1.id, txtOk: false, spfOk: false, dkimOk: false, dmarcPresent: false, dmarcPolicy: null, unavailable: false },
      { actor: SYSTEM, orgId },
    );
    const afterFail = await api.query<EmailSenderDomainList>('email.sender_domain.list', {}, { actor: asUser(ownerId), orgId });
    expect(afterFail.domains.find((d) => d.id === d1.id)).toMatchObject({ status: 'failing', isDefault: false, dmarcPolicy: null });
    // Restore d1 to verified so subsequent health checks see both verified domains.
    await worker.execute(
      'email.sender_domain.record_check',
      { id: d1.id, txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, dmarcPolicy: 'none', unavailable: false },
      { actor: SYSTEM, orgId },
    );
  });

  it('auto-pauses External API on 7-day bounce/complaint spike, notifies managers, enforces human-only R2 resume, and reports split deliverability health', async () => {
    // Non-API transactional message is ignored by email.api_guard.evaluate.
    const internalId = await seedMail({ stream: 'transactional', source: 'sign.otp', status: 'bounced' });
    await seedMailEvent(internalId, 'bounce_hard');
    const ignored = await worker.execute<EmailApiGuardEvaluateResult>(
      'email.api_guard.evaluate',
      { messageId: internalId, kind: 'bounce_hard' },
      { actor: SYSTEM, orgId },
    );
    expect(ignored).toEqual({ evaluated: false, paused: false, newlyPaused: false, reason: null });

    // Seed 99 External API sends with 6 hard bounces (below 100-message minimum volume floor) -> does not pause yet.
    const apiIds: string[] = [];
    for (let i = 0; i < 99; i += 1) {
      const isBounce = i < 6;
      const id = await seedMail({ stream: 'transactional', source: 'email.api_v1', status: isBounce ? 'bounced' : 'delivered' });
      apiIds.push(id);
      await seedMailEvent(id, isBounce ? 'bounce_hard' : 'delivered');
    }

    const belowFloorEval = await worker.execute<EmailApiGuardEvaluateResult>(
      'email.api_guard.evaluate',
      { messageId: apiIds[0]!, kind: 'bounce_hard' },
      { actor: SYSTEM, orgId },
    );
    expect(belowFloorEval).toEqual({
      evaluated: true,
      paused: false,
      newlyPaused: false,
      reason: null,
    });

    // Seed 2 Marketing sends (1 delivered, 1 soft bounce) to verify split stream health.
    const mkt1 = await seedMail({ stream: 'marketing', source: 'email.campaign', status: 'delivered' });
    const mkt2 = await seedMail({ stream: 'marketing', source: 'email.campaign', status: 'sent' });
    await seedMailEvent(mkt1, 'delivered');
    await seedMailEvent(mkt2, 'bounce_soft');

    // Resume before pause -> 409 API_GUARD_NOT_PAUSED.
    await expect(
      api.execute('email.api_guard.resume', {}, { actor: asUser(ownerId), orgId }),
    ).rejects.toMatchObject({ code: 'API_GUARD_NOT_PAUSED', status: 409 });

    // Seed an already-queued External API message and a non-API transactional message BEFORE the guard trips.
    const queuedApiId = await seedQueuedMail({ stream: 'transactional', source: 'email.api_v1' });
    const queuedInternalId = await seedQueuedMail({ stream: 'transactional', source: 'sign.otp' });

    // Adding the 100th External API send and processing its delivered webhook crosses the 100-message volume floor
    // (6/100 = 6% >= 5%) and automatically triggers email.api_guard.evaluate via processMailEvent.
    const hundredthProvId = `prov-100-${randomUUID()}`;
    const hundredthId = await seedMail({
      stream: 'transactional',
      source: 'email.api_v1',
      status: 'sent',
      providerMessageId: hundredthProvId,
    });
    apiIds.push(hundredthId);
    const evResult = await processMailEvent(
      { runtime: worker, workerDb },
      {
        provider: 'ses',
        providerEventId: `evt-100-${randomUUID()}`,
        providerMessageId: hundredthProvId,
        kind: 'delivered',
        occurredAt: new Date(Date.now() - 10_000).toISOString(),
        detail: {},
      },
    );
    expect(evResult).toMatchObject({ recorded: true, status: 'delivered' });

    // Already-queued External API mail is held by BOTH mail_queued_due and kernel.mail.queue.begin while paused,
    // while non-API transactional mail stays eligible for dequeue.
    const dueWhilePaused = await workerPool.query<{ message_id: string }>(
      'SELECT message_id FROM ludy_kernel.mail_queued_due(100, 600, true)',
    );
    const dueIdsPaused = dueWhilePaused.rows.map((r) => r.message_id);
    expect(dueIdsPaused).not.toContain(queuedApiId);
    expect(dueIdsPaused).toContain(queuedInternalId);

    const beginWhilePaused = await worker.execute<QueuedMailBegin>(
      'kernel.mail.queue.begin',
      { messageId: queuedApiId, provider: 'ses', safety: 'idempotent' },
      { actor: { type: 'system', component: 'kernel.mail' }, orgId },
    );
    expect(beginWhilePaused).toEqual({ action: 'none', reason: 'API_GUARD_PAUSED' });
    const heldRows = await admin<{ status: string }>(
      `SELECT status FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`,
      [orgId, queuedApiId],
    );
    expect(heldRows).toEqual([{ status: 'queued' }]);

    // Subsequent evaluate call is idempotent while already paused.
    const pauseEval = await worker.execute<EmailApiGuardEvaluateResult>(
      'email.api_guard.evaluate',
      { messageId: apiIds[0]!, kind: 'bounce_hard' },
      { actor: SYSTEM, orgId },
    );
    expect(pauseEval).toEqual({
      evaluated: true,
      paused: true,
      newlyPaused: false,
      reason: 'hard_bounce_rate',
    });

    // Owner receives required email.api_guard_paused notification; member does not.
    const notices = await admin<{ user_id: string; kind: string }>(
      `SELECT user_id, kind FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'email.api_guard_paused'`,
      [orgId],
    );
    expect(notices).toEqual([{ user_id: ownerId, kind: 'email.api_guard_paused' }]);

    // Deliverability health query requires owner/admin (member gets 403) and returns accurate split metrics + provider diagnostics.
    await expect(
      api.query('email.deliverability.health', {}, { actor: asUser(memberId), orgId }),
    ).rejects.toMatchObject({ status: 403 });

    const healthPaused = await api.query<EmailDeliverabilityHealth>(
      'email.deliverability.health',
      {},
      { actor: asUser(ownerId), orgId },
    );
    expect(healthPaused.marketing).toMatchObject({
      status: 'healthy',
      sent: 2,
      delivered: 1,
      hardBounced: 0,
      softBounced: 1,
      complained: 0,
      pausedAt: null,
    });
    expect(healthPaused.apiV1).toMatchObject({
      status: 'paused',
      sent: 100,
      delivered: 94,
      hardBounced: 6,
      complained: 0,
      pauseReason: 'hard_bounce_rate',
    });
    expect(healthPaused.apiV1.pausedAt).toBeTruthy();
    expect(healthPaused.provider).toEqual({
      mailProvider: 'ses',
      complaintsSupported: true,
      requireVerifiedDomain: true,
      spfInclude: 'amazonses.com',
      byoProvider: null,
    });
    expect(healthPaused.quotas.monthlySendCap).toBeGreaterThan(0);
    expect(healthPaused.domains.find((d) => d.domain === 'alpha-guard.vn')?.dmarcPolicy).toBe('none');
    expect(healthPaused.domains.find((d) => d.domain === 'zeta-guard.vn')?.dmarcPolicy).toBe('reject');

    // Member and MCP grant cannot resume the paused External API guard.
    await expect(
      api.execute('email.api_guard.resume', {}, { actor: asUser(memberId), orgId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      api.execute('email.api_guard.resume', {}, { actor: asMcpGrant(ownerId), orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Human owner resumes the guard -> clears pause and resets rolling window to resumedAt.
    const resumed = await api.execute<EmailApiGuardResumeResult>(
      'email.api_guard.resume',
      {},
      { actor: asUser(ownerId), orgId },
    );
    expect(resumed.resumed).toBe(true);
    expect(resumed.resumedAt).toBeTruthy();

    const healthResumed = await api.query<EmailDeliverabilityHealth>(
      'email.deliverability.health',
      {},
      { actor: asUser(ownerId), orgId },
    );
    expect(healthResumed.apiV1).toMatchObject({
      status: 'healthy',
      pausedAt: null,
      pauseReason: null,
      sent: 0,
      hardBounced: 0,
    });
    expect(healthResumed.apiV1.resumedAt).toBeTruthy();

    // Once resumed by an authorized human owner, the held External API message becomes eligible again.
    const dueAfterResume = await workerPool.query<{ message_id: string }>(
      'SELECT message_id FROM ludy_kernel.mail_queued_due(100, 600, true)',
    );
    expect(dueAfterResume.rows.map((r) => r.message_id)).toContain(queuedApiId);
    const beginAfterResume = await worker.execute<QueuedMailBegin>(
      'kernel.mail.queue.begin',
      { messageId: queuedApiId, provider: 'ses', safety: 'idempotent' },
      { actor: { type: 'system', component: 'kernel.mail' }, orgId },
    );
    expect(beginAfterResume).toMatchObject({ action: 'send', source: 'email.api_v1', attempt: 1 });
  });
});
