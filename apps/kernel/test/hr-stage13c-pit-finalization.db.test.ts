// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13C PostgreSQL 17 DB integration tests (#6742 S13-3):
// 1. Annual PIT finalization checklist sync & deterministic eligibility classification (eligible, mid-year, ended, flat-tax, unverified).
// 2. Employee self-attestation (hr.self.pit_authorization.submit) + strict SQL write_guard & RLS blocking member forgery of authorized/03/TNCN/envelope.
// 3. Deterministic 08/UQ-QTT-TNCN PDF (%PDF-1.7) + Ludy Sign handoff (sourceKind: 'hr_contract', attach_envelope, sync_sign) + manual confirmation fallback when sign is off.
// 4. Atomic sync of payroll_employee.finalization_authorized_years so 05/QTT-TNCN and 03/TNCN declarations stay consistent.
// 5. Ly coworker (hr.pit_finalization_summary) via withAiScope + AI-off fallback + zero VND/MST/CCCD leaks, le_scope, PDPL erasure, delete_guard, and org_purge.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { metered, summarizePitFinalization } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrEmployee,
  HrPitAuthorizationPdfResult,
  HrPitFinalizationActionResult,
  HrPitFinalizationListResult,
  HrPitFinalizationSummaryResult,
  HrPitFinalizationSyncResult,
  HrPitFinalizationSyncSignResult,
  HrSelfPitAuthorizationState,
  HrSelfPitAuthorizationSubmitResult,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  contentGeneration,
  fileKey,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrPitFinalizationAiSource } from '@ludy/mod-hr';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  hrPitFinalizationAi,
  summarizeHrPitFinalizationWithLy,
  type HrPitFinalizationPorts,
} from '../src/hr-pit-finalization-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
  };
});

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

