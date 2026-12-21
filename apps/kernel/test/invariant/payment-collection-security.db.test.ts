// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Tingee payment collection and Virtual Accounts (VA) foundation (Issue #9532):
//   1. Two-org cross-tenant RLS read and write denial across payment_collection_intent,
//      virtual_account_assignment, and payment_collection_webhook_event.
//   2. Invalid hex and non-hex 128-char webhook signatures rejected with 401 (never RangeError or 500).
//   3. Expired/future-skewed (>5 min) timestamps rejected with 400, and duplicate external_tx_id
//      deliveries deduplicated idempotently with zero duplicate proposals.
//   4. Verified webhook arrival creates ONLY a pending receipt-voucher proposal in ludy_kernel.proposal
//      with zero posted ludy_finance.journal_entry rows (human approval required).
// Keep this directory self-contained: import only package/app code under test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  SANDBOX_COLLECTION_SECRET,
  sandboxPaymentCollection,
  signSandboxCollectionWebhook,
  vietnamTimestamp,
} from '@ludy/payment-collection';
import type { PaymentCollectionIntentView, VirtualAccountAssignmentView } from '@ludy/kernel-contract';
import { acceptPaymentCollectionWebhook } from '../../src/payment-collection-hook.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('payment collection and VA security invariants (#9532)', () => {
  const dbName = `ludy_test_paycol_sec_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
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
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedOrg(label: string): Promise<{ orgId: string; ownerId: string }> {
    const ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@inv9532.test`,
      name: `Owner ${label}`,
    });
    const created = await createOrg(rt, asUser(ownerId), `Org ${label} ${randomUUID().slice(0, 6)}`);
    return { orgId: created.orgId, ownerId };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const app = new URL(adminUrl);
    app.username = dbIds.roleName('ludy_app');
    app.password = 'test-app-pw';
    pool = createDbPool({ connectionString: app.toString(), max: 4 }, dbIds);
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    const worker = new URL(adminUrl);
    worker.username = dbIds.roleName('ludy_worker');
    worker.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: worker.toString(), max: 4 }, dbIds);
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

  it('enforces 2-org cross-tenant RLS read and write isolation across intents and virtual accounts', async () => {
    const orgA = await seedOrg('paycol-a');
    const orgB = await seedOrg('paycol-b');

    const intentA = (await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'invoice',
        referenceId: 'INV-A-1001',
        amount: '1500000.00',
        currency: 'VND',
        description: 'Org A invoice collection',
      },
      { orgId: orgA.orgId, actor: asUser(orgA.ownerId) },
    )) as PaymentCollectionIntentView;

    const vaA = (await rt.execute(
      'finance.payment_collection.assign_va',
      {
        provider: 'sandbox',
        scopeKind: 'partner',
        referenceId: 'PARTNER-A-01',
        accountNumber: '88881111222233',
        accountName: 'CONG TY ORG A',
        bankCode: 'MB',
        currency: 'VND',
      },
      { orgId: orgA.orgId, actor: asUser(orgA.ownerId) },
    )) as VirtualAccountAssignmentView;

    // Org B reads zero intents and zero VAs belonging to Org A.
    const intentsSeenByB = (await rt.query(
      'finance.payment_collection.list_intents',
      { limit: 50 },
      { orgId: orgB.orgId, actor: asUser(orgB.ownerId) },
    )) as PaymentCollectionIntentView[];
    expect(intentsSeenByB).toEqual([]);

    const vasSeenByB = (await rt.query(
      'finance.payment_collection.list_vas',
      { limit: 50 },
      { orgId: orgB.orgId, actor: asUser(orgB.ownerId) },
    )) as VirtualAccountAssignmentView[];
    expect(vasSeenByB).toEqual([]);

    // Org B cannot mutate Org A's intent or VA.
    await expect(
      rt.execute(
        'finance.payment_collection.cancel_intent',
        { intentId: intentA.id },
        { orgId: orgB.orgId, actor: asUser(orgB.ownerId) },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(
      rt.execute(
        'finance.payment_collection.close_va',
        { vaAssignmentId: vaA.id },
        { orgId: orgB.orgId, actor: asUser(orgB.ownerId) },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Org A's intent and VA remain active/pending.
    const intentsA = (await rt.query(
      'finance.payment_collection.list_intents',
      { referenceId: 'INV-A-1001', limit: 10 },
      { orgId: orgA.orgId, actor: asUser(orgA.ownerId) },
    )) as PaymentCollectionIntentView[];
    expect(intentsA).toHaveLength(1);
    expect(intentsA[0]?.status).toBe('pending');
  });

  it('rejects non-hex 128-char signatures, wrong signatures, and stale timestamps cleanly; deduplicates replays and creates only a pending proposal (zero journal entries)', async () => {
    const orgA = await seedOrg('paycol-hook');
    const now = new Date('2026-12-17T06:00:00.000Z');
    const provider = sandboxPaymentCollection({ now: () => now });
    const parsedSecret = JSON.parse(SANDBOX_COLLECTION_SECRET) as { clientId: string; secretToken: string };

    const va = (await rt.execute(
      'finance.payment_collection.assign_va',
      {
        provider: 'sandbox',
        scopeKind: 'invoice',
        referenceId: 'INV-HOOK-2026',
        accountNumber: '88889999000011',
        accountName: 'KHACH HANG HOOK',
        bankCode: 'MB',
        expectedAmount: '750000.00',
        currency: 'VND',
      },
      { orgId: orgA.orgId, actor: asUser(orgA.ownerId) },
    )) as VirtualAccountAssignmentView;

    const intent = (await rt.execute(
      'finance.payment_collection.create_intent',
      {
        provider: 'sandbox',
        referenceKind: 'invoice',
        referenceId: 'INV-HOOK-2026',
        amount: '750000.00',
        currency: 'VND',
        virtualAccountNumber: va.accountNumber,
        bankCode: 'MB',
        description: 'Invoice INV-HOOK-2026',
      },
      { orgId: orgA.orgId, actor: asUser(orgA.ownerId) },
    )) as PaymentCollectionIntentView;

    const freshTs = vietnamTimestamp(now, true);
    const bodyBytes = new TextEncoder().encode(
      JSON.stringify({
        clientId: parsedSecret.clientId,
        transactionId: 'TX-WEBHOOK-9532-001',
        amount: '750000.00',
        referenceId: 'INV-HOOK-2026',
        accountNumber: va.accountNumber,
        paidAt: now.toISOString(),
      }),
    );

    // 1. Non-hex 128-char signature must return 401 cleanly (no RangeError, no 500).
    const nonHexOutcome = await acceptPaymentCollectionWebhook(
      workerRt,
      provider,
      SANDBOX_COLLECTION_SECRET,
      {
        orgId: orgA.orgId,
        headers: { 'x-request-timestamp': freshTs, 'x-signature': 'z'.repeat(128) },
        body: bodyBytes,
      },
      now.getTime(),
    );
    expect(nonHexOutcome).toEqual({ status: 401, code: 'WEBHOOK_UNAUTHORIZED' });

    // 2. Wrong valid-hex 128-char signature must return 401 cleanly.
    const wrongHexOutcome = await acceptPaymentCollectionWebhook(
      workerRt,
      provider,
      SANDBOX_COLLECTION_SECRET,
      {
        orgId: orgA.orgId,
        headers: { 'x-request-timestamp': freshTs, 'x-signature': '0'.repeat(128) },
        body: bodyBytes,
      },
      now.getTime(),
    );
    expect(wrongHexOutcome).toEqual({ status: 401, code: 'WEBHOOK_UNAUTHORIZED' });

    // 3. Expired timestamp (>5 min old) must return 400 WEBHOOK_STALE.
    const staleTs = vietnamTimestamp(new Date(now.getTime() - 6 * 60_000), true);
    const staleSig = signSandboxCollectionWebhook(parsedSecret.secretToken, staleTs, bodyBytes);
    const staleOutcome = await acceptPaymentCollectionWebhook(
      workerRt,
      provider,
      SANDBOX_COLLECTION_SECRET,
      {
        orgId: orgA.orgId,
        headers: { 'x-request-timestamp': staleTs, 'x-signature': staleSig },
        body: bodyBytes,
      },
      now.getTime(),
    );
    expect(staleOutcome).toEqual({ status: 400, code: 'WEBHOOK_STALE' });

    // 4. Valid signed webhook marks intent paid and creates ONE pending receipt-voucher proposal.
    const validSig = signSandboxCollectionWebhook(parsedSecret.secretToken, freshTs, bodyBytes);
    const first = await acceptPaymentCollectionWebhook(
      workerRt,
      provider,
      SANDBOX_COLLECTION_SECRET,
      {
        orgId: orgA.orgId,
        headers: { 'x-request-timestamp': freshTs, 'x-signature': validSig },
        body: bodyBytes,
      },
      now.getTime(),
    );
    expect(first.status).toBe(200);
    if (first.status !== 200) return;
    expect(first.result.duplicate).toBe(false);
    expect(first.result.matched).toBe(true);
    expect(first.result.intentId).toBe(intent.id);
    expect(first.result.vaAssignmentId).toBe(va.id);
    expect(first.result.proposalId).toBeTruthy();

    // 5. Replaying the same external_tx_id returns duplicate: true with zero new proposals.
    const replay = await acceptPaymentCollectionWebhook(
      workerRt,
      provider,
      SANDBOX_COLLECTION_SECRET,
      {
        orgId: orgA.orgId,
        headers: { 'x-request-timestamp': freshTs, 'x-signature': validSig },
        body: bodyBytes,
      },
      now.getTime(),
    );
    expect(replay.status).toBe(200);
    if (replay.status !== 200) return;
    expect(replay.result.duplicate).toBe(true);
    expect(replay.result.proposalId).toBe(first.result.proposalId);

    // 6. Verify DB state: intent is paid, exactly 1 pending receipt-voucher proposal exists,
    //    and ZERO journal_entry rows were posted automatically (human approval required).
    const state = await admin(async (c) => {
      const intentRow = await c.query<{ status: string }>(
        'SELECT status FROM ludy_finance.payment_collection_intent WHERE org_id = $1 AND id = $2',
        [orgA.orgId, intent.id],
      );
      const proposals = await c.query<{ id: string; status: string; command: string; kind: string }>(
        'SELECT id, status, command, kind FROM ludy_kernel.proposal WHERE org_id = $1',
        [orgA.orgId],
      );
      const journals = await c.query<{ id: string }>(
        'SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1',
        [orgA.orgId],
      );
      const events = await c.query<{ signature_sha512: string }>(
        'SELECT signature_sha512 FROM ludy_finance.payment_collection_webhook_event WHERE org_id = $1',
        [orgA.orgId],
      );
      return {
        intentStatus: intentRow.rows[0]?.status,
        proposals: proposals.rows,
        journalCount: journals.rows.length,
        events: events.rows,
      };
    });

    expect(state.intentStatus).toBe('paid');
    expect(state.proposals).toHaveLength(1);
    expect(state.proposals[0]).toMatchObject({
      id: first.result.proposalId,
      status: 'pending',
      kind: 'finance.cash_voucher',
      command: 'finance.voucher.record',
    });
    expect(state.journalCount).toBe(0);
    expect(state.events).toHaveLength(1);
    expect(state.events[0]?.signature_sha512).not.toBe(validSig);
  });
});
