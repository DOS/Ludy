// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for recurring expense template cumulative editor tracking (#13776) on PostgreSQL 17:
// - ludy_tenant cannot UPDATE ludy_finance.recurring_expense_template.editor_user_ids directly (42501).
// - Non-staff INSERT ignores caller-supplied editor_user_ids (including 256-UUID DoS payloads) and created_by.
// - Non-staff content UPDATE preserves prior editors and appends ctx_user_id from authenticated context.
// - Non-staff INSERT into ludy_finance.recurring_expense_generation ignores caller-supplied template_editor_ids
//   and snapshots the parent template (or prior proposal's generation row on resubmit).
// - Duplicate recurring_expense_generation rows for the same (org_id, proposal_id) are rejected by
//   recurring_expense_generation_proposal_uq (23505), preserving FOUR_EYES_REQUIRED during manual voucher approval.
// Part of the invariant suite: keep it self-contained (package code under test and ./fixtures/* only).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  FinanceRecurringExpenseGenerateDraftsResult,
  FinanceRecurringExpenseTemplateSaved,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { enterUser } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('recurring template cumulative editor invariants (#13776)', () => {
  const dbName = `ludy_test_rec_editors_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let app: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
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

  async function asAppUser<T>(
    orgId: string,
    userId: string,
    fn: (c: pg.Client) => Promise<T>,
  ): Promise<T> {
    const c = createDbClient({ connectionString: appUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, userId, orgId);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      await c.end();
    }
  }

  let orgId = '';
  let entityId = '';
  let owner = '';
  let adminA = '';
  let adminB = '';
  let adminC = '';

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

    const u = new URL(adminUrl);
    u.username = dbIds.role('app');
    u.password = 'test-app-pw';
    appUrl = u.toString();

    const pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    app = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    const person = (name: string) =>
      upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${name}-${randomUUID().slice(0, 8)}@rec-inv.test`,
        name: null,
      });

    owner = await person('owner');
    adminA = await person('admin-a');
    adminB = await person('admin-b');
    adminC = await person('admin-c');

    orgId = (await createOrg(app, asUser(owner), 'Rec Inv Org')).orgId;
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'admin'), ($1, $4, 'admin')`,
        [orgId, adminA, adminB, adminC],
      );
      entityId = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`,
          [orgId],
        )
      ).rows[0]!.id;
    });
  }, 300_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('denies direct UPDATE of editor_user_ids and ignores forged INSERT values including 256-UUID DoS payloads', async () => {
    const forgedId = randomUUID();
    const dosIds = Array.from({ length: 256 }, () => randomUUID());

    // Direct INSERT with forged created_by and 256 forged editor_user_ids records only ctx_user_id (owner).
    const res = await asAppUser(orgId, owner, (c) =>
      c.query<{ id: string; editor_user_ids: string[] }>(
        `INSERT INTO ludy_finance.recurring_expense_template
           (org_id, legal_entity_id, label, category, voucher_type, amount, expense_account, cash_account, day_of_month, created_by, editor_user_ids)
         VALUES ($1, $2, 'Forged insert', 'rent', 'bank_debit', 5000000, '6422', '1121', 5, $3, $4::uuid[])
         RETURNING id, editor_user_ids`,
        [orgId, entityId, adminA, dosIds],
      ),
    );
    const tplId = res.rows[0]!.id;
    expect(res.rows[0]!.editor_user_ids).toEqual([owner]);

    // Direct UPDATE targeting editor_user_ids must be rejected with 42501 permission denied.
    await expect(
      asAppUser(orgId, adminA, (c) =>
        c.query(
          `UPDATE ludy_finance.recurring_expense_template SET amount = 9000000, editor_user_ids = ARRAY[$3::uuid] WHERE org_id = $1 AND id = $2`,
          [orgId, tplId, forgedId],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Content UPDATE without editor_user_ids preserves prior editors and appends ctx_user_id (adminA).
    const updated = await asAppUser(orgId, adminA, (c) =>
      c.query<{ editor_user_ids: string[] }>(
        `UPDATE ludy_finance.recurring_expense_template SET amount = 9000000 WHERE org_id = $1 AND id = $2 RETURNING editor_user_ids`,
        [orgId, tplId],
      ),
    );
    expect(updated.rows[0]!.editor_user_ids).toEqual([owner, adminA]);
  });

  it('enforces unique generation per proposal (23505), ignores forged template_editor_ids on fresh proposals, and keeps SoD', async () => {
    const tpl = await app.execute<FinanceRecurringExpenseTemplateSaved>(
      'finance.recurring_expense_template.set',
      {
        legalEntityId: entityId,
        label: 'Dịch vụ bảo mật',
        category: 'office_other',
        voucherType: 'bank_debit',
        amount: '3000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 10,
      },
      { actor: asUser(adminA), orgId, idempotencyKey: randomUUID() },
    );
    const gen = await app.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { legalEntityId: entityId, month: '2026-12', templateIds: [tpl.id] },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const proposalId = gen.created[0]!.proposalId;

    // Duplicate generation row for the same (org_id, proposal_id) is rejected by recurring_expense_generation_proposal_uq (23505).
    await expect(
      asAppUser(orgId, adminA, (c) =>
        c.query(
          `INSERT INTO ludy_finance.recurring_expense_generation
             (org_id, legal_entity_id, template_id, period_ym, proposal_id, template_editor_ids, created_by)
           VALUES ($1, $2, NULL, '2026-12', $3, ARRAY[$4::uuid, $5::uuid], $6)`,
          [orgId, entityId, proposalId, adminB, adminC, adminA],
        ),
      ),
    ).rejects.toMatchObject({ code: '23505' });

    // On a fresh proposal with no existing generation row, caller-supplied template_editor_ids are ignored:
    // template_id = NULL records [], while a valid template_id records solely the template's real editors.
    const freshEmpty = randomUUID();
    const freshWithTpl = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, eligible_approvers, authors)
         VALUES
           ($1, $2, 'cash_voucher', 'finance.voucher.record', 'pending', 'Fresh empty', '{}', ARRAY[$4::uuid, $5::uuid], '[{"type":"system","component":"test"}]'::jsonb),
           ($1, $3, 'cash_voucher', 'finance.voucher.record', 'pending', 'Fresh tpl', '{}', ARRAY[$4::uuid, $5::uuid], '[{"type":"system","component":"test"}]'::jsonb)`,
        [orgId, freshEmpty, freshWithTpl, owner, adminA],
      );
    });
    const forgedEmpty = await asAppUser(orgId, adminA, (c) =>
      c.query<{ template_editor_ids: string[] }>(
        `INSERT INTO ludy_finance.recurring_expense_generation
           (org_id, legal_entity_id, template_id, period_ym, proposal_id, template_editor_ids, created_by)
         VALUES ($1, $2, NULL, '2026-12', $3, ARRAY[$4::uuid, $5::uuid], $6)
         RETURNING template_editor_ids`,
        [orgId, entityId, freshEmpty, adminB, adminC, adminA],
      ),
    );
    expect(forgedEmpty.rows[0]!.template_editor_ids).toEqual([]);

    const forgedTpl = await asAppUser(orgId, adminA, (c) =>
      c.query<{ template_editor_ids: string[] }>(
        `INSERT INTO ludy_finance.recurring_expense_generation
           (org_id, legal_entity_id, template_id, period_ym, proposal_id, template_editor_ids, created_by)
         VALUES ($1, $2, $3, '2026-11', $4, ARRAY[$5::uuid, $6::uuid], $7)
         RETURNING template_editor_ids`,
        [orgId, entityId, tpl.id, freshWithTpl, adminB, adminC, adminA],
      ),
    );
    expect(forgedTpl.rows[0]!.template_editor_ids).toEqual([adminA]);

    // SoD holds: adminA cannot approve and kernel.inbox.get reports canApprove: false.
    const inboxAsEditor = await app.query<{ canApprove: boolean; approveReason: string }>(
      'kernel.inbox.get',
      { id: proposalId },
      { actor: asUser(adminA), orgId },
    );
    expect(inboxAsEditor.canApprove).toBe(false);
    expect(inboxAsEditor.approveReason).toBe('four_eyes');

    await expect(
      app.execute(
        'kernel.proposal.approve',
        { id: proposalId, revision: 1 },
        { actor: asUser(adminA), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FOUR_EYES_REQUIRED' });

    // Independent approver adminB approves cleanly.
    await app.execute(
      'kernel.proposal.approve',
      { id: proposalId, revision: 1 },
      { actor: asUser(adminB), orgId, idempotencyKey: randomUUID() },
    );
  });
});
