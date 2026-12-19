// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (#8732, #8817): security invariants for 1-Page Owner Tax Confirmation Brief
// and Month-End Open-Item Carry-Forward:
// - Owner-only & user-only gate on finance.tax_brief.confirm (admin, viewer, system refused 403).
// - 409 TAX_BRIEF_STALE on stale ledgerFingerprint or stale briefSha256.
// - R3 fresh-MFA (STEP_UP_REQUIRED 403) escalation when hardBlockers > 0.
// - Append-only immutability on ludy_finance.owner_tax_confirmation (UPDATE/DELETE refused)
//   and deferred audit enforcement (unaudited INSERT refused at COMMIT with OWNER_TAX_CONFIRMATION_UNAUDITED).
// - Carry-forward resolve/retry RBAC (viewer/system refused 403) and strict legal-entity & cross-org isolation.
// Self-contained under apps/kernel/test/invariant/ (imports only workspace packages and ./fixtures/*).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeQueries,
  type CarryForwardListResult,
  type OwnerTaxBriefConfirmResult,
  type OwnerTaxBriefPeriodResult,
} from '@ludy/mod-finance';
import { enterUser } from './fixtures/context-token.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('owner tax brief and carry-forward security invariants (#8732, #8817)', () => {
  const dbName = `ludy_inv_owner_tax_brief_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgId = '';
  let otherOrgId = '';
  let owner = '';
  let adminUser = '';
  let viewer = '';
  let otherOwner = '';
  let entityA = '';
  let entityB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asFreshMfaUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string, displayName: string | null) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@owner-tax-brief-inv.test`,
      name: displayName,
    });

  async function postEntry(
    entity: string,
    date: string,
    description: string,
    lines: readonly [string, string, string][],
    targetOrg = orgId,
  ): Promise<string> {
    return admin(async (a) => {
      await a.query('BEGIN');
      try {
        const id = (
          await a.query<{ id: string }>(
            `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
             VALUES ($1, $2, $5, 'finance.journal_voucher', $3, $4) RETURNING id`,
            [targetOrg, date, randomUUID(), entity, description],
          )
        ).rows[0]?.id as string;
        let no = 1;
        for (const [account, debit, credit] of lines) {
          await a.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [targetOrg, id, no++, account, debit, credit],
          );
        }
        await a.query('COMMIT');
        return id;
      } catch (err) {
        await a.query('ROLLBACK');
        throw err;
      }
    });
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const pw = `test_${randomUUID().replaceAll('-', '')}`;
    await setRolePasswords(adminUrl, { ludy_app: pw, ludy_worker: pw });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = pw;
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    owner = await person('owner', 'Owner Invariant');
    adminUser = await person('admin', 'Admin Invariant');
    viewer = await person('viewer', 'Viewer Invariant');
    otherOwner = await person('other', 'Other Org Owner');

    const org = await createOrg(rt, asUser(owner), 'Brief Inv Co', randomUUID());
    orgId = org.orgId;
    const other = await createOrg(rt, asUser(otherOwner), 'Other Inv Co', randomUUID());
    otherOrgId = other.orgId;

    await admin(async (a) => {
      await a.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'viewer')`,
        [orgId, adminUser, viewer],
      );
      entityA = (
        await a.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
          [orgId],
        )
      ).rows[0]?.id as string;
      entityB = randomUUID();
      await a.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Second Entity', 'household', $3)`,
        [orgId, entityB, owner],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('refuses non-owner roles, non-user actors, and stale ledgerFingerprint or briefSha256 on tax brief confirm', async () => {
    const period = '2026-02';
    await postEntry(entityA, '2026-02-10', 'Clean PIT accrual', [
      ['6421', '1200000', '0'],
      ['3335', '0', '1200000'],
    ]);
    const initial = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );

    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        {
          period,
          legalEntityId: entityA,
          ledgerFingerprint: initial.ledgerFingerprint,
          briefSha256: initial.briefSha256,
        },
        { actor: asUser(adminUser), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        {
          period,
          legalEntityId: entityA,
          ledgerFingerprint: initial.ledgerFingerprint,
          briefSha256: initial.briefSha256,
        },
        { actor: asUser(viewer), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        {
          period,
          legalEntityId: entityA,
          ledgerFingerprint: initial.ledgerFingerprint,
          briefSha256: initial.briefSha256,
        },
        { actor: { type: 'system', component: 'invariant-test' }, orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Stale ledgerFingerprint refused with 409 TAX_BRIEF_STALE
    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        {
          period,
          legalEntityId: entityA,
          ledgerFingerprint: '0'.repeat(64),
          briefSha256: initial.briefSha256,
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'TAX_BRIEF_STALE', status: 409 });

    // Stale briefSha256 refused with 409 TAX_BRIEF_STALE even when ledgerFingerprint matches
    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        {
          period,
          legalEntityId: entityA,
          ledgerFingerprint: initial.ledgerFingerprint,
          briefSha256: 'f'.repeat(64),
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'TAX_BRIEF_STALE', status: 409 });
  });

  it('requires fresh MFA (R3) when hardBlockers > 0 and enforces append-only immutability + deferred audit', async () => {
    const period = '2026-04';
    await postEntry(entityA, '2026-04-15', 'Negative cash disbursement', [
      ['6421', '10000000', '0'],
      ['1111', '0', '10000000'],
    ]);

    const brief = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(brief.risk.hardBlockers).toBeGreaterThan(0);
    expect(brief.risk.requiredRiskLevel).toBe('R3');

    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        {
          period,
          legalEntityId: entityA,
          ledgerFingerprint: brief.ledgerFingerprint,
          briefSha256: brief.briefSha256,
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    const confirmed = await rt.execute<OwnerTaxBriefConfirmResult>(
      'finance.tax_brief.confirm',
      {
        period,
        legalEntityId: entityA,
        ledgerFingerprint: brief.ledgerFingerprint,
        briefSha256: brief.briefSha256,
      },
      { actor: asFreshMfaUser(owner), orgId },
    );
    expect(confirmed.riskLevel).toBe('R3');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await enterUser(client, owner, orgId);
      await expect(
        client.query(`UPDATE ludy_finance.owner_tax_confirmation SET risk_level = 'R2' WHERE org_id = $1 AND id = $2`, [
          orgId,
          confirmed.id,
        ]),
      ).rejects.toThrow();

      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await enterUser(client, owner, orgId);
      await expect(
        client.query(`DELETE FROM ludy_finance.owner_tax_confirmation WHERE org_id = $1 AND id = $2`, [orgId, confirmed.id]),
      ).rejects.toThrow();

      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await enterUser(client, owner, orgId);
      await client.query(
        `INSERT INTO ludy_finance.owner_tax_confirmation (
          org_id, legal_entity_id, period, ledger_fingerprint, brief_sha256, brief_snapshot, confirmed_by, risk_level
        ) VALUES ($1, $2, '2026-04', $3, $4, '{}'::jsonb, $5, 'R2')`,
        [orgId, entityA, 'b'.repeat(64), 'c'.repeat(64), owner],
      );
      await expect(client.query('COMMIT')).rejects.toThrow(/OWNER_TAX_CONFIRMATION_UNAUDITED/);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('enforces carry-forward resolve/retry RBAC and strict legal-entity & cross-org isolation', async () => {
    const lockMonth = '2026-04';
    const nextMonth = '2026-05';
    const bankLineId = randomUUID();
    await admin((a) =>
      a.query(
        `INSERT INTO ludy_finance.bank_line (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, dedupe_key)
         VALUES ($1, $2, $3, '1121', $4, 1, '2026-04-20', 'Unbooked transfer', '2500000', $5)`,
        [orgId, bankLineId, entityA, randomUUID(), `dedup-${bankLineId}`],
      ),
    );

    await rt.execute('finance.period.lock', { month: lockMonth, legalEntityId: entityA }, { actor: asUser(owner), orgId });

    const list = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    const bankItem = list.items.find((i) => i.itemKind === 'unlinked_bank_line' && i.sourceRef === bankLineId);
    expect(bankItem).toBeDefined();

    // Viewer & system actors cannot resolve or retry carry-forward
    await expect(
      rt.execute(
        'finance.carry_forward.resolve',
        { id: bankItem!.id, legalEntityId: entityA },
        { actor: asUser(viewer), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.carry_forward.resolve',
        { id: bankItem!.id, legalEntityId: entityA },
        { actor: { type: 'system', component: 'invariant-test' }, orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.carry_forward.retry',
        { fromMonth: lockMonth, legalEntityId: entityA },
        { actor: asUser(viewer), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.carry_forward.retry',
        { fromMonth: lockMonth, legalEntityId: entityA },
        { actor: { type: 'system', component: 'invariant-test' }, orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Strict legal-entity and cross-org isolation
    const entityBList = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityB },
      { actor: asUser(owner), orgId },
    );
    expect(entityBList.items).toHaveLength(0);

    const otherOrgList = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth },
      { actor: asUser(otherOwner), orgId: otherOrgId },
    );
    expect(otherOrgList.items).toHaveLength(0);
  });
});
