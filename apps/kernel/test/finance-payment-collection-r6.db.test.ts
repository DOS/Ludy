// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for Audit R6-1 (#9669, Refs #9673):
//   1. Cross-legal-entity (le_scope) tenancy isolation on intents, VAs, and webhook events + legalEntityId on proposals.
//   2. Server-side trust-boundary rejecting user-actor provider: 'tingee' on create_intent / assign_va.
//   3. Duplicate full-amount pending intent prevention on the same referenceId.
//   4. Webhook SQL expires_at filtering (no LIMIT 10 truncation), invoice-VA matching via matchedReferenceId,
//      partial-payment cumulative tracking ('partial' -> 'paid'), and retry idempotency using stored paid_at/amount.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  SANDBOX_COLLECTION_SECRET,
  sandboxPaymentCollection,
  signSandboxCollectionWebhook,
  vietnamTimestamp,
} from '@ludy/payment-collection';
import type { BookEntity, PaymentCollectionIntentView, VirtualAccountAssignmentView } from '@ludy/kernel-contract';
import { acceptPaymentCollectionWebhook } from '../src/payment-collection-hook.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('payment collection R6-1 hardening (#9669)', () => {
  const dbName = `ludy_test_paycol_r6_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedUser(label: string): Promise<{ userId: string; email: string }> {
    const email = `${label}-${randomUUID().slice(0, 8)}@r6-9669.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `User ${label}`,
    });
    return { userId, email };
  }

  async function inviteScopedMember(
    orgId: string,
    ownerId: string,
    user: { userId: string; email: string },
    legalEntityIds: string[],
  ): Promise<void> {
    const invited = (await rt.execute(
      'kernel.member.invite.create',
      { email: user.email, role: 'member', legalEntityIds },
      { orgId, actor: asUser(ownerId) },
    )) as { acceptPath: string };
    const token = invited.acceptPath.slice(invited.acceptPath.indexOf('#') + 1);
    await rt.executeOrgless('kernel.member.invite.accept', { token }, { actor: asUser(user.userId) });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: worker.toString(), max: 4 });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    await workerPool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }
  });

  it('enforces cross-legal-entity (le_scope) isolation and stamps legalEntityId on webhook voucher proposals', async () => {
    const owner = await seedUser('le-owner');
    const memberA = await seedUser('le-member-a');
    const memberB = await seedUser('le-member-b');
    const { orgId } = await createOrg(rt, asUser(owner.userId), `Org LE ${randomUUID().slice(0, 6)}`);

    const entities = (await rt.query('finance.legal_entities.list', {}, { orgId, actor: asUser(owner.userId) })) as BookEntity[];
    const entityA = entities.find((e) => e.isDefault)?.id;
    expect(entityA).toBeTruthy();

    const createdB = (await rt.execute(
      'kernel.legal_entity.create',
      { name: 'Chi nhanh B', kind: 'branch', taxCode: null, parentId: entityA! },
      { orgId, actor: asUser(owner.userId) },
    )) as { id: string };
    const entityB = createdB.id;

    await inviteScopedMember(orgId, owner.userId, memberA, [entityA!]);
    await inviteScopedMember(orgId, owner.userId, memberB, [entityB]);

    const intentA = (await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'invoice',
        referenceId: 'INV-LEA-01',
        amount: '500000.00',
        currency: 'VND',
        description: 'Entity A intent',
      },
      { orgId, actor: asUser(memberA.userId) },
    )) as PaymentCollectionIntentView;
    expect(intentA.legalEntityId).toBe(entityA);

    const vaB = (await rt.execute(
      'finance.payment_collection.assign_va',
      {
        provider: 'sandbox',
        scopeKind: 'invoice',
        referenceId: 'INV-LEB-01',
        accountNumber: '88995544332211',
        accountName: 'CHI NHANH B',
        bankCode: 'MB',
        expectedAmount: '900000.00',
        currency: 'VND',
      },
      { orgId, actor: asUser(memberB.userId) },
    )) as VirtualAccountAssignmentView;
    expect(vaB.legalEntityId).toBe(entityB);

    const intentB = (await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'invoice',
        referenceId: 'INV-LEB-01',
        amount: '900000.00',
        currency: 'VND',
        description: 'Entity B intent',
      },
      { orgId, actor: asUser(memberB.userId) },
    )) as PaymentCollectionIntentView;
    expect(intentB.legalEntityId).toBe(entityB);

    // Member A cannot see Entity B's intents or VAs, and cannot cancel/close them.
    const intentsSeenByA = (await rt.query(
      'finance.payment_collection.list_intents',
      { limit: 50 },
      { orgId, actor: asUser(memberA.userId) },
    )) as PaymentCollectionIntentView[];
    expect(intentsSeenByA.map((i) => i.id)).toEqual([intentA.id]);

    const vasSeenByA = (await rt.query(
      'finance.payment_collection.list_vas',
      { limit: 50 },
      { orgId, actor: asUser(memberA.userId) },
    )) as VirtualAccountAssignmentView[];
    expect(vasSeenByA).toEqual([]);

    await expect(
      rt.execute('finance.payment_collection.cancel_intent', { intentId: intentB.id }, { orgId, actor: asUser(memberA.userId) }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(
      rt.execute('finance.payment_collection.close_va', { vaAssignmentId: vaB.id }, { orgId, actor: asUser(memberA.userId) }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(
      rt.query('finance.payment_collection.list_intents', { legalEntityId: entityB, limit: 50 }, { orgId, actor: asUser(memberA.userId) }),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    // Owner (unrestricted scope) sees intents and VAs across BOTH Entity A and Entity B when legalEntityId is omitted.
    const ownerIntents = (await rt.query(
      'finance.payment_collection.list_intents',
      { limit: 50 },
      { orgId, actor: asUser(owner.userId) },
    )) as PaymentCollectionIntentView[];
    expect(ownerIntents.map((i) => i.id).sort()).toEqual([intentA.id, intentB.id].sort());

    const ownerVas = (await rt.query(
      'finance.payment_collection.list_vas',
      { limit: 50 },
      { orgId, actor: asUser(owner.userId) },
    )) as VirtualAccountAssignmentView[];
    expect(ownerVas.map((v) => v.id)).toEqual([vaB.id]);

    // Webhook matching Entity B's VA creates a proposal scoped to Entity B (and stamps webhook event with Entity B).
    const now = new Date('2026-12-17T08:00:00.000Z');
    const provider = sandboxPaymentCollection({ now: () => now });
    const parsedSecret = JSON.parse(SANDBOX_COLLECTION_SECRET) as { clientId: string; secretToken: string };
    const bodyBytes = new TextEncoder().encode(
      JSON.stringify({
        clientId: parsedSecret.clientId,
        transactionId: 'TX-LEB-001',
        amount: '900000.00',
        accountNumber: vaB.accountNumber,
        paidAt: now.toISOString(),
      }),
    );
    const ts = vietnamTimestamp(now, true);
    const sig = signSandboxCollectionWebhook(parsedSecret.secretToken, ts, bodyBytes);
    const outcome = await acceptPaymentCollectionWebhook(
      workerRt,
      provider,
      SANDBOX_COLLECTION_SECRET,
      { orgId, headers: { 'x-request-timestamp': ts, 'x-signature': sig }, body: bodyBytes },
      now.getTime(),
    );
    expect(outcome.status).toBe(200);
    if (outcome.status !== 200) return;
    expect(outcome.result.matched).toBe(true);
    expect(outcome.result.vaAssignmentId).toBe(vaB.id);
    expect(outcome.result.intentId).toBe(intentB.id);
    expect(outcome.result.proposalId).toBeTruthy();

    const dbCheck = await admin(async (c) => {
      const ev = await c.query<{ legal_entity_id: string; reference_id: string | null }>(
        'SELECT legal_entity_id, reference_id FROM ludy_finance.payment_collection_webhook_event WHERE org_id = $1 AND id = $2',
        [orgId, outcome.result.eventId],
      );
      const prop = await c.query<{ legal_entity_id: string }>(
        'SELECT legal_entity_id FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
        [orgId, outcome.result.proposalId],
      );
      return { event: ev.rows[0], proposal: prop.rows[0] };
    });
    expect(dbCheck.event).toEqual({ legal_entity_id: entityB, reference_id: 'INV-LEB-01' });
    expect(dbCheck.proposal).toEqual({ legal_entity_id: entityB });
  });

  it('blocks user actors from forging provider=tingee while allowing system actors', async () => {
    const owner = await seedUser('trust-owner');
    const { orgId } = await createOrg(rt, asUser(owner.userId), `Org Trust ${randomUUID().slice(0, 6)}`);

    await expect(
      rt.execute(
        'finance.payment_collection.create_intent',
        {
          provider: 'tingee',
          referenceKind: 'invoice',
          referenceId: 'INV-PHISH-01',
          amount: '1000000.00',
          currency: 'VND',
          paymentUrl: 'https://evil.example.com/pay',
          description: 'Forged link',
        },
        { orgId, actor: asUser(owner.userId) },
      ),
    ).rejects.toMatchObject({ code: 'PAYMENT_COLLECTION_PROVIDER_FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.payment_collection.assign_va',
        {
          provider: 'tingee',
          scopeKind: 'invoice',
          referenceId: 'INV-PHISH-02',
          accountNumber: '11112222333344',
          accountName: 'ATTACKER',
          bankCode: 'MB',
          currency: 'VND',
        },
        { orgId, actor: asUser(owner.userId) },
      ),
    ).rejects.toMatchObject({ code: 'PAYMENT_COLLECTION_PROVIDER_FORBIDDEN', status: 403 });

    // System actor can issue provider: 'tingee' records cleanly.
    const systemIntent = (await workerRt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'tingee',
        referenceKind: 'invoice',
        referenceId: 'INV-SYS-01',
        amount: '1000000.00',
        currency: 'VND',
        description: 'Server-issued Tingee link',
      },
      { orgId, actor: { type: 'system', component: 'tingee-api' } },
    )) as PaymentCollectionIntentView;
    expect(systemIntent.provider).toBe('tingee');
  });

  it('prevents duplicate full-amount pending intents, avoids LIMIT 10 truncation on expired intents, tracks partial payments, and retries using stored paid_at/amount', async () => {
    const owner = await seedUser('match-owner');
    const { orgId } = await createOrg(rt, asUser(owner.userId), `Org Match ${randomUUID().slice(0, 6)}`);
    const now = new Date('2026-12-17T09:00:00.000Z');
    const provider = sandboxPaymentCollection({ now: () => now });
    const parsedSecret = JSON.parse(SANDBOX_COLLECTION_SECRET) as { clientId: string; secretToken: string };

    // 1. Duplicate full-amount active pending intent on same referenceId is rejected (409 CONFLICT).
    const firstIntent = (await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'invoice',
        referenceId: 'INV-DUP-01',
        amount: '1000000.00',
        currency: 'VND',
        description: 'First full-amount intent',
      },
      { orgId, actor: asUser(owner.userId) },
    )) as PaymentCollectionIntentView;

    await expect(
      rt.execute(
        'finance.payment_collection.create_intent',
        {
          provider: 'sandbox',
          referenceKind: 'invoice',
          referenceId: 'INV-DUP-01',
          amount: '1000000.00',
          currency: 'VND',
          description: 'Duplicate full-amount intent',
        },
        { orgId, actor: asUser(owner.userId) },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });

    // 2. Partial payments: 400k -> 'partial', then 600k -> 'paid' with cumulative paidAmount = 1,000,000.0000.
    const sendHook = async (txId: string, payload: Record<string, unknown>) => {
      const bodyBytes = new TextEncoder().encode(
        JSON.stringify({ clientId: parsedSecret.clientId, transactionId: txId, ...payload }),
      );
      const ts = vietnamTimestamp(now, true);
      const sig = signSandboxCollectionWebhook(parsedSecret.secretToken, ts, bodyBytes);
      return acceptPaymentCollectionWebhook(
        workerRt,
        provider,
        SANDBOX_COLLECTION_SECRET,
        { orgId, headers: { 'x-request-timestamp': ts, 'x-signature': sig }, body: bodyBytes },
        now.getTime(),
      );
    };

    const part1 = await sendHook('TX-PARTIAL-1', { amount: '400000.00', referenceId: 'INV-DUP-01', paidAt: now.toISOString() });
    expect(part1.status).toBe(200);
    if (part1.status === 200) {
      expect(part1.result.intentId).toBe(firstIntent.id);
      expect(part1.result.matched).toBe(true);
    }

    const afterPart1 = (await rt.query(
      'finance.payment_collection.list_intents',
      { referenceId: 'INV-DUP-01', limit: 10 },
      { orgId, actor: asUser(owner.userId) },
    )) as PaymentCollectionIntentView[];
    expect(afterPart1[0]).toMatchObject({ id: firstIntent.id, status: 'partial', paidAmount: '400000.0000', paidAt: null });

    const part2 = await sendHook('TX-PARTIAL-2', { amount: '600000.00', referenceId: 'INV-DUP-01', paidAt: now.toISOString() });
    expect(part2.status).toBe(200);
    if (part2.status === 200) {
      expect(part2.result.intentId).toBe(firstIntent.id);
      expect(part2.result.matched).toBe(true);
    }

    const afterPart2 = (await rt.query(
      'finance.payment_collection.list_intents',
      { referenceId: 'INV-DUP-01', limit: 10 },
      { orgId, actor: asUser(owner.userId) },
    )) as PaymentCollectionIntentView[];
    expect(afterPart2[0]).toMatchObject({ id: firstIntent.id, status: 'paid', paidAmount: '1000000.0000' });
    expect(afterPart2[0]?.paidAt).toBeTruthy();

    // 3. 12 expired pending intents before 1 live intent: SQL expires_at filter prevents LIMIT 10 truncation.
    const expiredAt = new Date(now.getTime() - 60_000).toISOString();
    const futureAt = new Date(now.getTime() + 3_600_000).toISOString();
    for (let i = 0; i < 12; i += 1) {
      await rt.execute(
        'finance.payment_collection.create_intent',
        {
          provider: 'sandbox',
          referenceKind: 'invoice',
          referenceId: 'INV-EXP-12',
          amount: '250000.00',
          currency: 'VND',
          expiresAt: expiredAt,
          description: `Expired #${i}`,
        },
        { orgId, actor: asUser(owner.userId) },
      );
    }
    const liveIntent = (await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'invoice',
        referenceId: 'INV-EXP-12',
        amount: '250000.00',
        currency: 'VND',
        expiresAt: futureAt,
        description: 'Live intent after 12 expired',
      },
      { orgId, actor: asUser(owner.userId) },
    )) as PaymentCollectionIntentView;

    const expOutcome = await sendHook('TX-EXP-LIVE', { amount: '250000.00', referenceId: 'INV-EXP-12', paidAt: now.toISOString() });
    expect(expOutcome.status).toBe(200);
    if (expOutcome.status === 200) {
      expect(expOutcome.result.intentId).toBe(liveIntent.id);
      expect(expOutcome.result.matched).toBe(true);
    }

    // 4. Duplicate webhook retry after recoverable refusal uses stored existing.paid_at and existing.amount.
    const storedPaidAt = new Date('2025-01-15T04:00:00.000Z');
    const tamperedPaidAt = new Date('2025-02-20T09:00:00.000Z');
    // Lock 2025-01 (guaranteed ended) so initial proposal is refused with PERIOD_LOCKED -> processing_status = 'needs_review', proposal_id = null.
    await rt.execute('finance.period.lock', { month: '2025-01' }, { orgId, actor: asUser(owner.userId) });

    const firstLocked = await sendHook('TX-RETRY-STORED', {
      amount: '330000.00',
      referenceId: 'INV-RETRY-01',
      paidAt: storedPaidAt.toISOString(),
    });
    expect(firstLocked.status).toBe(200);
    if (firstLocked.status === 200) {
      expect(firstLocked.result.processingStatus).toBe('needs_review');
      expect(firstLocked.result.proposalId).toBeNull();
    }

    // Unlock 2025-01 and replay with a different amount/paidAt in the retry payload; server must use stored values.
    await rt.execute(
      'finance.period.unlock',
      { month: '2025-01', reason: 'Reopen period to verify webhook retry uses stored values' },
      { orgId, actor: asUser(owner.userId) },
    );
    const retried = await sendHook('TX-RETRY-STORED', {
      amount: '999999.00',
      referenceId: 'INV-TAMPERED',
      paidAt: tamperedPaidAt.toISOString(),
    });
    expect(retried.status).toBe(200);
    if (retried.status !== 200) return;
    expect(retried.result.duplicate).toBe(true);
    expect(retried.result.proposalId).toBeTruthy();

    const retryProposal = await admin(async (c) => {
      const res = await c.query<{ payload: { date: string; lines: Array<{ amount: string }> } }>(
        'SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
        [orgId, retried.result.proposalId],
      );
      return res.rows[0]?.payload;
    });
    expect(retryProposal?.date).toBe('2025-01-15');
    expect(retryProposal?.lines[0]?.amount).toBe('330000');
  });

  it('binds dispatch_target to intent/VA bank_tingee connection, fails closed on revocation, and preserves legacy NULL fallback (#13072)', async () => {
    const owner = await seedUser('bind-owner');
    const { orgId } = await createOrg(rt, asUser(owner.userId), `Org Bind ${randomUUID().slice(0, 6)}`);
    const systemActor = { type: 'system' as const, component: 'finance.payment_collection' };

    const connA = randomUUID();
    const connB = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by, updated_at)
         VALUES
           ($1, $2, 'bank_tingee', 'tingee-acct-a', 'Tingee A', 'active', $4, pg_catalog.now() - interval '10 minutes'),
           ($1, $3, 'bank_tingee', 'tingee-acct-b', 'Tingee B', 'active', $4, pg_catalog.now())`,
        [orgId, connA, connB, owner.userId],
      );
    });

    // Request live link and VA bound explicitly to connA even though connB has a newer updated_at.
    const intent = (await rt.execute(
      'finance.payment_collection.request_live_link',
      {
        connectionId: connA,
        referenceKind: 'invoice',
        referenceId: 'INV-BIND-01',
        amount: '450000.00',
        currency: 'VND',
        description: 'Bound to connA',
      },
      { orgId, actor: asUser(owner.userId) },
    )) as PaymentCollectionIntentView;
    expect(intent.connectionId).toBe(connA);

    const va = (await rt.execute(
      'finance.payment_collection.request_live_va',
      {
        connectionId: connA,
        scopeKind: 'invoice',
        referenceId: 'INV-BIND-VA-01',
        accountName: 'CONG TY BIND',
        bankCode: 'MB',
        expectedAmount: '450000.00',
        currency: 'VND',
      },
      { orgId, actor: asUser(owner.userId) },
    )) as VirtualAccountAssignmentView;
    expect(va.connectionId).toBe(connA);

    // dispatch_target must pick connA (not newer sibling connB) for create_link, create_va, and close_va.
    const linkTarget = (await workerRt.query(
      'finance.payment_collection.dispatch_target',
      { kind: 'create_link', intentId: intent.id },
      { orgId, actor: systemActor },
    )) as { connectionId: string | null };
    expect(linkTarget.connectionId).toBe(connA);

    const vaCreateTarget = (await workerRt.query(
      'finance.payment_collection.dispatch_target',
      { kind: 'create_va', vaAssignmentId: va.id },
      { orgId, actor: systemActor },
    )) as { connectionId: string | null };
    expect(vaCreateTarget.connectionId).toBe(connA);

    const vaCloseTarget = (await workerRt.query(
      'finance.payment_collection.dispatch_target',
      { kind: 'close_va', vaAssignmentId: va.id },
      { orgId, actor: systemActor },
    )) as { connectionId: string | null };
    expect(vaCloseTarget.connectionId).toBe(connA);

    // Revoke connA while connB remains active: dispatch_target MUST fail closed (null) and never switch to connB.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`,
        [orgId, connA],
      );
    });

    const revokedLink = (await workerRt.query(
      'finance.payment_collection.dispatch_target',
      { kind: 'create_link', intentId: intent.id },
      { orgId, actor: systemActor },
    )) as { connectionId: string | null };
    expect(revokedLink.connectionId).toBeNull();

    const revokedVaCreate = (await workerRt.query(
      'finance.payment_collection.dispatch_target',
      { kind: 'create_va', vaAssignmentId: va.id },
      { orgId, actor: systemActor },
    )) as { connectionId: string | null };
    expect(revokedVaCreate.connectionId).toBeNull();

    const revokedVaClose = (await workerRt.query(
      'finance.payment_collection.dispatch_target',
      { kind: 'close_va', vaAssignmentId: va.id },
      { orgId, actor: systemActor },
    )) as { connectionId: string | null };
    expect(revokedVaClose.connectionId).toBeNull();

    // Legacy row with channel_connection_id IS NULL still falls back to the org's latest active bank_tingee connection (connB).
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.payment_collection_intent SET channel_connection_id = NULL WHERE org_id = $1 AND id = $2`,
        [orgId, intent.id],
      );
    });
    const legacyFallback = (await workerRt.query(
      'finance.payment_collection.dispatch_target',
      { kind: 'create_link', intentId: intent.id },
      { orgId, actor: systemActor },
    )) as { connectionId: string | null };
    expect(legacyFallback.connectionId).toBe(connB);

    // Partial-column ON DELETE SET NULL (channel_connection_id) clears only channel_connection_id, keeping org_id intact.
    await admin(async (c) => {
      await c.query(`DELETE FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2`, [orgId, connA]);
      const check = await c.query<{ org_id: string; channel_connection_id: string | null }>(
        `SELECT org_id, channel_connection_id FROM ludy_finance.virtual_account_assignment WHERE org_id = $1 AND id = $2`,
        [orgId, va.id],
      );
      expect(check.rows).toHaveLength(1);
      expect(check.rows[0]?.org_id).toBe(orgId);
      expect(check.rows[0]?.channel_connection_id).toBeNull();
    });
  });
});
