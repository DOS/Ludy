// SPDX-License-Identifier: AGPL-3.0-only
// DB & invariant tests for issue #8645 (RISK-2, Refs #8572):
// - append-only immutability (UPDATE/DELETE refused, unaudited INSERT refused at commit);
// - user-only guard (agent/system actors refused 403, viewer role refused 403, member/owner allowed);
// - monotonic versioning v1 -> v2 with supersedes_id and recordedByName timeline via member_profiles;
// - metadata-only audit detail (free-text explanation never written to audit_event.detail);
// - deterministic read-time auto-reopen when ledger changes (previousSnapshot vs currentSnapshot)
//   without suppressing hardBlocker or inflating raw Tax Risk Score;
// - optional attachmentFileId org/entity access gate;
// - strict RLS & legal_entity isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomUUID } from 'node:crypto';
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
  type TaxRiskAuditReport,
  type TaxRiskExplanationHistoryResult,
  type TaxRiskExplanationRecordResult,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('tax risk explanation append-only versioning, auto-reopen, and RLS (#8645)', () => {
  const dbName = `ludy_test_tax_risk_expl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let orgId = '';
  let otherOrgId = '';
  let owner = '';
  let member = '';
  let viewer = '';
  let otherOwner = '';
  let entityA = '';
  let entityB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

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
      email: `${name}-${randomUUID().slice(0, 8)}@tax-risk-expl.test`,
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

  async function seedFile(targetOrg: string, uploaderId: string, uploadEntityId: string | null): Promise<string> {
    const fileId = randomUUID();
    const content = Buffer.from(`%PDF-1.4\n%tax-risk-explanation-evidence-${fileId}\n`, 'utf8');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const storageKey = `org/${targetOrg}/${sha256}`;
    const generation = `content:${sha256}`;
    await admin((a) =>
      a.query(
        `INSERT INTO ludy_kernel.file (org_id, id, storage_key, generation, sha256, filename, size_bytes, content_type, source, created_by, upload_entity_id)
         VALUES ($1, $2, $3, $4, $5, 'evidence.pdf', $6, 'application/pdf', 'upload', $7, $8)`,
        [targetOrg, fileId, storageKey, generation, sha256, content.length, uploaderId, uploadEntityId],
      ),
    );
    return fileId;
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

    owner = await person('owner', 'Nguyen Van A');
    member = await person('member', 'Tran Thi B');
    viewer = await person('viewer', 'Le Van C');
    otherOwner = await person('other', 'Pham Thi D');

    const org = await createOrg(rt, asUser(owner), 'Tax Risk Explanation Org', randomUUID());
    orgId = org.orgId;

    const otherOrg = await createOrg(rt, asUser(otherOwner), 'Other Org', randomUUID());
    otherOrgId = otherOrg.orgId;

    entityB = randomUUID();
    await admin(async (a) => {
      entityA = (
        await a.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
          [orgId],
        )
      ).rows[0]?.id as string;
      await a.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgId, member, viewer],
      );
      await a.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Branch B', 'company', $3)`,
        [orgId, entityB, owner],
      );
    });

    // Seed two real findings on entityA for 2026-11:
    // 1. Pair 4 hardBlocker: payroll_334_debit_overpayment (Dr 334 / Cr 112 20,000,000)
    // 2. Pair 7: cit_tt96_tk811_penalties (Dr 811 / Cr 112 15,000,000 with penalty keyword)
    await postEntry(entityA, '2026-11-10', 'Thanh toan luong tam ung du', [
      ['334', '20000000', '0'],
      ['112', '0', '20000000'],
    ]);
    await postEntry(entityA, '2026-11-15', 'Nộp tiền phạt chậm nộp thuế', [
      ['811', '15000000', '0'],
      ['112', '0', '15000000'],
    ]);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  }, 30_000);

  it('enforces user-only and role guards, records v1 -> v2 with metadata-only audit, and preserves score & hardBlocker', async () => {
    const period = '2026-11';
    const initial = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: period, legalEntityId: entityA },
      { orgId, actor: asUser(owner) },
    );

    const tk811 = initial.findings.find((f) => f.code === 'cit_tt96_tk811_penalties');
    const payrollHardBlocker = initial.findings.find((f) => f.code === 'payroll_334_debit_overpayment');
    expect(tk811).toBeDefined();
    expect(payrollHardBlocker).toBeDefined();
    expect(payrollHardBlocker?.hardBlocker).toBe(true);
    expect(tk811?.explanationState).toBe('unexplained');
    expect(initial.explainedCount).toBe(0);
    expect(initial.reopenedCount).toBe(0);

    const tk811Key = tk811?.findingKey as string;
    const payrollKey = payrollHardBlocker?.findingKey as string;

    // 1. Agent actor refused 403.
    await expect(
      rt.execute(
        'finance.tax_risk_explanation.record',
        { period, legalEntityId: entityA, findingKey: tk811Key, disposition: 'explained', explanation: 'Agent attempt' },
        { orgId, actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() } },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 2. System actor refused 403.
    await expect(
      rt.execute(
        'finance.tax_risk_explanation.record',
        { period, legalEntityId: entityA, findingKey: tk811Key, disposition: 'explained', explanation: 'System attempt' },
        { orgId, actor: { type: 'system', component: 'worker' } },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 3. Viewer role refused 403.
    await expect(
      rt.execute(
        'finance.tax_risk_explanation.record',
        { period, legalEntityId: entityA, findingKey: tk811Key, disposition: 'explained', explanation: 'Viewer attempt' },
        { orgId, actor: asUser(viewer) },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 4. Non-existent findingKey returns 404.
    await expect(
      rt.execute(
        'finance.tax_risk_explanation.record',
        { period, legalEntityId: entityA, findingKey: 'invoices_vat:non_existent_code', disposition: 'explained', explanation: 'Ghost finding' },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // 5. Cross-org attachment file rejected with 404; valid org file accepted.
    const otherOrgFileId = await seedFile(otherOrgId, otherOwner, null);
    await expect(
      rt.execute(
        'finance.tax_risk_explanation.record',
        {
          period,
          legalEntityId: entityA,
          findingKey: tk811Key,
          disposition: 'explained',
          explanation: 'With cross-org file',
          attachmentFileId: otherOrgFileId,
        },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({ status: 404 });

    const validFileId = await seedFile(orgId, owner, entityA);
    const secretFreeText = 'Giai trinh bi mat so 1 - da loai khoi chi phi duoc tru khi quyet toan TNDN';
    const v1 = await rt.execute<TaxRiskExplanationRecordResult>(
      'finance.tax_risk_explanation.record',
      {
        period,
        legalEntityId: entityA,
        findingKey: tk811Key,
        disposition: 'explained',
        explanation: secretFreeText,
        attachmentFileId: validFileId,
      },
      { orgId, actor: asUser(owner) },
    );

    expect(v1.version).toBe(1);
    expect(v1.supersedesId).toBeNull();
    expect(v1.findingCode).toBe('cit_tt96_tk811_penalties');
    expect(v1.evidenceFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(v1.evidenceSnapshot.amount).toBe('15000000');
    expect(v1.attachmentFileId).toBe(validFileId);

    // Audit detail must contain metadata ONLY (no free-text explanation).
    const auditRows = await admin((a) =>
      a.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'finance.tax_risk_explanation.record'
         ORDER BY occurred_at DESC LIMIT 1`,
        [orgId],
      ),
    );
    expect(auditRows.rows).toHaveLength(1);
    expect(JSON.stringify(auditRows.rows[0]?.detail)).not.toContain(secretFreeText);
    expect(auditRows.rows[0]?.detail['finding_key']).toBe(tk811Key);
    expect(auditRows.rows[0]?.detail['version']).toBe(1);

    // 6. Member records v2 superseding v1; also explain the hardBlocker finding to prove score/hardBlocker stay unchanged.
    const v2 = await rt.execute<TaxRiskExplanationRecordResult>(
      'finance.tax_risk_explanation.record',
      {
        period,
        legalEntityId: entityA,
        findingKey: tk811Key,
        disposition: 'remediation_planned',
        explanation: 'Cap nhat v2: da bo sung chung tu doi chieu',
      },
      { orgId, actor: asUser(member) },
    );
    expect(v2.version).toBe(2);
    expect(v2.supersedesId).toBe(v1.id);

    await rt.execute<TaxRiskExplanationRecordResult>(
      'finance.tax_risk_explanation.record',
      {
        period,
        legalEntityId: entityA,
        findingKey: payrollKey,
        disposition: 'accepted_risk',
        explanation: 'Tam ung luong cho ky sau, se khau tru vao thang 12',
      },
      { orgId, actor: asUser(owner) },
    );

    // Re-read period audit: both findings are explained, yet score, riskBand, counts, and hardBlocker are unchanged!
    const afterExplain = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: period, legalEntityId: entityA },
      { orgId, actor: asUser(viewer) },
    );
    expect(afterExplain.score).toBe(initial.score);
    expect(afterExplain.riskBand).toBe(initial.riskBand);
    expect(afterExplain.counts).toEqual(initial.counts);
    expect(afterExplain.explainedCount).toBe(2);
    expect(afterExplain.reopenedCount).toBe(0);
    const explainedHardBlocker = afterExplain.findings.find((f) => f.code === 'payroll_334_debit_overpayment');
    expect(explainedHardBlocker?.hardBlocker).toBe(true);
    expect(explainedHardBlocker?.explanationState).toBe('explained');

    // History timeline returns v1..v2 in ascending version order with recordedByName.
    const history = await rt.query<TaxRiskExplanationHistoryResult>(
      'finance.tax_risk_explanation.history',
      { period, legalEntityId: entityA, findingKey: tk811Key },
      { orgId, actor: asUser(viewer) },
    );
    expect(history.items.map((i) => ({ version: i.version, supersedesId: i.supersedesId, recordedByName: i.recordedByName }))).toEqual([
      { version: 1, supersedesId: null, recordedByName: 'Nguyen Van A' },
      { version: 2, supersedesId: v1.id, recordedByName: 'Tran Thi B' },
    ]);
  });

  it('auto-reopens deterministically when ledger evidence changes and blocks UPDATE/DELETE/unaudited INSERT', async () => {
    const period = '2026-11';
    const tk811Key = 'cit_deductibility_provisional:cit_tt96_tk811_penalties';

    // 1. Append-only immutability: UPDATE and DELETE as ludy_tenant fail.
    const existing = await admin((a) =>
      a.query<{ id: string }>(`SELECT id FROM ludy_finance.tax_risk_explanation WHERE org_id = $1 AND finding_key = $2 ORDER BY version DESC LIMIT 1`, [
        orgId,
        tk811Key,
      ]),
    );
    const latestId = existing.rows[0]?.id as string;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ludy_tenant`);
      await client.query(`SELECT set_config('ludy.org_id', $1, true)`, [orgId]);
      await client.query(`SELECT set_config('ludy.actor_type', 'user', true)`);
      await client.query(`SELECT set_config('ludy.user_id', $1, true)`, [owner]);
      await client.query(`SELECT set_config('ludy.le_scope', '*', true)`);
      await expect(
        client.query(`UPDATE ludy_finance.tax_risk_explanation SET explanation = 'tampered' WHERE org_id = $1 AND id = $2`, [orgId, latestId]),
      ).rejects.toThrow();
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ludy_tenant`);
      await client.query(`SELECT set_config('ludy.org_id', $1, true)`, [orgId]);
      await client.query(`SELECT set_config('ludy.actor_type', 'user', true)`);
      await client.query(`SELECT set_config('ludy.user_id', $1, true)`, [owner]);
      await client.query(`SELECT set_config('ludy.le_scope', '*', true)`);
      await expect(
        client.query(`DELETE FROM ludy_finance.tax_risk_explanation WHERE org_id = $1 AND id = $2`, [orgId, latestId]),
      ).rejects.toThrow();
      await client.query('ROLLBACK');

      // Direct INSERT without matching audit_event fails at COMMIT (deferred audit trigger).
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ludy_tenant`);
      await client.query(`SELECT set_config('ludy.org_id', $1, true)`, [orgId]);
      await client.query(`SELECT set_config('ludy.actor_type', 'user', true)`);
      await client.query(`SELECT set_config('ludy.user_id', $1, true)`, [owner]);
      await client.query(`SELECT set_config('ludy.le_scope', '*', true)`);
      await client.query(
        `INSERT INTO ludy_finance.tax_risk_explanation (
           org_id, legal_entity_id, period, finding_key, finding_code, version, supersedes_id,
           disposition, evidence_fingerprint, evidence_snapshot, explanation, recorded_by
         ) VALUES ($1, $2, '2026-10', 'invoices_vat:portal_list_not_uploaded', 'portal_list_not_uploaded', 1, NULL,
           'explained', $3, '{}'::jsonb, 'Unaudited insert', $4)`,
        [orgId, entityA, 'a'.repeat(64), owner],
      );
      await expect(client.query('COMMIT')).rejects.toThrow(/TAX_RISK_EXPLANATION_UNAUDITED/);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    // 2. Post an additional TK 811 penalty entry -> count 1 -> 2, amount 15M -> 20M -> deterministic auto-reopen!
    await postEntry(entityA, '2026-11-25', 'Truy thu thuế bổ sung', [
      ['811', '5000000', '0'],
      ['112', '0', '5000000'],
    ]);

    const reopenedReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: period, legalEntityId: entityA },
      { orgId, actor: asUser(owner) },
    );
    const tk811Reopened = reopenedReport.findings.find((f) => f.code === 'cit_tt96_tk811_penalties');
    expect(tk811Reopened?.explanationState).toBe('reopened');
    expect(tk811Reopened?.latestVersion).toBe(2);
    expect(tk811Reopened?.previousSnapshot?.amount).toBe('15000000');
    expect(tk811Reopened?.previousSnapshot?.count).toBe(1);
    expect(tk811Reopened?.currentSnapshot?.amount).toBe('20000000');
    expect(tk811Reopened?.currentSnapshot?.count).toBe(2);
    expect(reopenedReport.reopenedCount).toBe(1);
    expect(reopenedReport.explainedCount).toBe(1);

    // 3. Re-explaining creates v3 superseding v2 and returns state to 'explained'.
    const v3 = await rt.execute<TaxRiskExplanationRecordResult>(
      'finance.tax_risk_explanation.record',
      {
        period,
        legalEntityId: entityA,
        findingKey: tk811Key,
        disposition: 'explained',
        explanation: 'Da bo sung khoan truy thu 5 trieu vao bang dieu chinh B4',
      },
      { orgId, actor: asUser(owner) },
    );
    expect(v3.version).toBe(3);
    expect(v3.supersedesId).toBe(latestId);
    expect(v3.evidenceSnapshot.amount).toBe('20000000');

    const reExplainedReport = await rt.query<TaxRiskAuditReport>(
      'finance.tax_risk_audit.period',
      { month: period, legalEntityId: entityA },
      { orgId, actor: asUser(owner) },
    );
    expect(reExplainedReport.findings.find((f) => f.code === 'cit_tt96_tk811_penalties')?.explanationState).toBe('explained');
    expect(reExplainedReport.reopenedCount).toBe(0);
    expect(reExplainedReport.explainedCount).toBe(2);

    // 4. Legal entity and cross-org RLS isolation.
    const branchHistory = await rt.query<TaxRiskExplanationHistoryResult>(
      'finance.tax_risk_explanation.history',
      { period, legalEntityId: entityB, findingKey: tk811Key },
      { orgId, actor: asUser(owner) },
    );
    expect(branchHistory.items).toEqual([]);

    const otherOrgHistory = await rt.query<TaxRiskExplanationHistoryResult>(
      'finance.tax_risk_explanation.history',
      { period, findingKey: tk811Key },
      { orgId: otherOrgId, actor: asUser(otherOwner) },
    );
    expect(otherOrgHistory.items).toEqual([]);
  });
});
