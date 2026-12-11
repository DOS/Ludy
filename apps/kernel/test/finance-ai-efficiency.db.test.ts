// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ly AI Quality & Efficiency Metrics query & RPC (Wave 68c, Issue #8067):
// verifies org and legal-entity tenant isolation, 30/60/90 day window filtering,
// and accurate straight-through, zero-AI, triage speed, and learned rules counts.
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
const SECRET = 'test-only-jwt-secret-for-ai-efficiency-8067';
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
  email: `${name}@ai-efficiency-8067.test`,
  session: randomUUID(),
});

const suite = ADMIN ? describe : describe.skip;

suite('finance.ai_efficiency.summary (#8067)', () => {
  const dbName = `ludy_test_ai_efficiency_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    status: 'pending' | 'classified' | 'approved' | 'rejected';
    classifierTier: 'tier1_deterministic' | 'tier1_5_memory' | 'tier2_ai' | 'manual';
    createdAt: Date;
    approvedAt: Date | null;
    reclassifiedAt: Date | null;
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
           status, target_kind, confidence_tier, classifier_tier,
           created_by, reclassified_at, approved_at, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, 'application/xml',
           $7, 'purchase_invoice', 'high', $8,
           $9, $10, $11, $12, $12
         )`,
        [
          params.orgId,
          itemId,
          params.legalEntityId,
          params.batchId,
          fileId,
          `${itemId}.xml`,
          params.status,
          params.classifierTier,
          params.createdBy,
          params.reclassifiedAt,
          params.approvedAt,
          params.createdAt,
        ],
      );
    });
  }

  async function seedLearnedRule(params: {
    orgId: string;
    legalEntityId: string;
    confirmedBy: string;
    matchText: string;
  }) {
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.intake_classification_rule (
           org_id, id, legal_entity_id, match_kind, match_text, target_kind, confirmed_by
         ) VALUES ($1, $2, $3, 'filename_keyword', $4, 'purchase_invoice', $5)`,
        [params.orgId, randomUUID(), params.legalEntityId, params.matchText, params.confirmedBy],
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
        [orgAId, leA2, ownerA.subject],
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
        [orgAId, batchA1, leA, ownerA.subject, batchA2, leA2, orgBId, batchB, leB, ownerB.subject],
      );
      return { leA, leA2, leB, batchA1, batchA2, batchB };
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

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    // Org A default entity: 3 items within 30d, 1 item at 45d (only in 60d/90d), 1 item at 100d (outside all windows)
    await seedIntakeItem({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      batchId: orgA.batchA1,
      createdBy: ownerA.subject,
      status: 'approved',
      classifierTier: 'tier1_deterministic',
      createdAt: new Date(now - 2 * dayMs),
      approvedAt: new Date(now - 2 * dayMs + 30_000),
      reclassifiedAt: null,
    });
    await seedIntakeItem({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      batchId: orgA.batchA1,
      createdBy: ownerA.subject,
      status: 'approved',
      classifierTier: 'tier1_5_memory',
      createdAt: new Date(now - 5 * dayMs),
      approvedAt: new Date(now - 5 * dayMs + 90_000),
      reclassifiedAt: null,
    });
    await seedIntakeItem({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      batchId: orgA.batchA1,
      createdBy: ownerA.subject,
      status: 'approved',
      classifierTier: 'tier2_ai',
      createdAt: new Date(now - 10 * dayMs),
      approvedAt: new Date(now - 10 * dayMs + 150_000),
      reclassifiedAt: new Date(now - 10 * dayMs + 60_000),
    });
    // 45 days ago -> included in 60d and 90d, excluded from 30d
    await seedIntakeItem({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      batchId: orgA.batchA1,
      createdBy: ownerA.subject,
      status: 'classified',
      classifierTier: 'tier1_deterministic',
      createdAt: new Date(now - 45 * dayMs),
      approvedAt: null,
      reclassifiedAt: null,
    });
    // 100 days ago -> excluded from 30d/60d/90d
    await seedIntakeItem({
      orgId: orgA.orgId,
      legalEntityId: orgA.defaultEntityId,
      batchId: orgA.batchA1,
      createdBy: ownerA.subject,
      status: 'approved',
      classifierTier: 'tier1_deterministic',
      createdAt: new Date(now - 100 * dayMs),
      approvedAt: new Date(now - 100 * dayMs + 10_000),
      reclassifiedAt: null,
    });

    // Org A second legal entity: 1 item (must not leak into default entity)
    await seedIntakeItem({
      orgId: orgA.orgId,
      legalEntityId: orgA.secondEntityId,
      batchId: orgA.batchA2,
      createdBy: ownerA.subject,
      status: 'approved',
      classifierTier: 'tier2_ai',
      createdAt: new Date(now - 1 * dayMs),
      approvedAt: new Date(now - 1 * dayMs + 45_000),
      reclassifiedAt: null,
    });

    // Org B: 1 item + 1 learned rule (must not leak into Org A)
    await seedIntakeItem({
      orgId: orgB.orgId,
      legalEntityId: orgB.defaultEntityId,
      batchId: orgB.batchB,
      createdBy: ownerB.subject,
      status: 'approved',
      classifierTier: 'manual',
      createdAt: new Date(now - 1 * dayMs),
      approvedAt: new Date(now - 1 * dayMs + 60_000),
      reclassifiedAt: null,
    });

    // Learned rules: 2 for Org A default entity, 1 for Org A second entity, 1 for Org B
    await seedLearnedRule({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, confirmedBy: ownerA.subject, matchText: 'grab' });
    await seedLearnedRule({ orgId: orgA.orgId, legalEntityId: orgA.defaultEntityId, confirmedBy: ownerA.subject, matchText: 'vnpt' });
    await seedLearnedRule({ orgId: orgA.orgId, legalEntityId: orgA.secondEntityId, confirmedBy: ownerA.subject, matchText: 'viettel' });
    await seedLearnedRule({ orgId: orgB.orgId, legalEntityId: orgB.defaultEntityId, confirmedBy: ownerB.subject, matchText: 'fpt' });
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('computes accurate 30-day and 60-day metrics scoped to the active legal entity', async () => {
    const tokenA = await tokenFor(ownerA);

    const res30 = await rpc('financeIntake/efficiencySummary', tokenA, { windowDays: 30 }, orgA.slug);
    expect(res30.status).toBe(200);
    expect(res30.body).toEqual({
      legalEntityId: orgA.defaultEntityId,
      windowDays: 30,
      totalItems: 3,
      approvedCount: 3,
      straightThroughCount: 2,
      straightThroughRatePct: 66.7,
      zeroAiCount: 2,
      zeroAiHitRatePct: 66.7,
      tier2AiCount: 1,
      medianTriageSeconds: 90,
      estimatedMinutesSaved: 4,
      learnedRulesCount: 2,
      truncated: false,
    });

    const res60 = await rpc('financeIntake/efficiencySummary', tokenA, { windowDays: 60 }, orgA.slug);
    expect(res60.status).toBe(200);
    expect(res60.body).toEqual({
      legalEntityId: orgA.defaultEntityId,
      windowDays: 60,
      totalItems: 4,
      approvedCount: 3,
      straightThroughCount: 2,
      straightThroughRatePct: 66.7,
      zeroAiCount: 3,
      zeroAiHitRatePct: 75,
      tier2AiCount: 1,
      medianTriageSeconds: 90,
      estimatedMinutesSaved: 4,
      learnedRulesCount: 2,
      truncated: false,
    });
  });

  it('isolates metrics across legal entities and across tenants', async () => {
    const tokenA = await tokenFor(ownerA);
    const tokenB = await tokenFor(ownerB);

    const resA2 = await rpc(
      'financeIntake/efficiencySummary',
      tokenA,
      { legalEntityId: orgA.secondEntityId, windowDays: 30 },
      orgA.slug,
    );
    expect(resA2.status).toBe(200);
    expect(resA2.body).toEqual({
      legalEntityId: orgA.secondEntityId,
      windowDays: 30,
      totalItems: 1,
      approvedCount: 1,
      straightThroughCount: 1,
      straightThroughRatePct: 100,
      zeroAiCount: 0,
      zeroAiHitRatePct: 0,
      tier2AiCount: 1,
      medianTriageSeconds: 45,
      estimatedMinutesSaved: 2,
      learnedRulesCount: 1,
      truncated: false,
    });

    const resB = await rpc('financeIntake/efficiencySummary', tokenB, { windowDays: 90 }, orgB.slug);
    expect(resB.status).toBe(200);
    expect(resB.body).toEqual({
      legalEntityId: orgB.defaultEntityId,
      windowDays: 90,
      totalItems: 1,
      approvedCount: 1,
      straightThroughCount: 0,
      straightThroughRatePct: 0,
      zeroAiCount: 0,
      zeroAiHitRatePct: 0,
      tier2AiCount: 0,
      medianTriageSeconds: 60,
      estimatedMinutesSaved: 0,
      learnedRulesCount: 1,
      truncated: false,
    });
  });
});
