// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 15a (#7353, Refs #3318):
//   - Normalized Folders (create, rename, delete preserving envelopes, case-insensitive duplicate 409)
//   - Filing completed/sealed envelopes without tripping ludy_sign.envelope_guard()
//   - Per-user Starred envelopes isolation + viewer star permission
//   - Strict hr_contract visibility isolation in sign.folder.list counts & sign.envelope.list
//   - sign.envelope.list filters (folderId, unfiled, starredOnly, search with %/_ escaping, offset/limit, totalCount/hasMore)
//   - Recipient initials projection (Vietnamese-safe, routing_order sorted, zero email/phone/OTP PII)
//   - ludy_kernel.org_purge cleanup + PERSONAL_DATA_COLUMNS coverage
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  PERSONAL_DATA_COLUMNS,
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { SignFolderCreateResult, SignFolderListResult } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  computeRecipientInitials,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('eSign Slice 15a recipient initials & privacy registry (#7353)', () => {
  it('computes Vietnamese-safe 1-2 character initials from display names', () => {
    expect(computeRecipientInitials('Nguyễn Văn An')).toBe('NA');
    expect(computeRecipientInitials('Đặng Thị Bích')).toBe('ĐB');
    expect(computeRecipientInitials('Trần Minh')).toBe('TM');
    expect(computeRecipientInitials('Linh')).toBe('LI');
    expect(computeRecipientInitials('   ')).toBe('?');
  });

  it('registers PERSONAL_DATA_COLUMNS for folder, envelope_folder, and envelope_star', () => {
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.folder.name']).toMatchObject({ kind: 'name', handling: 'keep_org' });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.folder.color']).toMatchObject({ handling: 'not_personal' });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.folder.created_by']).toMatchObject({ handling: 'not_personal' });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_folder.assigned_by']).toMatchObject({ handling: 'not_personal' });
    expect(PERSONAL_DATA_COLUMNS['ludy_sign.envelope_star.user_id']).toMatchObject({ handling: 'not_personal' });
  });
});

