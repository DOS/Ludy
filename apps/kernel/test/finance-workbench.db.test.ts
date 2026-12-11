// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Accounting Workbench live summary query & RPC (Wave 69a, Issue #8102):
// verifies org and legal-entity tenant isolation, pending purchase/sale intake + proposal counts,
// active fixed assets + prepaid costs + recurring templates, and periodicReadyCount aggregation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-workbench-8102';
const ISSUER = 'ludy-auth';

class MemoryStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

interface Account {
  subject: string;
  email: string;
  session: string;
}

const account = (name: string): Account => ({
  subject: randomUUID(),
  email: `${name}@workbench-8102.test`,
  session: randomUUID(),
});

const suite = ADMIN ? describe : describe.skip;

suite('finance.workbench.summary (#8102)', () => {
  const dbName = `ludy_test_workbench_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const ownerA = account('owner-a');
  const ownerB = account('owner-b');
  let orgA = { slug: '', orgId: '', defaultEntityId: '', secondEntityId: '', batchA1: '', batchA2: '' };
  let orgB = { slug: '', orgId: '', defaultEntityId: '', batchB: '' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function tokenFor(who: Account) {
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, token: string, input: unknown, slug: string | null) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> };
  }

  async function seedIntakeItem(params: {
    orgId: string;
    legalEntityId: string;
    batchId: string;
    createdBy: string;
    direction: 'purchase' | 'sale';
    status: 'pending' | 'classified' | 'approved' | 'rejected';
  }) {
    const fileId = randomUUID();
    const itemId = randomUUID();
    const sha = createHash('sha256').update(fileId).digest('hex');
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'application/xml', 1024, 'upload', $7)`,
        [params.orgId, fileId, sha, `org/${params.orgId}/${sha}`, `content:${sha}`, `${itemId}.xml`, params.createdBy],
      );
      await c.query(
        `INSERT INTO ludy_finance.intake_item (
           org_id, id, legal_entity_id, batch_id, file_id, filename, content_type,
           status, target_kind, direction, confidence_tier, classifier_tier, created_by
         ) VALUES (
           $1, $2, $3, $4, $5, $6, 'application/xml',
           $7, $8, $9, 'high', 'tier1_deterministic', $10
         )`,
        [
          params.orgId,
          itemId,
          params.legalEntityId,
          params.batchId,
          fileId,
          `${itemId}.xml`,
          params.status,
          params.direction === 'sale' ? 'sale_invoice' : 'purchase_invoice',
          params.direction,
          params.createdBy,
        ],
      );
    });
  }

  async function seedProposal(params: {
    orgId: string;
    legalEntityId: string;
    approverId: string;
    direction: 'purchase' | 'sale';
    status?: 'pending' | 'executed' | 'rejected' | 'failed';
  }) {
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.proposal (
           org_id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors
         ) VALUES (
           $1, $2, 'finance.purchase', 'finance.purchase.record', $3, 'Hoa don cho duyet', $4::jsonb, ARRAY[$5::uuid], '[]'::jsonb
         )`,
        [
          params.orgId,
          params.legalEntityId,
          params.status ?? 'pending',
          JSON.stringify({ direction: params.direction }),
          params.approverId,
        ],
      );
    });
  }

  async function seedFixedAsset(params: {
    orgId: string;
    legalEntityId: string;
    kind: 'fixed_asset' | 'prepaid_cost';
    endedMonth?: string | null;
    endedBy?: string | null;
  }) {
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.fixed_asset (
           org_id, id, kind, name, cost, asset_account, accumulated_account, expense_account,
           start_month, months, legal_entity_id, ended_month, end_reason, ended_by
         ) VALUES (
           $1, $2, $3, 'Tai san thu', '12000000', $4, $5, '642',
           '2026-01-01', 12, $6, $7, $8, $9
         )`,
        [
          params.orgId,
          randomUUID(),
          params.kind,
          params.kind === 'fixed_asset' ? '211' : '242',
          params.kind === 'fixed_asset' ? '2141' : null,
          params.legalEntityId,
          params.endedMonth ?? null,
          params.endedMonth ? 'disposed' : null,
          params.endedMonth ? (params.endedBy ?? null) : null,
        ],
      );
    });
  }

  async function seedRecurringRule(params: {
    orgId: string;
    legalEntityId: string;
    active: boolean;
    createdBy: string;
  }) {
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.recurring_expense_template (
           org_id, id, legal_entity_id, label, category, voucher_type, amount,
           expense_account, cash_account, day_of_month, active, created_by
         ) VALUES (
           $1, $2, $3, 'Thue van phong', 'rent', 'bank_debit', '10000000',
           '642', '1121', 5, $4, $5
         )`,
        [params.orgId, randomUUID(), params.legalEntityId, params.active, params.createdBy],
      );
    });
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

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appUrl = login('ludy_app', 'test-app-pw');
    pool = createPool({ connectionString: appUrl, max: 6 });
    db = createDb(pool);
    runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({
      config,
      runtime,
      store,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
    });

    for (const who of [ownerA, ownerB]) {
      expect((await rpc('me/get', await tokenFor(who), undefined, null)).status).toBe(200);
    }

    const createdA = await rpc(
      'org/create',
      await tokenFor(ownerA),
      { name: 'Cong ty A', idempotencyKey: randomUUID() },
      null,
    );
    const createdB = await rpc(
      'org/create',
      await tokenFor(ownerB),
      { name: 'Cong ty B', idempotencyKey: randomUUID() },
      null,
    );

    const orgAId = String(createdA.body.orgId);
    const orgBId = String(createdB.body.orgId);

    const entityInfo = await admin(async (c) => {
      const userA = (
        await c.query<{ user_id: string }>(
          'SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 LIMIT 1',
          [orgAId],
        )
      ).rows[0]!.user_id;
      const userB = (
        await c.query<{ user_id: string }>(
          'SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 LIMIT 1',
          [orgBId],
        )
      ).rows[0]!.user_id;
      const leA = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgAId],
        )
      ).rows[0]!.id;
      const leA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
         VALUES ($1, $2, 'Chi nhanh 2', 'branch', false, $3)`,
        [orgAId, leA2, userA],
      );
      const leB = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgBId],
        )
      ).rows[0]!.id;

      const batchA1 = randomUUID();
      const batchA2 = randomUUID();
      const batchB = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.intake_batch (org_id, id, legal_entity_id, status, created_by)
         VALUES ($1, $2, $3, 'open', $4), ($1, $5, $6, 'open', $4), ($7, $8, $9, 'open', $10)`,
        [orgAId, batchA1, leA, userA, batchA2, leA2, orgBId, batchB, leB, userB],
      );
      return { userA, userB, leA, leA2, leB, batchA1, batchA2, batchB };
    });

    orgA = {
      slug: String(createdA.body.slug),
      orgId: orgAId,
      defaultEntityId: entityInfo.leA,
      secondEntityId: entityInfo.leA2,
      batchA1: entityInfo.batchA1,
      batchA2: entityInfo.batchA2,
    };
    orgB = {
      slug: String(createdB.body.slug),
      orgId: orgBId,
      defaultEntityId: entityInfo.leB,
      batchB: entityInfo.batchB,
    };

    // Seed Org A default entity:
    // - 2 pending/classified purchase intake + 1 approved purchase (ignored) + 1 pending purchase proposal = 3 pendingPurchaseCount
    // - 1 pending sale intake + 1 pending sale proposal = 2 pendingSaleCount
    // - 2 active fixed assets + 1 ended fixed asset (ignored) = 2 activeAssetsCount
    // - 1 active prepaid cost = 1 activePrepaidCount
    // - 2 active recurring rules + 1 inactive rule (ignored) = 2 dueRecurringRulesCount
    // => periodicReadyCount = 2 + 1 + 2 = 5
    await seedIntakeItem({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, batchId: orgA.batchA1, createdBy: entityInfo.userA, direction: 'purchase', status: 'pending' });
    await seedIntakeItem({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, batchId: orgA.batchA1, createdBy: entityInfo.userA, direction: 'purchase', status: 'classified' });
    await seedIntakeItem({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, batchId: orgA.batchA1, createdBy: entityInfo.userA, direction: 'purchase', status: 'approved' });
    await seedIntakeItem({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, batchId: orgA.batchA1, createdBy: entityInfo.userA, direction: 'sale', status: 'pending' });
    await seedProposal({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, approverId: entityInfo.userA, direction: 'purchase', status: 'pending' });
    await seedProposal({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, approverId: entityInfo.userA, direction: 'sale', status: 'pending' });
    await seedFixedAsset({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, kind: 'fixed_asset' });
    await seedFixedAsset({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, kind: 'fixed_asset' });
    await seedFixedAsset({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, kind: 'fixed_asset', endedMonth: '2026-06-01', endedBy: entityInfo.userA });
    await seedFixedAsset({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, kind: 'prepaid_cost' });
    await seedRecurringRule({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, active: true, createdBy: entityInfo.userA });
    await seedRecurringRule({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, active: true, createdBy: entityInfo.userA });
    await seedRecurringRule({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, active: false, createdBy: entityInfo.userA });

    // Seed Org A second entity (must stay isolated from default entity):
    await seedIntakeItem({ orgId: orgA.orgId, legalEntityId: orgA.secondEntityId, batchId: orgA.batchA2, createdBy: entityInfo.userA, direction: 'purchase', status: 'pending' });
    await seedFixedAsset({ orgId: orgA.orgId, legalEntityId: orgA.secondEntityId, kind: 'prepaid_cost' });

    // Seed Org B (must stay isolated from Org A):
    await seedIntakeItem({ orgId: orgB.orgId, legalEntityId: orgB.defaultEntityId, batchId: orgB.batchB, createdBy: entityInfo.userB, direction: 'sale', status: 'classified' });
    await seedRecurringRule({ orgId: orgB.orgId, legalEntityId: orgB.defaultEntityId, active: true, createdBy: entityInfo.userB });
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('aggregates live counts for default entity and excludes ended/approved/inactive rows', async () => {
    const res = await rpc('financeWorkbench/summary', await tokenFor(ownerA), {}, orgA.slug);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      legalEntityId: orgA.defaultEntityId,
      pendingPurchaseCount: 3,
      pendingSaleCount: 2,
      activeAssetsCount: 2,
      activePrepaidCount: 1,
      dueRecurringRulesCount: 2,
      unmatchedBankLinesCount: 0,
      periodicReadyCount: 5,
    });
  });

  it('isolates counts across legal entities in the same org', async () => {
    const res = await rpc(
      'financeWorkbench/summary',
      await tokenFor(ownerA),
      { legalEntityId: orgA.secondEntityId },
      orgA.slug,
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      legalEntityId: orgA.secondEntityId,
      pendingPurchaseCount: 1,
      pendingSaleCount: 0,
      activeAssetsCount: 0,
      activePrepaidCount: 1,
      dueRecurringRulesCount: 0,
      unmatchedBankLinesCount: 0,
      periodicReadyCount: 1,
    });
  });

  it('isolates counts across organizations', async () => {
    const resB = await rpc('financeWorkbench/summary', await tokenFor(ownerB), {}, orgB.slug);
    expect(resB.status).toBe(200);
    expect(resB.body).toEqual({
      legalEntityId: orgB.defaultEntityId,
      pendingPurchaseCount: 0,
      pendingSaleCount: 1,
      activeAssetsCount: 0,
      activePrepaidCount: 0,
      dueRecurringRulesCount: 1,
      unmatchedBankLinesCount: 0,
      periodicReadyCount: 1,
    });

    const crossEntity = await rpc(
      'financeWorkbench/summary',
      await tokenFor(ownerB),
      { legalEntityId: orgA.defaultEntityId },
      orgB.slug,
    );
    expect(crossEntity.status).toBe(403);
  });
});
