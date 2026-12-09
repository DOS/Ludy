// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16A (S16-1, #7406) PostgreSQL 17 DB integration, SubjectVault PII sealing, MFA reveal,
// 08/CK-TNCN commitment rules, 10-year VN retention guard, PDPL erasure, le_scope & org_purge tests.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_CONTRACTOR_COMMITMENT_CODE,
  HR_CONTRACTOR_ERASED_NAME,
  type HrContractorCommitmentResult,
  type HrContractorDetail,
  type HrContractorEraseResult,
  type HrContractorSummary,
  type HrContractorWriteResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  contentGeneration,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('HR Stage 16A contractor directory, SubjectVault PII, 08/CK-TNCN & PDPL erasure (#7406)', () => {
  const dbName = `ludy_test_hr16a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr16a',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr16a.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const member = await person('member', 'Nhan Vien');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 16A ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asUser> | ReturnType<typeof asMfa>,
    ) => rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });

    const query = <T>(
      userId: string,
      q: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asUser> | ReturnType<typeof asMfa>,
    ) => rt.query<T>(q, input, { actor: actorOverride ?? asUser(userId), orgId });

    return { orgId, owner, admin, member, viewer, exec, query };
  }

  beforeAll(async () => {
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'app_pw', ludy_worker: 'worker_pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'app_pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'worker_pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
      store,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end(), workerPool?.end()]);
    if (!ADMIN) return;
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('creates SubjectVault-sealed contractors, enforces MFA detail reveal, validates 08/CK-TNCN, enforces retention & PDPL erase, isolates le_scope, and purges cleanly', async () => {
    const o1 = await setupOrg();
    const o2 = await setupOrg();

    // 1. Create resident contractor with sealed CCCD, MST, and bank account.
    const created1 = await o1.exec<HrContractorWriteResult>(o1.admin, 'hr.contractor.create', {
      displayName: 'Le Thi Thanh Mai',
      residencyStatus: 'resident',
      serviceCategory: 'Thiet ke do hoa',
      email: 'mai.ctv@example.test',
      phone: '0901234567',
      bankCode: 'VCB',
      nationalId: '079092000001',
      taxCode: '8234567890',
      bankAccount: '0071001234567',
      notes: 'CTV thiet ke thuong hieu',
    });

    // Member and viewer cannot create, list, or read contractors.
    await expect(
      o1.exec(o1.member, 'hr.contractor.create', { displayName: 'Unauthorized CTV' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(o1.query(o1.member, 'hr.contractor.list', { status: 'active' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(o1.query(o1.viewer, 'hr.contractor.list', { status: 'active' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    // Verify sealed values stored as ludy:s1: ciphertext in DB and masked in list output.
    const rawDbRow = (
      await adminPool.query<{
        national_id_sealed: string | null;
        tax_code_sealed: string | null;
        bank_account_sealed: string | null;
        has_tax_code: boolean;
      }>(
        `SELECT national_id_sealed, tax_code_sealed, bank_account_sealed, has_tax_code
           FROM ludy_hr.contractor
          WHERE org_id = $1 AND id = $2`,
        [o1.orgId, created1.contractorId],
      )
    ).rows[0]!;
    expect(rawDbRow.national_id_sealed).toMatch(/^ludy:s1:/);
    expect(rawDbRow.tax_code_sealed).toMatch(/^ludy:s1:/);
    expect(rawDbRow.bank_account_sealed).toMatch(/^ludy:s1:/);
    expect(rawDbRow.national_id_sealed).not.toContain('079092000001');
    expect(rawDbRow.tax_code_sealed).not.toContain('8234567890');
    expect(rawDbRow.bank_account_sealed).not.toContain('0071001234567');
    expect(rawDbRow.has_tax_code).toBe(true);

    const listRes = await o1.query<HrContractorSummary[]>(o1.admin, 'hr.contractor.list', { status: 'active' });
    expect(listRes).toHaveLength(1);
    expect(listRes[0]).toMatchObject({
      id: created1.contractorId,
      displayName: 'Le Thi Thanh Mai',
      residencyStatus: 'resident',
      hasNationalId: true,
      hasTaxCode: true,
      hasBankAccount: true,
      bankAccountMasked: '****',
      activeCommitmentYears: [],
    });

    // Detail read requires fresh MFA (aal1 rejected with STEP_UP_REQUIRED; aal2 opens sealed fields).
    await expect(
      o1.query(o1.admin, 'hr.contractor.detail', { contractorId: created1.contractorId }),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });

    const detail1 = await o1.query<HrContractorDetail>(
      o1.admin,
      'hr.contractor.detail',
      { contractorId: created1.contractorId },
      asMfa(o1.admin),
    );
    expect(detail1.nationalId).toBe('079092000001');
    expect(detail1.taxCode).toBe('8234567890');
    expect(detail1.bankAccount).toBe('0071001234567');

    // Audit trail logs sealed creation without plaintext PII.
    const createAudit = (
      await adminPool.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'hr.contractor.create'
          ORDER BY occurred_at DESC LIMIT 1`,
        [o1.orgId],
      )
    ).rows[0]!;
    expect(JSON.stringify(createAudit.detail)).not.toContain('079092000001');
    expect(JSON.stringify(createAudit.detail)).not.toContain('8234567890');
    expect(JSON.stringify(createAudit.detail)).not.toContain('0071001234567');

    // 2. 08/CK-TNCN commitment rules:
    // - Non-resident contractor cannot sign 08/CK-TNCN.
    const nonRes = await o1.exec<HrContractorWriteResult>(o1.admin, 'hr.contractor.create', {
      displayName: 'John Freelancer',
      residencyStatus: 'non_resident',
      taxCode: '8000111222',
    });
    await expect(
      o1.exec(o1.admin, 'hr.contractor.commitment.save', {
        contractorId: nonRes.contractorId,
        taxYear: 2026,
        signedOn: '2026-01-10',
      }),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_COMMITMENT_RESIDENT_ONLY' });

    // - Resident contractor without MST cannot sign 08/CK-TNCN.
    const noMst = await o1.exec<HrContractorWriteResult>(o1.admin, 'hr.contractor.create', {
      displayName: 'Pham Van Khanh',
      residencyStatus: 'resident',
    });
    await expect(
      o1.exec(o1.admin, 'hr.contractor.commitment.save', {
        contractorId: noMst.contractorId,
        taxYear: 2026,
        signedOn: '2026-01-12',
      }),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_COMMITMENT_TAX_CODE_REQUIRED' });

    // - Valid resident with MST saves 08/CK-TNCN; saving again for same year revokes previous and creates new active one.
    const cmt1 = await o1.exec<HrContractorCommitmentResult>(o1.admin, 'hr.contractor.commitment.save', {
      contractorId: created1.contractorId,
      taxYear: 2026,
      signedOn: '2026-01-15',
      notes: 'Ban cam ket lan 1',
    });
    const cmt2 = await o1.exec<HrContractorCommitmentResult>(o1.admin, 'hr.contractor.commitment.save', {
      contractorId: created1.contractorId,
      taxYear: 2026,
      signedOn: '2026-02-01',
      notes: 'Ban cam ket thay the',
    });
    expect(cmt2.commitmentId).not.toBe(cmt1.commitmentId);

    const listAfterCmt = await o1.query<HrContractorSummary[]>(o1.admin, 'hr.contractor.list', {
      status: 'active',
      taxYear: 2026,
    });
    expect(listAfterCmt.map((r) => r.id)).toEqual([created1.contractorId]);
    expect(listAfterCmt[0]?.activeCommitmentYears).toEqual([2026]);

    // Revoke active commitment.
    await o1.exec(o1.admin, 'hr.contractor.commitment.revoke', {
      commitmentId: cmt2.commitmentId,
      notes: 'Thu hoi theo yeu cau CTV',
    });
    const detailAfterRevoke = await o1.query<HrContractorDetail>(
      o1.admin,
      'hr.contractor.detail',
      { contractorId: created1.contractorId },
      asMfa(o1.admin),
    );
    expect(detailAfterRevoke.activeCommitmentYears).toEqual([]);
    expect(detailAfterRevoke.commitments.filter((c) => c.status === 'revoked')).toHaveLength(2);
    expect(detailAfterRevoke.commitments[0]?.commitmentCode).toBe(HR_CONTRACTOR_COMMITMENT_CODE);

    // Update clears taxCode when set to null -> has_tax_code becomes false.
    await o1.exec(o1.admin, 'hr.contractor.update', {
      contractorId: noMst.contractorId,
      taxCode: '8555666777',
      bankAccount: '190012345678',
      bankCode: 'TCB',
    });
    await o1.exec(o1.admin, 'hr.contractor.commitment.save', {
      contractorId: noMst.contractorId,
      taxYear: 2026,
      signedOn: '2026-03-01',
    });

    // 3. Cross-tenant isolation, le_scope isolation, and SQL DELETE refusal (42501).
    const o2List = await o2.query<HrContractorSummary[]>(o2.owner, 'hr.contractor.list', { status: 'all' });
    expect(o2List).toHaveLength(0);
    await expect(
      o2.query(o2.owner, 'hr.contractor.detail', { contractorId: created1.contractorId }, asMfa(o2.owner)),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_NOT_FOUND' });

    const branchLeId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhanh Da Nang', 'branch', $2) RETURNING id`,
        [o1.orgId, o1.owner],
      )
    ).rows[0]!.id;
    const leClient = await adminPool.connect();
    try {
      await leClient.query('BEGIN');
      await leClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin',
          'le_scope', jsonb_build_array($3::text), 'flags', '[]'::jsonb
        ))`,
        [o1.orgId, o1.admin, branchLeId],
      );
      await leClient.query('SET LOCAL ROLE ludy_tenant');
      const scopedContractors = await leClient.query(
        `SELECT id FROM ludy_hr.contractor WHERE org_id = $1`,
        [o1.orgId],
      );
      const scopedCommitments = await leClient.query(
        `SELECT id FROM ludy_hr.contractor_commitment WHERE org_id = $1`,
        [o1.orgId],
      );
      expect(scopedContractors.rowCount).toBe(0);
      expect(scopedCommitments.rowCount).toBe(0);
      await leClient.query('ROLLBACK');
    } finally {
      leClient.release();
    }

    const appClient = await appPool.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, o1.owner, o1.orgId);
      await appClient.query('SAVEPOINT sp_del_contractor');
      await expect(
        appClient.query(`DELETE FROM ludy_hr.contractor WHERE org_id = $1 AND id = $2`, [
          o1.orgId,
          created1.contractorId,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
      await appClient.query('ROLLBACK TO SAVEPOINT sp_del_contractor');
      await appClient.query('SAVEPOINT sp_del_commitment');
      await expect(
        appClient.query(`DELETE FROM ludy_hr.contractor_commitment WHERE org_id = $1 AND contractor_id = $2`, [
          o1.orgId,
          created1.contractorId,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
      await appClient.query('ROLLBACK TO SAVEPOINT sp_del_commitment');
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }

    // 4. Retention guard (10 years from MAX(ended_on, latest contractor_payout.payout_date)) & PDPL erasure.
    // Cannot erase while active.
    await expect(
      o1.exec(o1.owner, 'hr.contractor.erase', { contractorId: created1.contractorId }, asMfa(o1.owner)),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_NOT_ENDED' });

    // End contractor today -> blocked by 10-year retention.
    await o1.exec(o1.admin, 'hr.contractor.end', {
      contractorId: created1.contractorId,
      endedOn: '2026-06-01',
    });
    // Ended contractor cannot clear sealed taxCode, bankAccount, or bankCode via API.
    for (const clearPatch of [{ taxCode: null }, { bankAccount: null }, { bankCode: null }]) {
      await expect(
        o1.exec(o1.admin, 'hr.contractor.update', { contractorId: created1.contractorId, ...clearPatch }),
      ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_ENDED' });
    }
    // Cannot erase as admin (owner only).
    await expect(
      o1.exec(o1.admin, 'hr.contractor.erase', { contractorId: created1.contractorId }, asMfa(o1.admin)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // Cannot erase before 10 years have elapsed.
    await expect(
      o1.exec(o1.owner, 'hr.contractor.erase', { contractorId: created1.contractorId }, asMfa(o1.owner)),
    ).rejects.toMatchObject({ code: 'HR_RETENTION_NOT_PASSED' });

    // Insert a contractor_payout row whose payout_date is NEWER than ended_on to prove retention waits on latest payout too!
    const payoutLeId = detail1.legalEntityId;
    await adminPool.query(
      `INSERT INTO ludy_hr.contractor_payout (
         org_id, legal_entity_id, contractor_id, payout_month, payout_date, description,
         cost_function, gross_amount, pit_rate, pit_amount, net_amount, exemption_commitment_id, notes
       ) VALUES (
         $1, $2, $3, '2026-07', '2026-07-15', 'Thiet ke bo nhan dien Q3',
         'sales', 5000000, 0.1, 500000, 4500000, $4, 'Ghi chu noi bo CTV can xoa'
       )`,
      [o1.orgId, payoutLeId, created1.contractorId, cmt2.commitmentId],
    );

    // Move ended_on past 10 years, while payout_date is still recent -> MUST still refuse via HR_RETENTION_NOT_PASSED!
    const prepClient = await adminPool.connect();
    try {
      await prepClient.query('BEGIN');
      await prepClient.query('SET LOCAL session_replication_role = replica');
      await prepClient.query(
        `UPDATE ludy_hr.contractor
            SET ended_on = '2010-01-01'
          WHERE org_id = $1 AND id = $2`,
        [o1.orgId, created1.contractorId],
      );
      await prepClient.query('COMMIT');
    } finally {
      prepClient.release();
    }
    await expect(
      o1.exec(o1.owner, 'hr.contractor.erase', { contractorId: created1.contractorId }, asMfa(o1.owner)),
    ).rejects.toMatchObject({ code: 'HR_RETENTION_NOT_PASSED' });

    // Also test DB trigger directly: trying to stamp erased_at while payout_date is within 10 years fails 23514.
    const triggerCheckClient = await adminPool.connect();
    try {
      await triggerCheckClient.query('BEGIN');
      await expect(
        triggerCheckClient.query(
          `UPDATE ludy_hr.contractor SET erased_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
          [o1.orgId, created1.contractorId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await triggerCheckClient.query('ROLLBACK');
    } finally {
      triggerCheckClient.release();
    }

    // Move payout_date past 10 years too -> PDPL erase succeeds, scrubs PII & notes, keeps accounting description & amounts, shreds SubjectVault key.
    const pastPayoutClient = await adminPool.connect();
    try {
      await pastPayoutClient.query('BEGIN');
      await pastPayoutClient.query('SET LOCAL session_replication_role = replica');
      await pastPayoutClient.query(
        `UPDATE ludy_hr.contractor_payout
            SET payout_month = '2010-02', payout_date = '2010-02-15'
          WHERE org_id = $1 AND contractor_id = $2`,
        [o1.orgId, created1.contractorId],
      );
      await pastPayoutClient.query('COMMIT');
    } finally {
      pastPayoutClient.release();
    }

    const erased = await o1.exec<HrContractorEraseResult>(
      o1.owner,
      'hr.contractor.erase',
      { contractorId: created1.contractorId },
      asMfa(o1.owner),
    );
    expect(erased).toMatchObject({
      contractorId: created1.contractorId,
      shreddedKeys: 1,
      payoutsScrubbed: 1,
      retentionEnded: '2020-02-15',
    });

    const afterEraseDetail = await o1.query<HrContractorDetail>(
      o1.owner,
      'hr.contractor.detail',
      { contractorId: created1.contractorId },
      asMfa(o1.owner),
    );
    expect(afterEraseDetail.displayName).toBe(HR_CONTRACTOR_ERASED_NAME);
    expect(afterEraseDetail.erased).toBe(true);
    expect(afterEraseDetail.email).toBeNull();
    expect(afterEraseDetail.phone).toBeNull();
    expect(afterEraseDetail.bankCode).toBeNull();
    expect(afterEraseDetail.nationalId).toBeNull();
    expect(afterEraseDetail.taxCode).toBeNull();
    expect(afterEraseDetail.bankAccount).toBeNull();
    expect(afterEraseDetail.notes).toBeNull();
    expect(afterEraseDetail.commitments.every((c) => c.notes === null && c.status === 'revoked')).toBe(true);

    // Payout row preserves accounting amounts and description, but scrubs notes.
    const payoutAfter = (
      await adminPool.query<{
        description: string;
        gross_amount: string;
        pit_amount: string;
        net_amount: string;
        notes: string | null;
      }>(
        `SELECT description, gross_amount::text, pit_amount::text, net_amount::text, notes
           FROM ludy_hr.contractor_payout
          WHERE org_id = $1 AND contractor_id = $2`,
        [o1.orgId, created1.contractorId],
      )
    ).rows[0]!;
    expect(payoutAfter).toEqual({
      description: 'Thiet ke bo nhan dien Q3',
      gross_amount: '5000000',
      pit_amount: '500000',
      net_amount: '4500000',
      notes: null,
    });

    // Updating an erased contractor is refused.
    await expect(
      o1.exec(o1.owner, 'hr.contractor.update', {
        contractorId: created1.contractorId,
        displayName: 'Restore Attempt',
      }),
    ).rejects.toMatchObject({ code: 'HR_CONTRACTOR_ERASED' });

    // 5. org_purge deletes contractor_payout -> contractor_commitment -> contractor cleanly in FK order.
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o1.orgId]);
      await pClient.query('COMMIT');
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o1.orgId,
          new Date(Date.now() - 40 * dayMs),
          o1.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } finally {
      pClient.release();
    }

    const purged = await purgeOrg(workerRt, 30, { ref: o1.orgId, reason: 'Stage 16A contractor purge' });
    expect(purged.kind).toBe('purged');
    if (purged.kind === 'purged') {
      expect(purged.result.counts.deleted['ludy_hr.contractor_payout']).toBe(1);
      expect(purged.result.counts.deleted['ludy_hr.contractor_commitment']).toBe(3);
      expect(purged.result.counts.deleted['ludy_hr.contractor']).toBe(3);
    }

    const leftoverContractors = await adminPool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_hr.contractor WHERE org_id = $1`,
      [o1.orgId],
    );
    expect(Number(leftoverContractors.rows[0]?.c)).toBe(0);
  }, 60_000);
});
