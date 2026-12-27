// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, Wave 25-6 #12905): RBAC, legal-entity le_scope, cross-org isolation,
// and demoted-viewer chief-accountant refusal guarantees for finance.period_review.*.
// Self-contained under apps/kernel/test/invariant/ (imports only packages under test and ./fixtures/*).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { PeriodReviewSignoffView, PeriodReviewSummaryOut } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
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

suite('finance.period_review RBAC, le_scope, cross-org, and demoted-viewer invariants (#12905)', () => {
  const dbName = `ludy_test_period_review_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let org1: { orgId: string; owner: string; defaultEntityId: string; secondEntityId: string };
  let org2: { orgId: string; owner: string; defaultEntityId: string };
  let memberUserId: string;
  let viewerUserId: string;
  let externalAccUserId: string;
  let demotedChiefId: string;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'period-review-inv',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@period-review-inv.test`,
      name: null,
    });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const app = new URL(adminUrl);
    app.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    app.password = 'test-app-pw';
    pool = createDbPool({ connectionString: app.toString(), max: 4 }, dbIds);
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    const owner1 = await person('owner1');
    const created1 = await createOrg(rt, asUser(owner1), `Org1 ${randomUUID().slice(0, 6)}`);
    const owner2 = await person('owner2');
    const created2 = await createOrg(rt, asUser(owner2), `Org2 ${randomUUID().slice(0, 6)}`);

    memberUserId = await person('member');
    viewerUserId = await person('viewer');
    externalAccUserId = await person('ext-acc');
    demotedChiefId = await person('demoted-chief');

    const admin = createDbClient({ connectionString: adminUrl }, dbIds);
    await admin.connect();
    try {
      const def1 = (
        await admin.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
          [created1.orgId],
        )
      ).rows[0];
      const def2 = (
        await admin.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
          [created2.orgId],
        )
      ).rows[0];
      if (!def1 || !def2) throw new Error('Default legal entities missing');

      const secondEntityId = randomUUID();
      await admin.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
         VALUES ($1, $2, 'Branch B', 'branch', false, $3)`,
        [created1.orgId, secondEntityId, owner1],
      );

      await admin.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'),
                ($1, $3, 'viewer'),
                ($1, $4, 'viewer'),
                ($1, $5, 'viewer')`,
        [created1.orgId, memberUserId, viewerUserId, externalAccUserId, demotedChiefId],
      );
      await admin.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4),
                ($1, $5, 'finance.chief_accountant', NULL, $4)`,
        [created1.orgId, externalAccUserId, def1.id, owner1, demotedChiefId],
      );

      org1 = { orgId: created1.orgId, owner: owner1, defaultEntityId: def1.id, secondEntityId };
      org2 = { orgId: created2.orgId, owner: owner2, defaultEntityId: def2.id };
    } finally {
      await admin.end();
    }
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (adminUrl) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('enforces signoff_set RBAC, entity le_scope, cross-org isolation, and demoted-viewer denial', async () => {
    const periodYm = '2026-10';

    // Plain member and plain viewer cannot sign off.
    await expect(
      rt.execute(
        'finance.period_review.signoff_set',
        { periodYm, legalEntityId: org1.defaultEntityId, status: 'ready_for_filing' },
        { orgId: org1.orgId, actor: asUser(memberUserId) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.period_review.signoff_set',
        { periodYm, legalEntityId: org1.defaultEntityId, status: 'ready_for_filing' },
        { orgId: org1.orgId, actor: asUser(viewerUserId) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Plain viewer cannot create review queries.
    await expect(
      rt.execute(
        'finance.period_review.query_create',
        { periodYm, legalEntityId: org1.defaultEntityId, subject: 'Should fail' },
        { orgId: org1.orgId, actor: asUser(viewerUserId) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // External accountant can sign off on their scoped entity (defaultEntityId).
    const signoff = (await rt.execute(
      'finance.period_review.signoff_set',
      {
        periodYm,
        legalEntityId: org1.defaultEntityId,
        status: 'needs_changes',
        notes: 'Missing two purchase invoices.',
      },
      { orgId: org1.orgId, actor: asUser(externalAccUserId) },
    )) as PeriodReviewSignoffView;

    expect(signoff.status).toBe('needs_changes');
    expect(signoff.reviewerUserId).toBe(externalAccUserId);
    expect(signoff.reviewerRole).toBe('external_accountant');

    // External accountant CANNOT access or sign off on secondEntityId outside their le_scope.
    await expect(
      rt.execute(
        'finance.period_review.signoff_set',
        { periodYm, legalEntityId: org1.secondEntityId, status: 'ready_for_filing' },
        { orgId: org1.orgId, actor: asUser(externalAccUserId) },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });

    // Cross-org isolation: Org 2 sees zero Org 1 queries or sign-offs.
    const org2Summary = (await rt.query(
      'finance.period_review.summary',
      { periodYm, legalEntityId: org2.defaultEntityId, locale: 'en' },
      { orgId: org2.orgId, actor: asUser(org2.owner) },
    )) as PeriodReviewSummaryOut;
    expect(org2Summary.signoff).toBeNull();
    expect(org2Summary.queries).toHaveLength(0);

    // Demoted viewer with leftover finance.chief_accountant assignment must NOT retain sign-off or query write rights.
    const demotedSummary = (await rt.query(
      'finance.period_review.summary',
      { periodYm, legalEntityId: org1.defaultEntityId, locale: 'en' },
      { orgId: org1.orgId, actor: asUser(demotedChiefId) },
    )) as PeriodReviewSummaryOut;
    expect(demotedSummary.canSignOff).toBe(false);
    expect(demotedSummary.canWriteQueries).toBe(false);

    await expect(
      rt.execute(
        'finance.period_review.signoff_set',
        { periodYm, legalEntityId: org1.defaultEntityId, status: 'ready_for_filing' },
        { orgId: org1.orgId, actor: asUser(demotedChiefId) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.period_review.query_create',
        { periodYm, legalEntityId: org1.defaultEntityId, subject: 'Demoted chief should fail' },
        { orgId: org1.orgId, actor: asUser(demotedChiefId) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });
});
