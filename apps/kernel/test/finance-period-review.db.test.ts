// SPDX-License-Identifier: AGPL-3.0-only
// Integration tests for Wave 25-6 (#12905): Vendor-Neutral External Accountant Period Review & Query Hub.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import type {
  PeriodReviewQueryRow,
  PeriodReviewSignoffView,
  PeriodReviewSummaryOut,
} from '@ludy/kernel-contract';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('finance.period_review (Wave 25-6 #12905)', () => {
  const dbName = `ludy_test_period_review_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let org1: { orgId: string; owner: string; defaultEntityId: string; secondEntityId: string };
  let org2: { orgId: string; owner: string; defaultEntityId: string };
  let memberUserId: string;
  let viewerUserId: string;
  let externalAccUserId: string;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@period-review.test`,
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

    const owner1 = await person('owner1');
    const created1 = await createOrg(rt, asUser(owner1), `Org1 ${randomUUID().slice(0, 6)}`);
    const owner2 = await person('owner2');
    const created2 = await createOrg(rt, asUser(owner2), `Org2 ${randomUUID().slice(0, 6)}`);

    memberUserId = await person('member');
    viewerUserId = await person('viewer');
    externalAccUserId = await person('ext-acc');

    const admin = new pg.Client({ connectionString: adminUrl });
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

      // Add member, plain viewer, and external_accountant (viewer scoped to default entity only).
      await admin.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'),
                ($1, $3, 'viewer'),
                ($1, $4, 'viewer')`,
        [created1.orgId, memberUserId, viewerUserId, externalAccUserId],
      );
      await admin.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [created1.orgId, externalAccUserId, def1.id, owner1],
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

  it('runs full query lifecycle (create, reply, resolve, reopen) and records structural-only audit', async () => {
    const periodYm = '2026-11';
    const sensitiveSubject = 'Nguyen Van A missing VAT invoice 0123456';
    const sensitiveReply = 'Attached invoice from Tran Thi B';

    const created = (await rt.execute(
      'finance.period_review.query_create',
      {
        periodYm,
        legalEntityId: org1.defaultEntityId,
        subject: sensitiveSubject,
        question: 'Please confirm invoice date and VAT rate.',
      },
      { orgId: org1.orgId, actor: asUser(externalAccUserId) },
    )) as PeriodReviewQueryRow;

    expect(created.status).toBe('open');
    expect(created.periodYm).toBe(periodYm);
    expect(created.legalEntityId).toBe(org1.defaultEntityId);
    expect(created.replies).toHaveLength(0);

    const replied = (await rt.execute(
      'finance.period_review.query_reply',
      {
        queryId: created.id,
        legalEntityId: org1.defaultEntityId,
        body: sensitiveReply,
      },
      { orgId: org1.orgId, actor: asUser(memberUserId) },
    )) as PeriodReviewQueryRow;

    expect(replied.status).toBe('answered');
    expect(replied.replies).toHaveLength(1);
    expect(replied.replies[0]?.authorRole).toBe('member');

    // Creator following up transitions query back to 'open' so it stays in the open queue.
    const followUp = (await rt.execute(
      'finance.period_review.query_reply',
      {
        queryId: created.id,
        legalEntityId: org1.defaultEntityId,
        body: 'Please also attach the XML file.',
      },
      { orgId: org1.orgId, actor: asUser(externalAccUserId) },
    )) as PeriodReviewQueryRow;
    expect(followUp.status).toBe('open');
    expect(followUp.replies).toHaveLength(2);

    const resolved = (await rt.execute(
      'finance.period_review.query_resolve',
      {
        queryId: created.id,
        legalEntityId: org1.defaultEntityId,
      },
      { orgId: org1.orgId, actor: asUser(externalAccUserId) },
    )) as PeriodReviewQueryRow;

    expect(resolved.status).toBe('resolved');
    expect(resolved.resolvedBy).toBe(externalAccUserId);
    expect(resolved.resolvedAt).not.toBeNull();

    // Replying to a resolved query must fail with 409 PERIOD_REVIEW_QUERY_RESOLVED.
    await expect(
      rt.execute(
        'finance.period_review.query_reply',
        { queryId: created.id, body: 'Late reply' },
        { orgId: org1.orgId, actor: asUser(org1.owner) },
      ),
    ).rejects.toMatchObject({ code: 'PERIOD_REVIEW_QUERY_RESOLVED', status: 409 });

    // Reopen works cleanly.
    const reopened = (await rt.execute(
      'finance.period_review.query_resolve',
      { queryId: created.id, reopen: true },
      { orgId: org1.orgId, actor: asUser(org1.owner) },
    )) as PeriodReviewQueryRow;
    expect(reopened.status).toBe('open');
    expect(reopened.resolvedBy).toBeNull();

    // Verify structural-only audit (zero PII text in audit_event metadata).
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      const { rows } = await admin.query<{ detail: unknown }>(
        `SELECT detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command IN ('finance.period_review.query_create', 'finance.period_review.query_reply')`,
        [org1.orgId],
      );
      expect(rows.length).toBeGreaterThanOrEqual(2);
      const serialized = JSON.stringify(rows);
      expect(serialized).not.toContain('Nguyen Van A');
      expect(serialized).not.toContain('Tran Thi B');
    } finally {
      await admin.end();
    }
  });

  it('enforces signoff_set RBAC, entity le_scope, and cross-org isolation', async () => {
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

    // Summary aggregates Books Health, Tax Risk, Document Requests, queries, and sign-off.
    const summary = (await rt.query(
      'finance.period_review.summary',
      { periodYm, legalEntityId: org1.defaultEntityId, locale: 'vi' },
      { orgId: org1.orgId, actor: asUser(externalAccUserId) },
    )) as PeriodReviewSummaryOut;

    expect(summary.canSignOff).toBe(true);
    expect(summary.canWriteQueries).toBe(true);
    expect(summary.signoff?.status).toBe('needs_changes');
    expect(summary.booksHealth.score).toBeGreaterThanOrEqual(0);
    expect(summary.booksHealth.score).toBeLessThanOrEqual(100);
    expect(summary.taxRisk.applicable).toBe(true);

    // Cross-org isolation: Org 2 sees zero Org 1 queries or sign-offs.
    const org2Summary = (await rt.query(
      'finance.period_review.summary',
      { periodYm, legalEntityId: org2.defaultEntityId, locale: 'en' },
      { orgId: org2.orgId, actor: asUser(org2.owner) },
    )) as PeriodReviewSummaryOut;

    expect(org2Summary.signoff).toBeNull();
    expect(org2Summary.queries).toHaveLength(0);

    // Demoted viewer with leftover finance.chief_accountant assignment must NOT retain sign-off or query write rights.
    const demotedChiefId = await person('demoted-chief');
    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
        [org1.orgId, demotedChiefId],
      );
      await admin.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'finance.chief_accountant', NULL, $3)`,
        [org1.orgId, demotedChiefId, org1.owner],
      );
    } finally {
      await admin.end();
    }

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