suite('eSign Slice 15a normalized Folders, Starred & recipient initials on PostgreSQL 17 (#7353)', () => {
  const dbName = `ludy_test_sign_folders_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-folders-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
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
      { actor: asUser(actorUserId), orgId },
    );
    return { fileId, sha256, storageKey, generation };
  }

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
    actorUserId: string,
    orgId: string,
    title: string,
    sourceKind: 'standalone' | 'hr_contract' = 'standalone',
  ): Promise<string> {
    const pdf = await ingestPdf(actorUserId, orgId, `${title}-${randomUUID()}`);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'sequential',
        sourceKind,
        ...(sourceKind !== 'standalone' ? { sourceId: randomUUID() } : {}),
        sourceFileId: pdf.fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );
    return created.envelopeId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's15a-app-pw', ludy_worker: 's15a-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's15a-app-pw'), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's15a', subject: 'ownerA', email: 'ownera@s15a.test', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 's15a', subject: 'memberA', email: 'membera@s15a.test', name: 'Member A' });
    viewerA = await upsertIdentity(appDb, { issuer: 's15a', subject: 'viewerA', email: 'viewera@s15a.test', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's15a', subject: 'ownerB', email: 'ownerb@s15a.test', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Folders A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Folders B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'),
              ($1::uuid, $3::uuid, 'viewer')`,
      [orgA, memberA, viewerA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('supports folder CRUD, duplicate conflict, completed/sealed filing, per-user stars, visibility isolation, search/pagination, recipient initials, and org_purge', async () => {
    // 1. Viewer cannot create a folder
    await expect(
      runtime.execute('sign.folder.create', { name: 'Forbidden Folder' }, { actor: asUser(viewerA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Create folders + duplicate case-insensitive conflict
    const salesFolder = await runtime.execute<SignFolderCreateResult>(
      'sign.folder.create',
      { name: '  Sales 100%  ', color: 'emerald' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(salesFolder.name).toBe('Sales 100%');
    expect(salesFolder.color).toBe('emerald');

    await expect(
      runtime.execute('sign.folder.create', { name: 'sales 100%' }, { actor: asUser(memberA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_FOLDER_DUPLICATE', status: 409 });

    const archiveFolder = await runtime.execute<SignFolderCreateResult>(
      'sign.folder.create',
      { name: 'Archive', color: 'slate' },
      { actor: asUser(memberA), orgId: orgA },
    );

    // Rename folder
    const renamed = await runtime.execute<{ id: string; name: string; color: string | null }>(
      'sign.folder.rename',
      { folderId: salesFolder.id, name: 'Contracts Q4', color: 'blue' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(renamed.name).toBe('Contracts Q4');
    expect(renamed.color).toBe('blue');

    // 3. Create envelopes: one standalone with signers (later marked completed/sealed), one standalone unfiled, one restricted hr_contract
    const envMain = await createEnvelope(ownerA, orgA, 'HD_100%_KhachHang Alpha');
    const envUnfiled = await createEnvelope(ownerA, orgA, 'NDA Beta Partner');
    const envHr = await createEnvelope(ownerA, orgA, 'HR Salary Contract Secret', 'hr_contract');

    // Add 2 signers + 1 CC to envMain so we verify recipient initials & zero PII leakage
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId: envMain,
        roleLabel: 'Bên A',
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Nguyễn Văn An',
        email: 'an.secret@example.test',
        phone: '+84901234567',
        deliveryMode: 'email',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId: envMain,
        roleLabel: 'Bên B',
        routingOrder: 2,
        signerRole: 'approver',
        name: 'Đặng Thị Bích',
        email: 'bich.secret@example.test',
        deliveryMode: 'email',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId: envMain,
        roleLabel: 'CC',
        routingOrder: 3,
        signerRole: 'cc',
        name: 'CC Observer',
        email: 'cc@example.test',
        deliveryMode: 'email',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Mark envMain as completed + sealed via adminReplica so ludy_sign.envelope_guard() would reject any UPDATE to ludy_sign.envelope
    const sealedPdf = await ingestPdf(ownerA, orgA, 'sealed-main');
    await adminReplica(
      `UPDATE ludy_sign.envelope
          SET status = 'completed',
              inspect_status = 'passed',
              seal_status = 'sealed',
              sealed_file_id = $3::uuid,
              sealed_storage_key = $4,
              sealed_generation = $5,
              sealed_sha256 = $6,
              completed_at = now()
        WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, envMain, sealedPdf.fileId, sealedPdf.storageKey, sealedPdf.generation, sealedPdf.sha256],
    );

    // 4. Filing a completed/sealed envelope succeeds without tripping envelope_guard()!
    const filedMain = await runtime.execute<{ envelopeId: string; folderId: string | null; folderName: string | null }>(
      'sign.envelope.folder_set',
      { envelopeId: envMain, folderId: salesFolder.id },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(filedMain).toEqual({
      envelopeId: envMain,
      folderId: salesFolder.id,
      folderName: 'Contracts Q4',
    });

    // Owner files the restricted HR contract into the same folder & stars it
    await runtime.execute(
      'sign.envelope.folder_set',
      { envelopeId: envHr, folderId: salesFolder.id },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.star_set',
      { envelopeId: envHr, starred: true },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Cross-tenant folder ID rejected (404)
    const folderB = await runtime.execute<SignFolderCreateResult>(
      'sign.folder.create',
      { name: 'Org B Folder' },
      { actor: asUser(ownerB), orgId: orgB },
    );
    await expect(
      runtime.execute(
        'sign.envelope.folder_set',
        { envelopeId: envMain, folderId: folderB.id },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_FOLDER_NOT_FOUND', status: 404 });

    // 5. Star per-user isolation + viewer can star readable envelopes
    await runtime.execute(
      'sign.envelope.star_set',
      { envelopeId: envMain, starred: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.envelope.star_set',
      { envelopeId: envUnfiled, starred: true },
      { actor: asUser(viewerA), orgId: orgA },
    );

    // Member cannot access or star/file restricted HR envelope (404 parity)
    await expect(
      runtime.execute(
        'sign.envelope.folder_set',
        { envelopeId: envHr, folderId: archiveFolder.id },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });
    await expect(
      runtime.execute(
        'sign.envelope.star_set',
        { envelopeId: envHr, starred: true },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    // 6. sign.folder.list visibility-filtered counts
    const ownerFolders = await runtime.query<SignFolderListResult>('sign.folder.list', {}, { actor: asUser(ownerA), orgId: orgA });
    expect(ownerFolders.unfiledCount).toBe(1); // envUnfiled
    expect(ownerFolders.starredCount).toBe(2); // envMain + envHr
    expect(ownerFolders.items.find((f) => f.id === salesFolder.id)?.envelopeCount).toBe(2); // envMain + envHr

    const memberFolders = await runtime.query<SignFolderListResult>('sign.folder.list', {}, { actor: asUser(memberA), orgId: orgA });
    expect(memberFolders.unfiledCount).toBe(1); // envUnfiled
    expect(memberFolders.starredCount).toBe(0); // Member A starred nothing (Owner A's stars isolated)
    expect(memberFolders.items.find((f) => f.id === salesFolder.id)?.envelopeCount).toBe(1); // ONLY envMain; envHr hidden!

    const viewerFolders = await runtime.query<SignFolderListResult>('sign.folder.list', {}, { actor: asUser(viewerA), orgId: orgA });
    expect(viewerFolders.starredCount).toBe(1); // envUnfiled
    expect(viewerFolders.items.find((f) => f.id === salesFolder.id)?.envelopeCount).toBe(1);

    // 7. sign.envelope.list filters, search (%/_ escaping), pagination, and recipient initials (zero PII)
    const ownerList = await runtime.query<{
      items: Array<{
        id: string;
        folderId?: string | null;
        folderName?: string | null;
        starred?: boolean;
        recipients?: Array<Record<string, unknown>>;
      }>;
      totalCount?: number;
      hasMore?: boolean;
    }>('sign.envelope.list', { folderId: salesFolder.id }, { actor: asUser(ownerA), orgId: orgA });
    expect(ownerList.totalCount).toBe(2);
    expect(ownerList.hasMore).toBe(false);

    const mainItem = ownerList.items.find((i) => i.id === envMain);
    expect(mainItem).toBeDefined();
    expect(mainItem?.folderId).toBe(salesFolder.id);
    expect(mainItem?.folderName).toBe('Contracts Q4');
    expect(mainItem?.starred).toBe(true);
    expect(mainItem?.recipients).toEqual([
      { displayName: 'Nguyễn Văn An', initials: 'NA', status: 'waiting', signerRole: 'signer', viewedAt: null, signedAt: null },
      { displayName: 'Đặng Thị Bích', initials: 'ĐB', status: 'waiting', signerRole: 'approver', viewedAt: null, signedAt: null },
    ]);
    for (const r of mainItem?.recipients ?? []) {
      expect(Object.keys(r).sort()).toEqual(['displayName', 'initials', 'signedAt', 'signerRole', 'status', 'viewedAt']);
    }

    // Member A sees only envMain in salesFolder, starred: false
    const memberFolderList = await runtime.query<{ items: Array<{ id: string; starred?: boolean }>; totalCount?: number }>(
      'sign.envelope.list',
      { folderId: salesFolder.id },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(memberFolderList.totalCount).toBe(1);
    expect(memberFolderList.items.map((i) => i.id)).toEqual([envMain]);
    expect(memberFolderList.items[0]?.starred).toBe(false);

    // unfiled filter
    const unfiledList = await runtime.query<{ items: Array<{ id: string }> }>(
      'sign.envelope.list',
      { unfiled: true },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(unfiledList.items.map((i) => i.id)).toEqual([envUnfiled]);

    // starredOnly filter
    const viewerStarred = await runtime.query<{ items: Array<{ id: string }> }>(
      'sign.envelope.list',
      { starredOnly: true },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(viewerStarred.items.map((i) => i.id)).toEqual([envUnfiled]);

    // search with escaped % and _ literals
    const searchLiteral = await runtime.query<{ items: Array<{ id: string }> }>(
      'sign.envelope.list',
      { search: '100%_khach' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(searchLiteral.items.map((i) => i.id)).toEqual([envMain]);

    // offset & limit pagination
    const page1 = await runtime.query<{ items: Array<{ id: string }>; totalCount?: number; hasMore?: boolean }>(
      'sign.envelope.list',
      { limit: 1, offset: 0 },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(page1.totalCount).toBe(2);
    expect(page1.items.length).toBe(1);
    expect(page1.hasMore).toBe(true);

    // 8. Deleting a folder preserves its envelopes (cascades envelope_folder only)
    const deletedFolder = await runtime.execute<{ folderId: string; deleted: boolean }>(
      'sign.folder.delete',
      { folderId: salesFolder.id },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(deletedFolder).toEqual({ folderId: salesFolder.id, deleted: true });

    const afterDeleteList = await runtime.query<{ items: Array<{ id: string; folderId?: string | null }> }>(
      'sign.envelope.list',
      { unfiled: true },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(afterDeleteList.items.map((i) => i.id).sort()).toEqual([envMain, envUnfiled].sort());

    // 9. Re-file envMain into archiveFolder, then verify ludy_kernel.org_purge deletes folder, envelope_folder, and envelope_star cleanly
    await runtime.execute(
      'sign.envelope.folder_set',
      { envelopeId: envMain, folderId: archiveFolder.id },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminReplica(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [orgA]);
    await adminPool!.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
       VALUES
         ($1::uuid, now() - interval '45 days', 'user', $2::uuid, 'kernel.org.offboard', $3::uuid, 'ok', $5, '{}'::jsonb),
         ($1::uuid, now() - interval '40 days', 'system', NULL, 'kernel.org.export.record', $4::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
      [orgA, ownerA, randomUUID(), randomUUID(), '0'.repeat(64)],
    );
    const purgeClient = await adminPool!.connect();
    try {
      await purgeClient.query('BEGIN');
      await purgeClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      const p = await purgeClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(p.rows[0]?.outcome).toBe('ok');
      expect(p.rows[0]?.counts.deleted['ludy_sign.folder']).toBe(1);
      expect(p.rows[0]?.counts.deleted['ludy_sign.envelope_folder']).toBe(1);
      expect(p.rows[0]?.counts.deleted['ludy_sign.envelope_star']).toBe(3);
      await purgeClient.query('COMMIT');
    } catch (error) {
      await purgeClient.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      purgeClient.release();
    }

    const remainingFolders = await adminPool!.query(`SELECT id FROM ludy_sign.folder WHERE org_id = $1::uuid`, [orgA]);
    expect(remainingFolders.rows).toEqual([]);
  });
});
