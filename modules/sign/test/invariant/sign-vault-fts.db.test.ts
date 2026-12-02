// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 invariants for eSign Slice 7c-4 Contract Vault FTS & Portfolio Rollups (#6023):
//   - Sealed SECURITY DEFINER ludy_sign.search_vault_page_ids(text,text,integer) grants & search_path
//   - No-context (42501), entered-context worker guard (NOT_ORGLESS 42501), sign MODULE_OFF (404/42501),
//     and memberVy agent isolation on envelope_page_text & search_vault_page_ids
//   - Strict hr_contract & ADR-0047 meeting_minutes (including null source_id) confidentiality across FTS & portfolio rollups
//   - Vietnamese unaccented GIN FTS matching Docs 1..5 past 200+ newest envelopes without LIMIT 200 truncation
//   - Idempotent sign.vault.backfill_page_text and clean ludy_kernel.org_purge deletion
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { SignVaultPortfolioSummaryResult, SignVaultSearchResult } from '@ludy/kernel-contract';
import { contentGeneration, defineQuery, fileKey, mintContextToken, Runtime, sha256Hex } from '@ludy/kernel-runtime';
import {
  signAiCommands,
  signAiQueries,
  signCommands,
  signManifest,
  signQueries,
} from '../../src/index.ts';
import {
  auditRoleFunctionExecute,
  resolveDbIdentifiers,
  roleUrl,
  setActiveRolePasswords,
  wrapPool,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Contract Vault FTS, RLS isolation & portfolio invariants (#6023, Slice 7c-4)', () => {
  const dbName = `ludy_test_sign_vault_fts_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let ids!: DbIdentifiers;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let adminA = '';
  let memberA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestSignPdf(
    userId: string,
    targetOrgId: string,
    tag: string,
  ): Promise<{ fileId: string; sha256: string; storageKey: string; generation: string }> {
    const body = `%PDF-1.4\n% vault-fts-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`;
    const bytes = Uint8Array.from(Buffer.from(body, 'utf8'));
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(targetOrgId, sha256);
    const generation = contentGeneration(sha256);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: asUser(userId), orgId: targetOrgId },
    );
    return { fileId, sha256, storageKey, generation };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'vault-app-pw', ludy_worker: 'vault-worker-pw' }, ids);

    adminPool = wrapPool(createPool({ connectionString: adminUrl, max: 2 }), ids);
    appPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_app', 'vault-app-pw', ids), max: 6 }), ids);
    workerPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_worker', 'vault-worker-pw', ids), max: 3 }), ids);

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    const meetingsInstalledStub = defineQuery({
      name: 'meetings._vault_test_installed',
      input: z.strictObject({}),
      access: ['owner'],
      handler: async () => ({ ok: true }),
    });

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: [], queries: [meetingsInstalledStub] })
      .register({ commands: [...signCommands, ...signAiCommands], queries: [...signQueries, ...signAiQueries] });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: [], queries: [meetingsInstalledStub] })
      .register({ commands: [...signCommands, ...signAiCommands], queries: [...signQueries, ...signAiQueries] });

    ownerA = await upsertIdentity(appDb, {
      issuer: 'sign-vault-fts-inv',
      subject: 'owner-a',
      email: 'owner-a@vault-fts.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appDb, {
      issuer: 'sign-vault-fts-inv',
      subject: 'admin-a',
      email: 'admin-a@vault-fts.test',
      name: 'Admin A',
    });
    memberA = await upsertIdentity(appDb, {
      issuer: 'sign-vault-fts-inv',
      subject: 'member-a',
      email: 'member-a@vault-fts.test',
      name: 'Member A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'sign-vault-fts-inv',
      subject: 'owner-b',
      email: 'owner-b@vault-fts.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Cong ty Vault FTS A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Cong ty Vault FTS B')).orgId;

    await adminPool.query('UPDATE ludy_kernel.tenant SET meeting_minutes_esign = true WHERE org_id = $1::uuid', [orgA]).catch((error: { code?: string }) => {
      if (error.code !== '42703') throw error;
    });

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'admin'),
              ($1::uuid, $3::uuid, 'member')`,
      [orgA, adminA, memberA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('seals search_vault_page_ids to ludy_tenant and vault_page_text_backfill_due to unsealed ludy_worker only', async () => {
    const searchMeta = await adminPool!.query<{
      definer: boolean;
      config: string[];
      public_exec: boolean;
    }>(
      `SELECT p.prosecdef AS definer,
              p.proconfig AS config,
              pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
         FROM pg_catalog.pg_proc p
        WHERE p.oid = 'ludy_sign.search_vault_page_ids(text,text,integer)'::regprocedure`,
    );
    expect(searchMeta.rows).toHaveLength(1);
    expect(searchMeta.rows[0]?.definer).toBe(true);
    expect(searchMeta.rows[0]?.public_exec).toBe(false);
    expect(searchMeta.rows[0]?.config).toContain('search_path=pg_catalog, pg_temp');

    const checkedRoles = [
      'ludy_app',
      'ludy_worker',
      'ludy_tenant',
      'ludy_auth_reader',
      'ludy_reporter',
      'ludy_prober',
    ] as const;

    const searchAudit = await auditRoleFunctionExecute(
      adminPool!,
      ids,
      'ludy_sign.search_vault_page_ids(text,text,integer)',
      checkedRoles,
      ['ludy_app', 'ludy_tenant', 'ludy_worker'],
    );
    for (const r of searchAudit.rows) {
      expect(r.ok, `search_vault_page_ids exec for ${r.rolname}`).toBe(r.expected);
    }

    const backfillAudit = await auditRoleFunctionExecute(
      adminPool!,
      ids,
      'ludy_sign.vault_page_text_backfill_due(integer,uuid,uuid,integer)',
      checkedRoles,
      ['ludy_worker'],
    );
    for (const r of backfillAudit.rows) {
      expect(r.ok, `vault_page_text_backfill_due exec for ${r.rolname}`).toBe(r.expected);
    }

    // Calling search_vault_page_ids as ludy_app without user context raises 42501 (SIGN_FORBIDDEN).
    await expect(
      appPool!.query(`SELECT page_id, envelope_id FROM ludy_sign.search_vault_page_ids('bao lanh', NULL, 20)`),
    ).rejects.toMatchObject({ code: '42501' });

    // Calling vault_page_text_backfill_due from inside an entered system context raises 42501 (NOT_ORGLESS).
    const workerClient = await workerPool!.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA]);
      await expect(
        workerClient.query(`SELECT org_id FROM ludy_sign.vault_page_text_backfill_due(10, NULL, NULL, NULL)`),
      ).rejects.toMatchObject({ code: '42501' });
      await workerClient.query('ROLLBACK');
    } finally {
      await workerClient.query('ROLLBACK').catch(() => {});
      workerClient.release();
    }
  });

  it('finds multi-doc Vietnamese FTS matches beyond 200+ envelopes while blocking memberVy, cross-org, hr_contract, and meeting_minutes leaks', async () => {
    const sharedFileA = await ingestSignPdf(ownerA, orgA, 'bulk-filler');
    const multiDoc1 = await ingestSignPdf(ownerA, orgA, 'multi-doc-1');
    const multiDoc2 = await ingestSignPdf(ownerA, orgA, 'multi-doc-2');
    const hrFileA = await ingestSignPdf(ownerA, orgA, 'hr-secret');
    const mtgFileA = await ingestSignPdf(ownerA, orgA, 'mtg-null-secret');
    const otherOrgFileB = await ingestSignPdf(ownerB, orgB, 'org-b-secret');

    // 1. Target multi-doc envelope created FIRST (oldest updated_at, beyond top 200 newest).
    const targetEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Hop dong Van tai Lien tinh 2027', sourceKind: 'standalone', sourceFileId: multiDoc1.fileId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: targetEnv.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
        pages: [{ page: 1, text: 'Trang bia hop dong van tai thong thuong.' }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const doc2 = await runtime.execute<{ documentId: string }>(
      'sign.envelope.document.add',
      { envelopeId: targetEnv.envelopeId, sourceFileId: multiDoc2.fileId, title: 'Phu luc 2' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: targetEnv.envelopeId,
        documentId: doc2.documentId,
        outcome: 'passed',
        pageCount: 2,
        pageDimensions: [
          { page: 1, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 2, widthPt: 595, heightPt: 842, rotation: 0 },
        ],
        detectedTags: [],
        pages: [
          { page: 1, text: 'Phu luc 2 trang mot mo ta pham vi giao nhan.' },
          {
            page: 2,
            text: 'Điều khoản bảo lãnh thực hiện hợp đồng thứ hai trăm linh năm BiMatDoc205 trị giá 50000000 VND.',
          },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    // 2. Create 205 newer standalone envelopes so targetEnv sits strictly past offset 200 in updated_at DESC.
    for (let i = 1; i <= 205; i += 1) {
      const filler = await runtime.execute<{ envelopeId: string }>(
        'sign.envelope.create',
        { title: `Hop dong thuong mai #${i}`, sourceKind: 'standalone', sourceFileId: sharedFileA.fileId },
        { actor: asUser(ownerA), orgId: orgA },
      );
      await workerRuntime.execute(
        'sign.envelope.inspect_complete',
        {
          envelopeId: filler.envelopeId,
          outcome: 'passed',
          pageCount: 1,
          pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
          detectedTags: [],
          pages: [{ page: 1, text: `Trang mot hop dong tieu chuan so ${i}.` }],
        },
        { actor: asSystem('sign-worker'), orgId: orgA },
      );
    }

    // Backdate targetEnv.updated_at cleanly via adminPool so it is guaranteed outside the 200 newest envelopes.
    await adminPool!.query(
      `UPDATE ludy_sign.envelope SET updated_at = '2026-01-01T00:00:00Z' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, targetEnv.envelopeId],
    );

    // 3. Confidential hr_contract (created by ownerA; memberA must NOT see it).
    const hrEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: 'Hop dong lao dong BiMatLuongGiamDoc2027',
        sourceKind: 'hr_contract',
        sourceId: randomUUID(),
        sourceFileId: hrFileA.fileId,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: hrEnv.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
        pages: [{ page: 1, text: 'Muc luong bao mat BiMatLuongGiamDoc2027 la 180000000 VND.' }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    // 4. Seed completed, draft, and null-sourceId meeting_minutes envelopes in ludy_sign.envelope only
    // (zero foreign module schema references; live meeting_reader positive check lives in apps/kernel/test/sign-vault.db.test.ts).
    const meetingId = randomUUID();
    const mtgCompletedEnv = { envelopeId: randomUUID() };
    const mtgDraftFileA = await ingestSignPdf(ownerA, orgA, 'mtg-draft-secret');
    const mtgDraftEnv = { envelopeId: randomUUID() };
    const mtgNullFileA = await ingestSignPdf(ownerA, orgA, 'mtg-null-secret');
    const mtgNullEnv = { envelopeId: randomUUID() };
    const mtgNullInitialSourceId = randomUUID();
    const mtgSetupClient = await adminPool!.connect();
    try {
      await mtgSetupClient.query('BEGIN');
      await mtgSetupClient.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA]);
      await mtgSetupClient.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, routing_mode, source_kind, source_id, source_file_id,
           source_storage_key, source_generation, source_sha256, inspect_status, created_by
         )
         VALUES
           ($1::uuid, $2::uuid, 'Bien ban hop HDQT da ky', 'sequential', 'meeting_minutes', $3::uuid, $4::uuid, $5, $6, $7, 'pending', $8::uuid),
           ($1::uuid, $9::uuid, 'Bien ban hop chua ky BiMatBienBanDraft2027', 'sequential', 'meeting_minutes', $3::uuid, $10::uuid, $11, $12, $13, 'pending', $8::uuid),
           ($1::uuid, $14::uuid, 'Bien ban hop null source BiMatBienBanNull2027', 'sequential', 'meeting_minutes', $19::uuid, $15::uuid, $16, $17, $18, 'pending', $8::uuid)`,
        [
          orgA,
          mtgCompletedEnv.envelopeId,
          meetingId,
          mtgFileA.fileId,
          mtgFileA.storageKey,
          mtgFileA.generation,
          mtgFileA.sha256,
          ownerA,
          mtgDraftEnv.envelopeId,
          mtgDraftFileA.fileId,
          mtgDraftFileA.storageKey,
          mtgDraftFileA.generation,
          mtgDraftFileA.sha256,
          mtgNullEnv.envelopeId,
          mtgNullFileA.fileId,
          mtgNullFileA.storageKey,
          mtgNullFileA.generation,
          mtgNullFileA.sha256,
          mtgNullInitialSourceId,
        ],
      );
      await mtgSetupClient.query('COMMIT');
    } finally {
      await mtgSetupClient.query('ROLLBACK').catch(() => {});
      mtgSetupClient.release();
    }

    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: mtgCompletedEnv.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
        pages: [{ page: 1, text: 'Noi dung mat BiMatBienBanCompleted2027 trong bien ban da ky.' }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: mtgDraftEnv.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
        pages: [{ page: 1, text: 'Noi dung nhap BiMatBienBanDraft2027 phai bi xoa khi xoa cuoc hop.' }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: mtgNullEnv.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
        pages: [{ page: 1, text: 'Noi dung mat BiMatBienBanNull2027 khong co sourceId.' }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    // 5. Cross-org envelope in orgB + confirmed obligations + meeting completion + cleanup in orgA.
    const orgBEnv = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      { title: 'Hop dong Org B BiMatToChucKhac2027', sourceKind: 'standalone', sourceFileId: otherOrgFileB.fileId },
      { actor: asUser(ownerB), orgId: orgB },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: orgBEnv.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
        pages: [{ page: 1, text: 'Dieu khoan doc quyen BiMatToChucKhac2027.' }],
      },
      { actor: asSystem('sign-worker'), orgId: orgB },
    );

    const oblClient = await adminPool!.connect();
    try {
      await oblClient.query('BEGIN');
      await oblClient.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA]);
      await oblClient.query(
        `UPDATE ludy_sign.envelope SET status = 'completed', completed_at = now() WHERE org_id = $1::uuid AND id IN ($2::uuid, $3::uuid, $4::uuid)`,
        [orgA, targetEnv.envelopeId, hrEnv.envelopeId, mtgCompletedEnv.envelopeId],
      );
      await oblClient.query(
        `UPDATE ludy_sign.envelope
         SET status = 'completed', completed_at = now(), retained_org_visible = false, retained_reader_ids = ARRAY[]::uuid[]
         WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgA, mtgNullEnv.envelopeId],
      );
      await oblClient.query(
        `INSERT INTO ludy_sign.envelope_obligation (org_id, id, envelope_id, counterparty_name, contract_value, currency, expiry_date, status, confirmed_by, confirmed_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'Van tai Lien tinh', 50000000.00, 'VND', (current_date + 20), 'confirmed', $4::uuid, now()),
                ($1::uuid, $5::uuid, $6::uuid, 'Giam doc Nhan su', 180000000.00, 'VND', (current_date + 45), 'confirmed', $4::uuid, now())`,
        [orgA, randomUUID(), targetEnv.envelopeId, ownerA, randomUUID(), hrEnv.envelopeId],
      );
      await oblClient.query(
        `SELECT ludy_sign.cleanup_meeting_minutes_envelopes($1::uuid, $2::uuid, false, ARRAY[$3::uuid])`,
        [orgA, meetingId, ownerA],
      );
      await oblClient.query('COMMIT');
    } finally {
      await oblClient.query('ROLLBACK').catch(() => {});
      oblClient.release();
    }

    // Unsigned meeting minutes page_text was deleted on meeting cleanup and backfill refuses re-indexing it!
    const erasedDraftPages = await adminPool!.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_sign.envelope_page_text WHERE org_id = $1::uuid AND envelope_id = $2::uuid`,
      [orgA, mtgDraftEnv.envelopeId],
    );
    expect(Number(erasedDraftPages.rows[0]?.cnt ?? -1)).toBe(0);
    const reindexErased = await workerRuntime.execute<{ indexed: boolean; pageCount: number }>(
      'sign.vault.backfill_page_text',
      {
        envelopeId: mtgDraftEnv.envelopeId,
        docIndex: 1,
        sourceSha256: mtgDraftFileA.sha256,
        pages: [{ page: 1, text: 'BiMatBienBanDraft2027' }],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    expect(reindexErased).toEqual({ indexed: false, pageCount: 0 });

    // A) Unaccented Vietnamese query past 205 envelopes matches targetEnv Doc 2 Page 2 (global page 3)!
    const memberSearch = await runtime.query<SignVaultSearchResult>(
      'sign.vault.search',
      { question: 'bao lanh thuc hien BiMatDoc205', limit: 20 },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(memberSearch.items.map((x) => x.envelopeId)).toEqual([targetEnv.envelopeId]);
    const pageSnip = memberSearch.items[0]?.snippets.find((s) => s.kind === 'page_text');
    expect(pageSnip).toMatchObject({ docIndex: 2, docPageNumber: 2, pageNumber: 3 });

    // B) memberA NEVER sees hr_contract, completed attendees-only meeting_minutes, erased draft minutes, null-sourceId minutes, or orgB secrets.
    for (const secret of ['BiMatLuongGiamDoc2027', 'BiMatBienBanCompleted2027', 'BiMatBienBanDraft2027', 'BiMatBienBanNull2027', 'BiMatToChucKhac2027']) {
      const leakCheck = await runtime.query<SignVaultSearchResult>(
        'sign.vault.search',
        { question: secret, limit: 20 },
        { actor: asUser(memberA), orgId: orgA },
      );
      expect(leakCheck.items, secret).toEqual([]);
    }

    // C) ownerA sees hr_contract & retained meeting_minutes; adminA sees hr_contract but NEVER another member's attendees-only or null-sourceId meeting_minutes!
    const ownerHrSearch = await runtime.query<SignVaultSearchResult>(
      'sign.vault.search',
      { question: 'BiMatLuongGiamDoc2027', limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerHrSearch.items.map((x) => x.envelopeId)).toEqual([hrEnv.envelopeId]);

    const ownerMtgSearch = await runtime.query<SignVaultSearchResult>(
      'sign.vault.search',
      { question: 'BiMatBienBanCompleted2027', limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerMtgSearch.items.map((x) => x.envelopeId)).toEqual([mtgCompletedEnv.envelopeId]);

    for (const mtgSecret of ['BiMatBienBanCompleted2027', 'BiMatBienBanNull2027']) {
      const adminMtgLeak = await runtime.query<SignVaultSearchResult>(
        'sign.vault.search',
        { question: mtgSecret, limit: 20 },
        { actor: asUser(adminA), orgId: orgA },
      );
      expect(adminMtgLeak.items, mtgSecret).toEqual([]);
    }

    // D) Portfolio summary excludes hr_contract values from memberA while including them for ownerA (using @ludy/l10n-vn toMoney strings).
    const memberPortfolio = await runtime.query<SignVaultPortfolioSummaryResult>(
      'sign.vault.portfolio_summary',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    const ownerPortfolio = await runtime.query<SignVaultPortfolioSummaryResult>(
      'sign.vault.portfolio_summary',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(memberPortfolio.currencyTotals).toEqual([
      {
        currency: 'VND',
        totalValue: '50000000',
        activeValue: '0',
        completedValue: '50000000',
        totalCount: 1,
        activeCount: 0,
        completedCount: 1,
      },
    ]);
    expect(ownerPortfolio.currencyTotals).toEqual([
      {
        currency: 'VND',
        totalValue: '230000000',
        activeValue: '0',
        completedValue: '230000000',
        totalCount: 2,
        activeCount: 0,
        completedCount: 2,
      },
    ]);

    // E) memberVy agent context cannot read envelope_page_text and is refused (42501) by search_vault_page_ids!
    const vyAgentId = randomUUID();
    const vyRunId = randomUUID();
    const vySetupClient = await appPool!.connect();
    try {
      await vySetupClient.query('BEGIN');
      const ownerTok = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
        userId: ownerA,
        orgId: orgA,
        sessionId: null,
        aal: 'aal1',
        mfaAt: null,
      });
      await vySetupClient.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgA, ownerTok]);
      await vySetupClient.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
         VALUES ($1::uuid, $2::uuid, 'kernel.member_vy', 'Vy', 'member_vy', $3::uuid, $3::uuid)`,
        [orgA, vyAgentId, ownerA],
      );
      await vySetupClient.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at, feature)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'sign', 'running', true, now(), now() + interval '1 hour', 'sign.vault_qa')`,
        [orgA, vyRunId, vyAgentId],
      );
      await vySetupClient.query('COMMIT');
    } finally {
      await vySetupClient.query('ROLLBACK').catch(() => {});
      vySetupClient.release();
    }

    const workerClient = await workerPool!.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [
        orgA,
        vyAgentId,
        vyRunId,
      ]);
      const directPages = await workerClient.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_sign.envelope_page_text WHERE org_id = $1::uuid`,
        [orgA],
      );
      expect(Number(directPages.rows[0]?.cnt ?? -1)).toBe(0);
      await expect(
        workerClient.query(`SELECT page_id FROM ludy_sign.search_vault_page_ids('BiMatDoc205', NULL, 20)`),
      ).rejects.toMatchObject({ code: '42501' });
      await workerClient.query('ROLLBACK');
    } finally {
      await workerClient.query('ROLLBACK').catch(() => {});
      workerClient.release();
    }

    // E2) Non-system user actors cannot tamper with envelope_page_text.page_text or insert verified pages directly!
    const tamperClient = await appPool!.connect();
    try {
      await tamperClient.query('BEGIN');
      const ownerTok = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
        userId: ownerA,
        orgId: orgA,
        sessionId: null,
        aal: 'aal1',
        mfaAt: null,
      });
      await tamperClient.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgA, ownerTok]);
      await tamperClient.query('SAVEPOINT sp_tamper');
      let updateRejectedOrEmpty = false;
      try {
        const updateRes = await tamperClient.query(
          `UPDATE ludy_sign.envelope_page_text SET page_text = 'Forged page text' WHERE org_id = $1::uuid AND envelope_id = $2::uuid`,
          [orgA, targetEnv.envelopeId],
        );
        updateRejectedOrEmpty = (updateRes.rowCount ?? 0) === 0;
      } catch (err) {
        expect(err).toMatchObject({ code: '42501' });
        updateRejectedOrEmpty = true;
      }
      expect(updateRejectedOrEmpty).toBe(true);
      await tamperClient.query('ROLLBACK TO SAVEPOINT sp_tamper');
      await expect(
        tamperClient.query(
          `INSERT INTO ludy_sign.envelope_page_text (org_id, envelope_id, doc_index, page_number, page_text) VALUES ($1::uuid, $2::uuid, 1, 9, 'Forged insert')`,
          [orgA, targetEnv.envelopeId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await tamperClient.query('ROLLBACK');
    } finally {
      await tamperClient.query('ROLLBACK').catch(() => {});
      tamperClient.release();
    }
    const untamperedRows = await adminPool!.query<{ page_text: string }>(
      `SELECT page_text FROM ludy_sign.envelope_page_text WHERE org_id = $1::uuid AND envelope_id = $2::uuid ORDER BY doc_index, page_number`,
      [orgA, targetEnv.envelopeId],
    );
    expect(untamperedRows.rows.some((r) => r.page_text === 'Forged page text')).toBe(false);
    expect(untamperedRows.rows.some((r) => r.page_text.includes('BiMatDoc205'))).toBe(true);

    // F) MODULE_OFF via kernel.org.set_app: search_vault_page_ids raises 42501 and Runtime portfolio_summary returns 404 MODULE_OFF.
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'sign', enabled: false },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const appClient = await appPool!.connect();
    try {
      await appClient.query('BEGIN');
      const tok = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
        userId: ownerA,
        orgId: orgA,
        sessionId: null,
        aal: 'aal1',
        mfaAt: null,
      });
      await appClient.query(`SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)`, [orgA, tok]);
      await expect(
        appClient.query(`SELECT page_id FROM ludy_sign.search_vault_page_ids('BiMatDoc205', NULL, 20)`),
      ).rejects.toMatchObject({ code: '42501' });
      await appClient.query('ROLLBACK');
    } finally {
      await appClient.query('ROLLBACK').catch(() => {});
      appClient.release();
    }
    await expect(
      runtime.query('sign.vault.portfolio_summary', {}, { actor: asUser(ownerA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    // G) Idempotent backfill + ludy_kernel.org_purge cleanly removes orgB envelope_page_text rows.
    const backfillAgain = await workerRuntime.execute<{ indexed: boolean; pageCount: number }>(
      'sign.vault.backfill_page_text',
      {
        envelopeId: orgBEnv.envelopeId,
        docIndex: 1,
        sourceSha256: otherOrgFileB.sha256,
        pages: [{ page: 1, text: 'Dieu khoan doc quyen BiMatToChucKhac2027.' }],
      },
      { actor: asSystem('sign-worker'), orgId: orgB },
    );
    expect(backfillAgain).toEqual({ indexed: true, pageCount: 1 });

    const adminClient = await adminPool!.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query('SET LOCAL session_replication_role = replica');
      await adminClient.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid", [orgB]);
      await adminClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, $2, 'user', $3::uuid, 'kernel.org.offboard', $4::uuid, 'ok', $5, '{}'::jsonb),
                ($1::uuid, $6, 'system', NULL, 'kernel.org.export.record', $7::uuid, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [
          orgB,
          new Date(Date.now() - 40 * 86_400_000),
          ownerB,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * 86_400_000),
          randomUUID(),
        ],
      );
      await adminClient.query('COMMIT');

      await adminClient.query('BEGIN');
      await adminClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgB]);
      const purgeRes = await adminClient.query<{ outcome: string }>('SELECT outcome FROM ludy_kernel.org_purge(30)');
      await adminClient.query('COMMIT');
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
    } finally {
      await adminClient.query('ROLLBACK').catch(() => {});
      adminClient.release();
    }

    const leftPages = await adminPool!.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ludy_sign.envelope_page_text WHERE org_id = $1::uuid`,
      [orgB],
    );
    expect(Number(leftPages.rows[0]?.count ?? -1)).toBe(0);
  }, 120_000);
});
