// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 52A (Slice 179, #12960):
//   - Structured counterparty_tax_code (10- or 13-digit normalized MST) on ludy_sign.envelope_obligation
//     with CHECK constraint + 422 validation on upsert and batch_confirm.
//   - Atomic sign.obligation.batch_confirm (<= 20 items/tx, human-only, decimal.js contractValue,
//     full rollback on error, HR/meeting_minutes confidentiality & tenant RLS).
//   - sign.obligation.pending_proposals.list query (status = 'proposed', totalCount, confidentiality isolation).
//   - Immediate visibility in renewals_list, vault.ts MST search scoring, and dossier.ts AuditDossierCsv fallback.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type {
  SignDossierReadinessResult,
  SignEnvelopeObligationRecordContract,
  SignObligationBatchConfirmResult,
  SignObligationPendingProposalsListResult,
  SignObligationRenewalsListResult,
  SignVaultSearchResult,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  buildAuditDossierCsv,
  signCommands,
  signManifest,
  signQueries,
  type SignDossierDataResult,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Wave 52A (#12960) counterparty_tax_code, batch_confirm & pending_proposals.list on PostgreSQL 17', () => {
  const dbName = `ludy_test_sign_w52a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function adminReplica(queryText: string, params: unknown[]) {
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(queryText, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function createEnvelope(
    orgId: string,
    userId: string,
    tag: string,
    title: string,
    opts?: {
      status?: 'draft' | 'completed';
      sourceKind?: 'standalone' | 'external_archived' | 'hr_contract' | 'meeting_minutes';
      retainedOrgVisible?: boolean | null;
      retainedReaderIds?: string[] | null;
    },
  ): Promise<string> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-w52a-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256: sha,
        storageKey: fileKey(orgId, sha),
        generation: contentGeneration(sha),
        source: 'sign_document',
      },
      { actor: asUser(userId), orgId },
    );
    const { envelopeId } = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'parallel',
        sourceKind: 'standalone',
        sourceFileId: fileId,
      },
      { actor: asUser(userId), orgId },
    );
    const status = opts?.status ?? 'completed';
    const sourceKind = opts?.sourceKind ?? 'external_archived';
    const sourceId = sourceKind === 'meeting_minutes' ? randomUUID() : null;
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET status = $3,
           source_kind = $4,
           source_id = $7::uuid,
           source_revision = CASE WHEN $4 = 'meeting_minutes' THEN 'legacy' ELSE NULL END,
           inspect_status = 'passed',
           page_count = 2,
           sent_at = CASE WHEN $3 = 'completed' THEN now() - interval '2 days' ELSE NULL END,
           completed_at = CASE WHEN $3 = 'completed' THEN now() - interval '1 day' ELSE NULL END,
           retained_org_visible = $5,
           retained_reader_ids = $6::uuid[]
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [
        orgId,
        envelopeId,
        status,
        sourceKind,
        opts?.retainedOrgVisible ?? null,
        opts?.retainedReaderIds ?? null,
        sourceId,
      ],
    );
    return envelopeId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    const appPw = 'test_app_pw_w52a';
    await setRolePasswords(adminUrl, { ludy_app: appPw, ludy_worker: 'test_worker_pw_w52a' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPw;
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(db, {
      issuer: 'w52a',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID()}@example.com`,
      name: 'Owner A',
    });
    memberA = await upsertIdentity(db, {
      issuer: 'w52a',
      subject: `member-a-${randomUUID()}`,
      email: `member-a-${randomUUID()}@example.com`,
      name: 'Member A',
    });
    viewerA = await upsertIdentity(db, {
      issuer: 'w52a',
      subject: `viewer-a-${randomUUID()}`,
      email: `viewer-a-${randomUUID()}@example.com`,
      name: 'Viewer A',
    });
    ownerB = await upsertIdentity(db, {
      issuer: 'w52a',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID()}@example.com`,
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org A W52A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org B W52A')).orgId;

    await adminReplica(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'),
              ($1::uuid, $3::uuid, 'viewer')`,
      [orgA, memberA, viewerA],
    );
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('validates 10/13-digit MST on upsert, enforces DB CHECK constraint, and grounds MST in proposals', async () => {
    const envId = await createEnvelope(orgA, ownerA, 'mst-upsert', 'HD MST Upsert');

    // Propose with grounded 13-digit hyphenated MST -> normalized to 13 digits in proposal
    const proposed = await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.propose',
      {
        envelopeId: envId,
        promptVersion: 'v1',
        proposal: {
          counterpartyName: 'Cong ty TNHH Minh Anh',
          counterpartyTaxCode: '0101234567-001',
          effectiveDate: '2026-01-01',
          expiryDate: '2026-12-31',
          renewalNoticeDays: 30,
          autoRenew: false,
          contractValue: '12000000',
          currency: 'VND',
          citations: [
            { field: 'counterpartyName', pageNumber: 1, quoteExcerpt: 'Ben B: Cong ty TNHH Minh Anh' },
            { field: 'counterpartyTaxCode', pageNumber: 1, quoteExcerpt: 'MST: 0101234567-001' },
            { field: 'effectiveDate', pageNumber: 1, quoteExcerpt: 'Tu 01/01/2026' },
            { field: 'expiryDate', pageNumber: 1, quoteExcerpt: 'Den 31/12/2026' },
            { field: 'renewalNoticeDays', pageNumber: 1, quoteExcerpt: 'Bao truoc 30 ngay' },
            { field: 'contractValue', pageNumber: 1, quoteExcerpt: 'Tong gia tri 12.000.000 VND' },
          ],
          obligations: [],
        },
        extractedPages: [
          {
            page: 1,
            text: 'Ben B: Cong ty TNHH Minh Anh. MST: 0101234567-001. Tu 01/01/2026 Den 31/12/2026. Bao truoc 30 ngay. Tong gia tri 12.000.000 VND.',
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(proposed.status).toBe('proposed');
    expect(proposed.counterpartyTaxCode).toBeNull();
    expect(proposed.proposal?.counterpartyTaxCode).toBe('0101234567001');

    // Invalid MST rejected with 422 on upsert
    await expect(
      runtime.execute(
        'sign.obligation.upsert',
        {
          envelopeId: envId,
          counterpartyName: 'Cong ty TNHH Minh Anh',
          counterpartyTaxCode: '123456789',
          currency: 'VND',
          autoRenew: false,
          obligations: [],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_OBLIGATION_INVALID_TAX_CODE', status: 422 });

    // Valid hyphenated 13-digit MST normalized to digits-only on upsert
    const confirmed = await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.upsert',
      {
        envelopeId: envId,
        counterpartyName: 'Cong ty TNHH Minh Anh',
        counterpartyTaxCode: '0101234567-001',
        effectiveDate: '2026-01-01',
        expiryDate: '2026-12-31',
        renewalNoticeDays: 30,
        autoRenew: false,
        contractValue: '12000000',
        currency: 'VND',
        obligations: [],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.counterpartyTaxCode).toBe('0101234567001');

    // Omitting counterpartyTaxCode on upsert preserves existing MST; explicit null clears it
    const preserved = await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.upsert',
      {
        envelopeId: envId,
        counterpartyName: 'Cong ty TNHH Minh Anh',
        effectiveDate: '2026-01-01',
        expiryDate: '2026-12-31',
        renewalNoticeDays: 45,
        autoRenew: false,
        contractValue: '12000000',
        currency: 'VND',
        obligations: [],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(preserved.counterpartyTaxCode).toBe('0101234567001');

    // Changing counterpartyName while omitting counterpartyTaxCode clears stale MST
    const renamed = await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.upsert',
      {
        envelopeId: envId,
        counterpartyName: 'Cong ty Khac Ltd',
        effectiveDate: '2026-01-01',
        expiryDate: '2026-12-31',
        renewalNoticeDays: 45,
        autoRenew: false,
        contractValue: '12000000',
        currency: 'VND',
        obligations: [],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(renamed.counterpartyTaxCode).toBeNull();

    // Restore MST, then verify explicit null clears it
    await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.upsert',
      {
        envelopeId: envId,
        counterpartyName: 'Cong ty TNHH Minh Anh',
        counterpartyTaxCode: '0101234567-001',
        effectiveDate: '2026-01-01',
        expiryDate: '2026-12-31',
        renewalNoticeDays: 45,
        autoRenew: false,
        contractValue: '12000000',
        currency: 'VND',
        obligations: [],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const cleared = await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.upsert',
      {
        envelopeId: envId,
        counterpartyName: 'Cong ty TNHH Minh Anh',
        counterpartyTaxCode: null,
        effectiveDate: '2026-01-01',
        expiryDate: '2026-12-31',
        renewalNoticeDays: 45,
        autoRenew: false,
        contractValue: '12000000',
        currency: 'VND',
        obligations: [],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(cleared.counterpartyTaxCode).toBeNull();

    // Re-set MST and verify direct DB CHECK constraint rejects malformed MST
    await runtime.execute<SignEnvelopeObligationRecordContract>(
      'sign.obligation.upsert',
      {
        envelopeId: envId,
        counterpartyName: 'Cong ty TNHH Minh Anh',
        counterpartyTaxCode: '0101234567-001',
        effectiveDate: '2026-01-01',
        expiryDate: '2026-12-31',
        renewalNoticeDays: 45,
        autoRenew: false,
        contractValue: '12000000',
        currency: 'VND',
        obligations: [],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Direct DB CHECK constraint rejects malformed MST
    await expect(
      adminPool!.query(
        `UPDATE ludy_sign.envelope_obligation
         SET counterparty_tax_code = '0101234567-001'
         WHERE org_id = $1::uuid AND envelope_id = $2::uuid`,
        [orgA, envId],
      ),
    ).rejects.toThrow(/envelope_obligation_counterparty_tax_code_check/);
  });

  it('scopes pending_proposals.list strictly by org, hr_contract, and meeting_minutes confidentiality', async () => {
    const pubEnv = await createEnvelope(orgA, ownerA, 'pend-pub', 'HD Archive Cong Khai', {
      sourceKind: 'external_archived',
    });
    const hrEnv = await createEnvelope(orgA, ownerA, 'pend-hr', 'HD Lao Dong Bao Mat', {
      sourceKind: 'hr_contract',
    });
    const mmEnv = await createEnvelope(orgA, ownerA, 'pend-mm', 'Bien Ban Hop Bao Mat', {
      sourceKind: 'meeting_minutes',
      retainedOrgVisible: false,
      retainedReaderIds: [ownerA],
    });
    const otherOrgEnv = await createEnvelope(orgB, ownerB, 'pend-orgb', 'HD Org B', {
      sourceKind: 'external_archived',
    });

    for (const [orgId, userId, envId] of [
      [orgA, ownerA, pubEnv],
      [orgA, ownerA, hrEnv],
      [orgA, ownerA, mmEnv],
      [orgB, ownerB, otherOrgEnv],
    ] as const) {
      await runtime.execute(
        'sign.obligation.propose',
        {
          envelopeId: envId,
          promptVersion: 'v1',
          proposal: {
            counterpartyName: 'Doi tac Test',
            counterpartyTaxCode: '0309876543',
            autoRenew: false,
            currency: 'VND',
            citations: [
              { field: 'counterpartyName', pageNumber: 1, quoteExcerpt: 'Ben B: Doi tac Test' },
              { field: 'counterpartyTaxCode', pageNumber: 1, quoteExcerpt: 'MST: 0309876543' },
            ],
            obligations: [],
          },
          extractedPages: [{ page: 1, text: 'Ben B: Doi tac Test, MST: 0309876543' }],
        },
        { actor: asUser(userId), orgId },
      );
    }

    // Owner sees all 3 in Org A, never Org B
    const ownerList = await runtime.query<SignObligationPendingProposalsListResult>(
      'sign.obligation.pending_proposals.list',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    const ownerIds = ownerList.items.map((i) => i.envelope.id);
    expect(ownerIds).toContain(pubEnv);
    expect(ownerIds).toContain(hrEnv);
    expect(ownerIds).toContain(mmEnv);
    expect(ownerIds).not.toContain(otherOrgEnv);

    // Regular member sees pubEnv only; hr_contract and restricted meeting_minutes are excluded from items and totalCount
    const memberList = await runtime.query<SignObligationPendingProposalsListResult>(
      'sign.obligation.pending_proposals.list',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    const memberIds = memberList.items.map((i) => i.envelope.id);
    expect(memberIds).toContain(pubEnv);
    expect(memberIds).not.toContain(hrEnv);
    expect(memberIds).not.toContain(mmEnv);
    expect(memberIds).not.toContain(otherOrgEnv);
    expect(memberList.totalCount).toBe(memberList.items.length);

    // Member attempting to batch_confirm owner's hr_contract fails with 404 and leaves pubEnv proposed
    await expect(
      runtime.execute(
        'sign.obligation.batch_confirm',
        {
          items: [
            {
              envelopeId: pubEnv,
              counterpartyName: 'Doi tac Test',
              counterpartyTaxCode: '0309876543',
              autoRenew: false,
              currency: 'VND',
              obligations: [],
            },
            {
              envelopeId: hrEnv,
              counterpartyName: 'HR Secret',
              counterpartyTaxCode: '0309876543',
              autoRenew: false,
              currency: 'VND',
              obligations: [],
            },
          ],
        },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    // Verify rollback: pubEnv is still proposed
    const afterRollback = await runtime.query<{ obligation: SignEnvelopeObligationRecordContract | null }>(
      'sign.obligation.get',
      { envelopeId: pubEnv },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(afterRollback.obligation?.status).toBe('proposed');
  });

  it('atomically confirms 20 archived envelopes, enforces <= 20 cap & human-only, and wires MST into renewals, vault, and dossier CSV', async () => {
    const batchEnvIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const id = await createEnvelope(orgA, ownerA, `batch-${i}`, `HD Archive Batch ${i + 1}`, {
        sourceKind: 'external_archived',
      });
      batchEnvIds.push(id);
    }
    const extraEnvId = await createEnvelope(orgA, ownerA, 'batch-21', 'HD Archive Batch 21', {
      sourceKind: 'external_archived',
    });

    // > 20 items rejected by schema validation
    await expect(
      runtime.execute(
        'sign.obligation.batch_confirm',
        {
          items: [...batchEnvIds, extraEnvId].map((envelopeId) => ({
            envelopeId,
            counterpartyName: 'Cong ty Cap',
            counterpartyTaxCode: '0108889999',
            autoRenew: false,
            currency: 'VND',
            obligations: [],
          })),
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toThrow();

    // Non-human (system / agent) and viewer actors rejected
    await expect(
      runtime.execute(
        'sign.obligation.batch_confirm',
        {
          items: [
            {
              envelopeId: batchEnvIds[0]!,
              counterpartyName: 'Cong ty System',
              counterpartyTaxCode: '0108889999',
              autoRenew: false,
              currency: 'VND',
              obligations: [],
            },
          ],
        },
        { actor: { type: 'system', component: 'sign-ai-worker' }, orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      runtime.execute(
        'sign.obligation.batch_confirm',
        {
          items: [
            {
              envelopeId: batchEnvIds[0]!,
              counterpartyName: 'Cong ty Viewer',
              counterpartyTaxCode: '0108889999',
              autoRenew: false,
              currency: 'VND',
              obligations: [],
            },
          ],
        },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Confirm all 20 in one atomic transaction
    const batchResult = await runtime.execute<SignObligationBatchConfirmResult>(
      'sign.obligation.batch_confirm',
      {
        items: batchEnvIds.map((envelopeId, idx) => ({
          envelopeId,
          counterpartyName: `Cong ty Batch ${idx + 1}`,
          counterpartyTaxCode: idx === 0 ? '0314159265-002' : `03141592${String(10 + idx).padStart(2, '0')}`,
          effectiveDate: '2026-01-01',
          expiryDate: '2027-06-30',
          renewalNoticeDays: 30,
          autoRenew: idx % 2 === 0,
          contractValue: `${(idx + 1) * 1000000}.50`,
          currency: 'VND',
          obligations: [],
        })),
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(batchResult.confirmedCount).toBe(20);
    expect(batchResult.obligations).toHaveLength(20);
    expect(batchResult.obligations[0]?.counterpartyTaxCode).toBe('0314159265002');
    expect(batchResult.obligations[0]?.contractValue).toBe('1000000.5');

    // Re-confirming an already-confirmed row via batch_confirm is rejected with 409
    await expect(
      runtime.execute(
        'sign.obligation.batch_confirm',
        {
          items: [
            {
              envelopeId: batchEnvIds[0]!,
              counterpartyName: 'Stale Overwrite',
              counterpartyTaxCode: '0108889999',
              autoRenew: false,
              currency: 'VND',
              obligations: [],
            },
          ],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_OBLIGATION_ALREADY_CONFIRMED', status: 409 });

    // Dismissed proposal cannot be batch confirmed (409 SIGN_OBLIGATION_NOT_CONFIRMABLE)
    const dismissedEnv = await createEnvelope(orgA, ownerA, 'batch-dismissed', 'HD Dismissed', {
      sourceKind: 'external_archived',
    });
    await runtime.execute(
      'sign.obligation.propose',
      {
        envelopeId: dismissedEnv,
        promptVersion: 'v1',
        proposal: {
          counterpartyName: 'Dismissed Co',
          autoRenew: false,
          currency: 'VND',
          citations: [{ field: 'counterpartyName', pageNumber: 1, quoteExcerpt: 'Dismissed Co' }],
          obligations: [],
        },
        extractedPages: [{ page: 1, text: 'Dismissed Co' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.obligation.dismiss_proposal',
      { envelopeId: dismissedEnv },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await expect(
      runtime.execute(
        'sign.obligation.batch_confirm',
        {
          items: [
            {
              envelopeId: dismissedEnv,
              counterpartyName: 'Dismissed Co',
              counterpartyTaxCode: '0108889999',
              autoRenew: false,
              currency: 'VND',
              obligations: [],
            },
          ],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_OBLIGATION_NOT_CONFIRMABLE', status: 409 });

    // Immediately visible in renewals_list with populated counterpartyTaxCode
    const renewals = await runtime.query<SignObligationRenewalsListResult>(
      'sign.obligation.renewals_list',
      { limit: 100 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const firstRenewal = renewals.items.find((it) => it.envelope.id === batchEnvIds[0]);
    expect(firstRenewal).toBeDefined();
    expect(firstRenewal?.obligation.counterpartyTaxCode).toBe('0314159265002');

    // Vault search finds confirmed envelope by both normalized 13-digit MST and hyphenated MST
    const vaultResDigits = await runtime.query<SignVaultSearchResult>(
      'sign.vault.search',
      { question: '0314159265002' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(vaultResDigits.items.some((it) => it.envelopeId === batchEnvIds[0])).toBe(true);
    const matchedVaultItem = vaultResDigits.items.find((it) => it.envelopeId === batchEnvIds[0]);
    expect(matchedVaultItem?.counterpartyTaxCode).toBe('0314159265002');

    const vaultResHyphen = await runtime.query<SignVaultSearchResult>(
      'sign.vault.search',
      { question: 'MST 0314159265-002' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(vaultResHyphen.items.some((it) => it.envelopeId === batchEnvIds[0])).toBe(true);

    // Dossier readiness + AuditDossierCsv fall back to obligation.counterparty_tax_code when no KYC row exists
    const readiness = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { search: '0314159265-002' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const dossierItem = readiness.items.find((it) => it.envelopeId === batchEnvIds[0]);
    expect(dossierItem).toBeDefined();
    expect(dossierItem?.taxCode).toBe('0314159265002');

    const singleData = await runtime.query<SignDossierDataResult>(
      'sign.dossier.single_data',
      { envelopeId: batchEnvIds[0]! },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const csv = buildAuditDossierCsv(singleData.items);
    expect(csv).toContain('0314159265002');
  });
});
