// SPDX-License-Identifier: AGPL-3.0-only
// DB & invariant tests for issue #8732 (BRIEF-1, Refs #8572):
// - 1-Page Owner Tax Confirmation Brief math (VAT, CIT, PIT 3335, FCT 33382, total positive tax payable,
//   and household CIT exemption);
// - Owner-only + user-only confirm gate, 409 TAX_BRIEF_STALE on stale ledgerFingerprint,
//   R2 confirm when hardBlockers === 0 and R3 fresh-MFA escalation when hardBlockers > 0;
// - Read-time auto-invalidation ('confirmed' -> 'invalidated', 'new_entries_posted') on late posting;
// - Append-only immutability on ludy_finance.owner_tax_confirmation (UPDATE/DELETE & unaudited INSERT refused);
// - Month-end open-item carry-forward snapshot inside finance.period.lock, list/resolve commands,
//   unlock dismissal + idempotent relock, and strict RLS / legal_entity isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { mintContextToken, Runtime } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeQueries,
  type CarryForwardListResult,
  type CarryForwardResolveResult,
  type OwnerTaxBriefConfirmResult,
  type OwnerTaxBriefPeriodResult,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('owner tax confirmation brief (R2/R3 auto-invalidation) and period carry-forward (#8732)', () => {
  const dbName = `ludy_test_owner_tax_brief_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let entityHousehold = '';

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
      email: `${name}-${randomUUID().slice(0, 8)}@owner-tax-brief.test`,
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

    owner = await person('owner', 'Chủ Doanh Nghiệp');
    adminUser = await person('admin', 'Kế Toán Trưởng');
    viewer = await person('viewer', 'Người Xem');
    otherOwner = await person('other', 'Other Org Owner');

    const org = await createOrg(rt, asUser(owner), 'Brief Co', randomUUID());
    orgId = org.orgId;
    const other = await createOrg(rt, asUser(otherOwner), 'Other Brief Co', randomUUID());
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
      entityHousehold = randomUUID();
      await a.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Hộ Kinh Doanh B', 'household', $3)`,
        [orgId, entityHousehold, owner],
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

  it('computes deterministic tax brief payable math and household CIT exemption', async () => {
    const period = '2026-03';
    // Post VAT 33311 (5,000,000), PIT 3335 (1,200,000), FCT 33382 (800,000), and CIT 3334 (2,000,000)
    await postEntry(entityA, '2026-03-10', 'Seed tax liabilities', [
      ['1121', '9000000', '0'],
      ['33311', '0', '5000000'],
      ['3335', '0', '1200000'],
      ['33382', '0', '800000'],
      ['3334', '0', '2000000'],
    ]);

    const brief = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(brief.period).toBe(period);
    expect(brief.entityKind).toBe('company');
    expect(brief.vat.payable).toBe('5000000');
    expect(brief.pit.payable).toBe('1200000');
    expect(brief.fct.payable).toBe('800000');
    expect(brief.cit.householdExempt).toBe(false);
    expect(brief.cit.payable).toBe('2000000');
    expect(brief.totalTaxPayable).toBe('9000000');
    expect(brief.ledgerFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(brief.briefSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(brief.confirmationStatus).toBe('unconfirmed');
    expect(brief.invalidatedReason).toBeNull();
    expect(brief.latestConfirmation).toBeNull();

    // Household entity is CIT-exempt
    const hhBrief = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityHousehold },
      { actor: asUser(owner), orgId },
    );
    expect(hhBrief.entityKind).toBe('household');
    expect(hhBrief.cit.householdExempt).toBe(true);
    expect(hhBrief.cit.payable).toBe('0');
  });

  it('enforces owner-only confirm, 409 TAX_BRIEF_STALE, R2 confirm, and auto-invalidation on late posting', async () => {
    // Use a clean month (no unbacked 33311 VAT ledger mismatch) so hardBlockers === 0 and R2 applies.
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
    expect(initial.risk.hardBlockers).toBe(0);
    expect(initial.risk.requiredRiskLevel).toBe('R2');

    // Non-owner roles and non-user actors refused
    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        { period, legalEntityId: entityA, ledgerFingerprint: initial.ledgerFingerprint },
        { actor: asUser(adminUser), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        { period, legalEntityId: entityA, ledgerFingerprint: initial.ledgerFingerprint },
        { actor: asUser(viewer), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        { period, legalEntityId: entityA, ledgerFingerprint: initial.ledgerFingerprint },
        { actor: { type: 'system', component: 'test' }, orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Stale fingerprint refused with 409 TAX_BRIEF_STALE
    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        { period, legalEntityId: entityA, ledgerFingerprint: '0'.repeat(64) },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'TAX_BRIEF_STALE', status: 409 });

    // Owner confirms at R2 with aal1 (no hardBlockers)
    const confirmed = await rt.execute<OwnerTaxBriefConfirmResult>(
      'finance.tax_brief.confirm',
      { period, legalEntityId: entityA, ledgerFingerprint: initial.ledgerFingerprint },
      { actor: asUser(owner), orgId },
    );
    expect(confirmed.riskLevel).toBe('R2');
    expect(confirmed.confirmationStatus).toBe('confirmed');
    expect(confirmed.ledgerFingerprint).toBe(initial.ledgerFingerprint);

    // Read-time status is now 'confirmed'
    const afterConfirm = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityA },
      { actor: asUser(viewer), orgId },
    );
    expect(afterConfirm.confirmationStatus).toBe('confirmed');
    expect(afterConfirm.invalidatedReason).toBeNull();
    expect(afterConfirm.latestConfirmation?.confirmedByName).toBe('Chủ Doanh Nghiệp');

    // Late posting in the same period changes ledgerFingerprint -> auto-invalidates confirmation
    await postEntry(entityA, '2026-02-25', 'Late PIT accrual', [
      ['6421', '500000', '0'],
      ['3335', '0', '500000'],
    ]);

    const invalidated = await rt.query<OwnerTaxBriefPeriodResult>(
      'finance.tax_brief.period',
      { period, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(invalidated.ledgerFingerprint).not.toBe(initial.ledgerFingerprint);
    expect(invalidated.confirmationStatus).toBe('invalidated');
    expect(invalidated.invalidatedReason).toBe('new_entries_posted');
    expect(invalidated.pit.payable).toBe('1700000');
  });

  it('escalates confirm to R3 fresh MFA when hardBlockers > 0 and enforces append-only immutability', async () => {
    const period = '2026-04';
    // Negative cash balance on 1111 produces a high/hardBlocker finding in tax_risk_audit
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

    // Owner without fresh MFA is refused 403 STEP_UP_REQUIRED
    await expect(
      rt.execute(
        'finance.tax_brief.confirm',
        { period, legalEntityId: entityA, ledgerFingerprint: brief.ledgerFingerprint },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    // Owner with fresh MFA (aal2) succeeds at R3
    const confirmed = await rt.execute<OwnerTaxBriefConfirmResult>(
      'finance.tax_brief.confirm',
      { period, legalEntityId: entityA, ledgerFingerprint: brief.ledgerFingerprint },
      { actor: asFreshMfaUser(owner), orgId },
    );
    expect(confirmed.riskLevel).toBe('R3');

    // Append-only immutability & unaudited insert refusal under ludy_app
    const token = mintContextToken(
      process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '',
      { userId: owner, orgId, sessionId: null, aal: 'aal1', mfaAt: null },
    );
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgId, token]);

      await expect(
        client.query(`UPDATE ludy_finance.owner_tax_confirmation SET risk_level = 'R2' WHERE org_id = $1 AND id = $2`, [
          orgId,
          confirmed.id,
        ]),
      ).rejects.toThrow();

      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgId, token]);

      await expect(
        client.query(`DELETE FROM ludy_finance.owner_tax_confirmation WHERE org_id = $1 AND id = $2`, [orgId, confirmed.id]),
      ).rejects.toThrow();

      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgId, token]);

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

  it('snapshots open items on period lock, supports list/resolve, dismisses on unlock, and isolates by org/entity', async () => {
    const lockMonth = '2026-04';
    const nextMonth = '2026-05';

    // Seed an unbooked bank line in 2026-04 for entityA
    const bankLineId = randomUUID();
    await admin((a) =>
      a.query(
        `INSERT INTO ludy_finance.bank_line (org_id, id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, dedupe_key)
         VALUES ($1, $2, $3, '1121', $4, 1, '2026-04-20', 'Unbooked transfer', '2500000', $5)`,
        [orgId, bankLineId, entityA, randomUUID(), `dedup-${bankLineId}`],
      ),
    );

    // Lock 2026-04 -> snapshots unresolved finding (negative cash) + unbooked bank line into 2026-05
    await rt.execute('finance.period.lock', { month: lockMonth, legalEntityId: entityA }, { actor: asUser(owner), orgId });

    const list = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA },
      { actor: asUser(viewer), orgId },
    );
    expect(list.counts.open).toBeGreaterThanOrEqual(2);
    expect(list.items.some((i) => i.itemKind === 'unresolved_finding')).toBe(true);
    const bankItem = list.items.find((i) => i.itemKind === 'unlinked_bank_line' && i.sourceRef === bankLineId);
    expect(bankItem).toBeDefined();
    expect(bankItem?.fromMonth).toBe(lockMonth);
    expect(bankItem?.toMonth).toBe(nextMonth);
    expect(bankItem?.status).toBe('open');

    // Viewer cannot resolve; admin can resolve
    await expect(
      rt.execute(
        'finance.carry_forward.resolve',
        { id: bankItem!.id, legalEntityId: entityA },
        { actor: asUser(viewer), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const resolved = await rt.execute<CarryForwardResolveResult>(
      'finance.carry_forward.resolve',
      { id: bankItem!.id, legalEntityId: entityA, status: 'resolved' },
      { actor: asUser(adminUser), orgId },
    );
    expect(resolved.status).toBe('resolved');

    // Resolving again returns 409 CARRY_FORWARD_ALREADY_CLOSED
    await expect(
      rt.execute(
        'finance.carry_forward.resolve',
        { id: bankItem!.id, legalEntityId: entityA, status: 'dismissed' },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'CARRY_FORWARD_ALREADY_CLOSED', status: 409 });

    // Unlock 2026-04 -> dismisses still-open carry-forward rows from 2026-04, preserving the resolved row
    await rt.execute(
      'finance.period.unlock',
      { month: lockMonth, legalEntityId: entityA, reason: 'Reopen to fix cash voucher' },
      { actor: asFreshMfaUser(owner), orgId },
    );

    const afterUnlock = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(afterUnlock.counts.open).toBe(0);
    expect(afterUnlock.counts.resolved).toBe(1);
    expect(afterUnlock.counts.dismissed).toBeGreaterThanOrEqual(1);

    // Relocking 2026-04 re-opens still-unresolved findings idempotently without re-opening the resolved bank line
    await rt.execute('finance.period.lock', { month: lockMonth, legalEntityId: entityA }, { actor: asUser(owner), orgId });

    const afterRelock = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityA },
      { actor: asUser(owner), orgId },
    );
    expect(afterRelock.counts.resolved).toBe(1);
    expect(afterRelock.counts.open).toBeGreaterThanOrEqual(1);

    // Entity & cross-org isolation
    const hhList = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth, legalEntityId: entityHousehold },
      { actor: asUser(owner), orgId },
    );
    expect(hhList.items).toHaveLength(0);

    const otherOrgList = await rt.query<CarryForwardListResult>(
      'finance.carry_forward.list',
      { toMonth: nextMonth },
      { actor: asUser(otherOwner), orgId: otherOrgId },
    );
    expect(otherOrgList.items).toHaveLength(0);
  });
});