suite('HR Stage 13C PIT finalization checklist & 08/UQ-QTT-TNCN (#6742 S13-3)', () => {
  const dbName = `ludy_test_hr13c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function setupOrg(enableSign = true) {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr13c',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr13c.test`,
        name,
      });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const staffA = await person('staffa', 'Nguyễn Thị Minh Ánh');
    const staffB = await person('staffb', 'Trần Văn Bình');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 13C ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, admin, staffA, staffB, viewer],
    );
    if (!enableSign) {
      await rt.execute(
        'kernel.org.set_app',
        { module: 'sign', enabled: false },
        { actor: asMfa(owner), orgId },
      );
    }

    const exec = <T>(
      userId: string,
      command: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asMfa> | ReturnType<typeof asUser>,
    ) => rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });
    const query = <T>(
      userId: string,
      q: string,
      input: unknown,
      actorOverride?: ReturnType<typeof asMfa> | ReturnType<typeof asUser>,
    ) => rt.query<T>(q, input, { actor: actorOverride ?? asUser(userId), orgId });

    return { orgId, owner, admin, staffA, staffB, viewer, exec, query };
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
      commands: [...kernelCommands, ...hrCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...signQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  });

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end(), workerPool?.end()]);
    if (!ADMIN) return;
    const rootPool = new pg.Pool({ connectionString: ADMIN });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('runs the full Stage 13C flow: sync, member attestation, write_guard, 08/UQ PDF, Ludy Sign + off fallback, finalization_authorized_years sync, Ly AI, PDPL erase, and org_purge', async () => {
    const o = await setupOrg(true);
    const o2 = await setupOrg(false);

    // 1. Hire 3 employees: full-year active (staffA), mid-year hire (staffB), and ended employee.
    const { employeeId: empA } = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyễn Thị Minh Ánh',
      taxCode: '8123456789',
      identityNumber: '079095001234',
      employment: {
        effectiveFrom: '2025-11-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '22000000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empA, userId: o.staffA });

    const { employeeId: empB } = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Trần Văn Bình',
      taxCode: '8999999999',
      employment: {
        effectiveFrom: '2026-06-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '15000000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empB, userId: o.staffB });

    const { employeeId: empEnded } = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Lê Văn Cũ',
      employment: {
        effectiveFrom: '2025-01-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '18000000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empEnded, endedOn: '2026-09-30' });

    // 2. Owner syncs checklist for 2026 -> empA is unverified (continuous_12m=true), empB is ineligible_mid_year, empEnded is ineligible_ended.
    const synced = await o.exec<HrPitFinalizationSyncResult>(o.owner, 'hr.declarations.pit_finalization.sync', {
      taxYear: 2026,
    });
    expect(synced).toMatchObject({ taxYear: 2026, createdCount: 3, totalCount: 3 });

    const initialList = await o.query<HrPitFinalizationListResult>(o.owner, 'hr.declarations.pit_finalization.list', {
      taxYear: 2026,
    });
    expect(initialList.signEnabled).toBe(true);
    const itemA = initialList.items.find((i) => i.employeeId === empA)!;
    const itemB = initialList.items.find((i) => i.employeeId === empB)!;
    const itemEnded = initialList.items.find((i) => i.employeeId === empEnded)!;
    expect(itemA).toMatchObject({ eligibilityStatus: 'unverified', continuous12m: true, authorizationStatus: 'not_requested' });
    expect(itemB).toMatchObject({ eligibilityStatus: 'ineligible_mid_year', continuous12m: false, authorizationStatus: 'not_applicable' });
    expect(itemEnded).toMatchObject({ eligibilityStatus: 'ineligible_ended', continuous12m: false, authorizationStatus: 'not_applicable' });

    // Viewer & non-admin blocked from admin checklist list & sync.
    await expect(
      o.query(o.viewer, 'hr.declarations.pit_finalization.list', { taxYear: 2026 }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.staffA, 'hr.declarations.pit_finalization.sync', { taxYear: 2026 }),
    ).rejects.toMatchObject({ status: 403 });

    // 3. Employee self-attestation via hr.self.pit_authorization.submit + strict SQL write_guard blocking forgery.
    const selfStateBefore = await o.query<HrSelfPitAuthorizationState>(o.staffA, 'hr.self.pit_authorization.get', {
      taxYear: 2026,
    });
    expect(selfStateBefore.item?.id).toBe(itemA.id);

    const selfSubmitted = await o.exec<HrSelfPitAuthorizationSubmitResult>(o.staffA, 'hr.self.pit_authorization.submit', {
      taxYear: 2026,
      singleIncomeAttested: true,
      employeeNote: 'Chỉ có thu nhập tại công ty trong năm 2026',
    });
    expect(selfSubmitted).toMatchObject({
      itemId: itemA.id,
      employeeId: empA,
      taxYear: 2026,
      singleIncomeAttested: true,
      authorizationStatus: 'pending_employee',
    });

    // SQL write_guard & RLS must block member from forging authorized / certificate_03_issued / sign_envelope_id.
    const forgeClient = await adminPool.connect();
    try {
      await forgeClient.query('BEGIN');
      await forgeClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'member', 'le_scope', jsonb_build_array('*'), 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.staffA],
      );
      await forgeClient.query('SET LOCAL ROLE ludy_tenant');
      await expect(
        forgeClient.query(
          `UPDATE ludy_hr.pit_finalization_item
              SET authorization_status = 'authorized', certificate_03_issued = true
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, itemA.id],
        ),
      ).rejects.toBeTruthy();
      await forgeClient.query('ROLLBACK');
    } finally {
      forgeClient.release();
    }

    // Re-sync transitions itemA to 'eligible' now that single_income_attested = true.
    await o.exec<HrPitFinalizationSyncResult>(o.owner, 'hr.declarations.pit_finalization.sync', { taxYear: 2026 });
    const afterAttestList = await o.query<HrPitFinalizationListResult>(o.owner, 'hr.declarations.pit_finalization.list', {
      taxYear: 2026,
    });
    expect(afterAttestList.items.find((i) => i.id === itemA.id)?.eligibilityStatus).toBe('eligible');

    // 4. Deterministic 08/UQ-QTT-TNCN PDF (%PDF-1.7) + cross-employee read hidden by RLS (404 fail-closed).
    await expect(
      o.query(o.staffB, 'hr.declarations.pit_authorization.pdf', { itemId: itemA.id }),
    ).rejects.toMatchObject({ status: 404 });

    const selfPdf = await o.query<HrPitAuthorizationPdfResult>(o.staffA, 'hr.declarations.pit_authorization.pdf', {
      itemId: itemA.id,
      includeSignTags: false,
    });
    const selfPdfBytes = Buffer.from(selfPdf.pdfBase64, 'base64');
    expect(selfPdfBytes.subarray(0, 8).toString('latin1')).toBe('%PDF-1.7');

    const signPdf = await o.query<HrPitAuthorizationPdfResult>(o.owner, 'hr.declarations.pit_authorization.pdf', {
      itemId: itemA.id,
      includeSignTags: true,
    });
    const signPdfBytes = Buffer.from(signPdf.pdfBase64, 'base64');
    expect(signPdfBytes.equals(selfPdfBytes)).toBe(false);

    // 5. Ludy Sign handoff (sourceKind: 'hr_contract', attach_envelope, envelope completion, sync_sign -> atomic sync to finalization_authorized_years).
    const storageKey = fileKey(o.orgId, signPdf.sha256);
    const generation = await store.put(storageKey, new Uint8Array(signPdfBytes));
    const { fileId } = await o.exec<{ fileId: string }>(o.owner, 'kernel.file.ingest', {
      filename: signPdf.filename,
      contentType: 'application/pdf',
      sizeBytes: signPdfBytes.byteLength,
      sha256: signPdf.sha256,
      storageKey,
      generation,
      source: 'sign_document',
    });
    const env = await o.exec<{ envelopeId: string }>(o.owner, 'sign.envelope.create', {
      title: signPdf.title,
      sourceKind: 'hr_contract',
      sourceId: itemA.id,
      sourceFileId: fileId,
      routingMode: 'sequential',
    });
    const attached = await o.exec<HrPitFinalizationActionResult>(o.owner, 'hr.declarations.pit_authorization.attach_envelope', {
      itemId: itemA.id,
      signEnvelopeId: env.envelopeId,
      pdfFileId: fileId,
    });
    expect(attached).toMatchObject({
      itemId: itemA.id,
      authorizationStatus: 'pending_sign',
      signEnvelopeId: env.envelopeId,
      signedPdfFileId: fileId,
    });

    // Once pending_sign, member cannot overwrite attestation via submit.
    await expect(
      o.exec(o.staffA, 'hr.self.pit_authorization.submit', { taxYear: 2026, singleIncomeAttested: false }),
    ).rejects.toMatchObject({ status: 409 });

    // Mark envelope completed (simulating completed Ludy Sign workflow) and run sync_sign.
    const envComplete = await adminPool.connect();
    try {
      await envComplete.query('BEGIN');
      await envComplete.query('SET LOCAL session_replication_role = replica');
      await envComplete.query(
        `UPDATE ludy_sign.envelope
            SET status = 'completed', sealed_file_id = $2
          WHERE org_id = $1 AND id = $3`,
        [o.orgId, fileId, env.envelopeId],
      );
      await envComplete.query('COMMIT');
    } finally {
      envComplete.release();
    }

    const syncedSign = await o.exec<HrPitFinalizationSyncSignResult>(o.owner, 'hr.declarations.pit_finalization.sync_sign', {
      taxYear: 2026,
    });
    expect(syncedSign).toEqual({ checkedCount: 1, authorizedCount: 1, declinedCount: 0 });

    const empAAfterSign = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', { employeeId: empA }, asMfa(o.owner));
    expect(empAAfterSign.finalizationAuthorizedYears).toContain(2026);

    // Mark 03/TNCN issued for self-finalizing empB.
    const certUpdated = await o.exec<HrPitFinalizationActionResult>(o.owner, 'hr.declarations.pit_finalization.update', {
      itemId: itemB.id,
      certificate03Issued: true,
      certificate03Ref: 'CT-2026-0001',
    });
    expect(certUpdated).toMatchObject({
      itemId: itemB.id,
      certificate03Issued: true,
      certificate03Ref: 'CT-2026-0001',
    });

    // 6. When sign module is disabled (o2), manual confirmation fallback works cleanly & syncs finalization_authorized_years.
    const { employeeId: empO2 } = await o2.exec<HrWritten>(o2.owner, 'hr.payroll.employee.add', {
      displayName: 'Phạm Minh Tâm',
      employment: {
        effectiveFrom: '2025-05-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '16000000',
      },
    });
    await o2.exec(o2.owner, 'hr.declarations.pit_finalization.sync', { taxYear: 2026 });
    const o2List = await o2.query<HrPitFinalizationListResult>(o2.owner, 'hr.declarations.pit_finalization.list', {
      taxYear: 2026,
    });
    expect(o2List.signEnabled).toBe(false);
    const o2Item = o2List.items[0]!;
    await o2.exec(o2.owner, 'hr.declarations.pit_finalization.update', {
      itemId: o2Item.id,
      eligibilityStatus: 'eligible',
      authorizationStatus: 'authorized',
    });
    const empO2After = await o2.query<HrEmployee>(o2.owner, 'hr.payroll.employee.get', { employeeId: empO2 }, asMfa(o2.owner));
    expect(empO2After.finalizationAuthorizedYears).toContain(2026);

    // Revoking back to declined removes 2026 from finalization_authorized_years.
    await o2.exec(o2.owner, 'hr.declarations.pit_finalization.update', {
      itemId: o2Item.id,
      authorizationStatus: 'declined',
    });
    const empO2Declined = await o2.query<HrEmployee>(o2.owner, 'hr.payroll.employee.get', { employeeId: empO2 }, asMfa(o2.owner));
    expect(empO2Declined.finalizationAuthorizedYears).not.toContain(2026);

    // 7. Ly coworker (hr.pit_finalization_summary): AI-off fallback + AI-on pseudonymized E1..En via withAiScope, 0 PII/VND.
    const ports: HrPitFinalizationPorts = {
      readSource: (ask) => o.query<HrPitFinalizationAiSource>(o.owner, 'hr.declarations.pit_finalization.ai_source', ask),
      recordAudit: (auditInput) => o.exec(o.owner, 'hr.declarations.pit_finalization.ai_audit', auditInput),
      isAiStopped: async () => false,
    };
    const sourceRead = await ports.readSource({ taxYear: 2026, language: 'vi' });
    expect(sourceRead.forbiddenNames).toContain('Nguyễn Thị Minh Ánh');
    expect(JSON.stringify(sourceRead.items)).not.toContain('Nguyễn Thị Minh Ánh');
    expect(JSON.stringify(sourceRead.items)).not.toContain('8123456789');
    expect(JSON.stringify(sourceRead.items)).not.toContain('079095001234');

    const aiOffRes: HrPitFinalizationSummaryResult = await summarizeHrPitFinalizationWithLy(
      hrPitFinalizationAi(null, new DraftBudget()),
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { taxYear: 2026, language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(aiOffRes.status).toBe('off');
    expect(aiOffRes.tainted).toBe(true);
    expect(aiOffRes.summary).toContain('2026');

    const aiOnRes: HrPitFinalizationSummaryResult = await summarizeHrPitFinalizationWithLy(
      hrPitFinalizationAi(
        {
          hrPitFinalizationSummary: async (promptInput, opts) =>
            summarizePitFinalization(promptInput, {
              ...opts,
              generate: async () =>
                metered('hr.pit_finalization_summary', async () => ({
                  output: {
                    summary: 'Năm 2026 có 1 nhân sự đã ủy quyền 08/UQ-QTT-TNCN và 1 chứng từ 03/TNCN đã cấp.',
                    highlights: ['E3 cần theo dõi tự quyết toán thuế năm 2026.'],
                  },
                  usage: { inputTokens: 30, outputTokens: 20 },
                })),
            }),
        },
        new DraftBudget(),
      ),
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { taxYear: 2026, language: 'vi' },
      { admit: async () => {}, record: async () => {} },
    );
    expect(aiOnRes.status).toBe('used');
    expect(aiOnRes.tainted).toBe(true);

    // 8. Cross-org + le_scope + delete_guard + PDPL erasure + org_purge.
    const crossOrg = await o2.query<HrPitFinalizationListResult>(o2.owner, 'hr.declarations.pit_finalization.list', {
      taxYear: 2026,
    });
    expect(crossOrg.items.some((i) => i.id === itemA.id)).toBe(false);

    const branchLeId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Cần Thơ', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;
    const leClient = await adminPool.connect();
    try {
      await leClient.query('BEGIN');
      await leClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'admin', 'le_scope', jsonb_build_array($3::text), 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.admin, branchLeId],
      );
      await leClient.query('SET LOCAL ROLE ludy_tenant');
      const scoped = await leClient.query(
        `SELECT id FROM ludy_hr.pit_finalization_item WHERE org_id = $1`,
        [o.orgId],
      );
      expect(scoped.rowCount).toBe(0);
      await leClient.query('ROLLBACK');
    } finally {
      leClient.release();
    }

    await expect(
      adminPool.query(`DELETE FROM ludy_hr.pit_finalization_item WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        itemA.id,
      ]),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('HR_PIT_FINALIZATION_ITEM_DELETE_FORBIDDEN') });

    // PDPL erase empA -> scrubs employee_note, hr_note, certificate_03_ref, stamps erased_at.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empA, endedOn: '2026-12-01' });
    const erasePrep = await adminPool.connect();
    try {
      await erasePrep.query('BEGIN');
      await erasePrep.query('SET LOCAL session_replication_role = replica');
      await erasePrep.query(
        `UPDATE ludy_hr.payroll_employee
            SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
          WHERE id = $1`,
        [empA],
      );
      await erasePrep.query('COMMIT');
    } finally {
      erasePrep.release();
    }
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: empA }, asMfa(o.owner));

    const erasedRow = (
      await adminPool.query<{
        employee_note: string | null;
        hr_note: string | null;
        certificate_03_ref: string | null;
        erased_at: Date | null;
      }>(
        `SELECT employee_note, hr_note, certificate_03_ref, erased_at
           FROM ludy_hr.pit_finalization_item
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, itemA.id],
      )
    ).rows[0]!;
    expect(erasedRow.employee_note).toBeNull();
    expect(erasedRow.hr_note).toBeNull();
    expect(erasedRow.certificate_03_ref).toBeNull();
    expect(erasedRow.erased_at).not.toBeNull();

    // org_purge deletes ludy_hr.pit_finalization_item cleanly.
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o.orgId,
          new Date(Date.now() - 40 * dayMs),
          o.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } finally {
      pClient.release();
    }
    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 13C cleanup' });
    expect(purged.kind).toBe('purged');

    const leftRows = (
      await adminPool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_hr.pit_finalization_item WHERE org_id = $1`,
        [o.orgId],
      )
    ).rows[0]?.c;
    expect(leftRows).toBe('0');
  });
});
