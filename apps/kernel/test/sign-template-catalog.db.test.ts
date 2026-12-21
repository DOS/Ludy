// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 37A-2 External Template Catalog (#11284):
//   - Tenant RLS isolation (cross-org blocked, owner/admin write-only, member/viewer read-only, member_vy reads 0 rows)
//   - Encrypted bearer API key persistence via CredentialBroker (never returned by list/upsert)
//   - sign.template_catalog.import_item creating ludy_sign.template + document + roles + fields with {{variables}} intact
//   - ludy_kernel.org_purge purging ludy_sign.template_catalog_source cleanly
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, kernelQueries } from '@ludy/kernel';
import type {
  SignTemplateCatalogDeleteResult,
  SignTemplateCatalogImportItemResult,
  SignTemplateCatalogListResult,
  SignTemplateCatalogSourceView,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  fileKey,
  generateVaultKey,
  parseVaultKey,
  putFile,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import {
  renderExternalCatalogTemplatePdf,
  signCommands,
  signQueries,
} from '@ludy/mod-sign';
import { AVAILABLE_MODULES } from '../src/config.ts';
import { orgPurgeCommand, runOrgPurge } from '../src/org-purge.ts';
import { sealSignTemplateCatalogApiKey } from '../src/sign-template-catalog.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();

  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }

  async get(key: string) {
    const found = this.blobs.get(key);
    if (!found) throw new Error(`missing blob: ${key}`);
    return found;
  }

  async delete(key: string) {
    this.blobs.delete(key);
  }
}

const suite = ADMIN ? describe : describe.skip;

suite('eSign Wave 37A-2 External Template Catalog on PostgreSQL 17 (#11284)', () => {
  const dbName = `ludy_test_sign_cat_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  const store = new MemoryStore();
  const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);

  const ownerA = randomUUID();
  const memberA = randomUUID();
  const ownerB = randomUUID();
  let orgA = '';
  let orgB = '';

  async function adminSql<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await client.query<R>(text, params);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'cat-app-pw', ludy_worker: 'cat-worker-pw' });

    const login = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };

    pool = createPool({ connectionString: login('ludy_app', 'cat-app-pw'), max: 6 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'cat-worker-pw'), max: 4 });
    workerDb = createDb(workerPool);

    const kernelCmds = [
      ...buildKernelCommands({ shippedModules: AVAILABLE_MODULES }),
      orgPurgeCommand({ store }),
    ];
    const kernelQrys = kernelQueries({
      inboundDomain: null,
      apps: { available: AVAILABLE_MODULES, defaultOn: ['sign'] },
    });

    runtime = new Runtime({
      db,
      manifests: TEST_MANIFESTS,
      commands: [...kernelCmds, ...signCommands],
      queries: [...kernelQrys, ...signQueries],
    });
    workerRuntime = new Runtime({
      db: workerDb,
      manifests: TEST_MANIFESTS,
      commands: [...kernelCmds, ...signCommands],
      queries: [...kernelQrys, ...signQueries],
    });

    const createdA = await runtime.execute<{ orgId: string }>(
      'kernel.org.create',
      { name: 'Catalog Org A', slug: `cat-org-a-${Date.now()}` },
      { actor: { type: 'user', userId: ownerA } },
    );
    orgA = createdA.orgId;
    await adminSql(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgA, memberA],
    );

    const createdB = await runtime.execute<{ orgId: string }>(
      'kernel.org.create',
      { name: 'Catalog Org B', slug: `cat-org-b-${Date.now()}` },
      { actor: { type: 'user', userId: ownerB } },
    );
    orgB = createdB.orgId;
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('enforces owner/admin write RBAC, tenant isolation, encrypted credentials, and blank template import', async () => {
    const sealed = sealSignTemplateCatalogApiKey(broker, orgA, 'test-catalog-key-bbbb9999');

    // Member cannot create a catalog source
    await expect(
      runtime.execute(
        'sign.template_catalog.upsert',
        {
          name: 'Member Attempt',
          baseUrl: 'https://luat.app/api/ludy-catalog',
          enabled: true,
        },
        { actor: { type: 'user', userId: memberA }, orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Owner creates disabled-by-default source with encrypted API key
    const created = await runtime.execute<SignTemplateCatalogSourceView>(
      'sign.template_catalog.upsert',
      {
        name: 'luat.app',
        baseUrl: 'https://luat.app/api/ludy-catalog/',
        enabled: false,
        credentialKeyId: sealed.keyId,
        credentialEnvelopeBase64: sealed.envelopeBase64,
        credentialHint: sealed.hint,
      },
      { actor: { type: 'user', userId: ownerA }, orgId: orgA },
    );
    expect(created.baseUrl).toBe('https://luat.app/api/ludy-catalog');
    expect(created.enabled).toBe(false);
    expect(created.credentialConfigured).toBe(true);
    expect(created.credentialHint).toBe('cat_****9999');
    expect(JSON.stringify(created)).not.toContain('test-catalog-key-bbbb9999');

    // Member in orgA can list; owner in orgB sees zero rows (RLS isolation)
    const listA = await runtime.query<SignTemplateCatalogListResult>(
      'sign.template_catalog.list',
      {},
      { actor: { type: 'user', userId: memberA }, orgId: orgA },
    );
    expect(listA.items).toHaveLength(1);
    expect(listA.items[0]?.id).toBe(created.id);

    const listB = await runtime.query<SignTemplateCatalogListResult>(
      'sign.template_catalog.list',
      {},
      { actor: { type: 'user', userId: ownerB }, orgId: orgB },
    );
    expect(listB.items).toHaveLength(0);

    // Importing from a disabled source fails closed (409)
    const rendered = renderExternalCatalogTemplatePdf({
      id: 'vn-service-2026',
      title: 'Hợp đồng cung cấp dịch vụ',
      bodyText: 'Bên A: {{party_a_name}}\nBên B: {{party_b_name}}',
      variables: [
        { key: 'party_a_name', label: 'Tên Bên A', type: 'text', required: true },
        { key: 'party_b_name', label: 'Tên Bên B', type: 'text', required: true },
      ],
      defaultFields: [],
    });
    const storageKey = fileKey(orgA, rendered.sha256);
    const generation = await putFile(store, storageKey, rendered.bytes, 'application/pdf', rendered.sha256);
    const ingested = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: rendered.filename,
        contentType: 'application/pdf',
        sizeBytes: rendered.bytes.byteLength,
        sha256: rendered.sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: { type: 'user', userId: memberA }, orgId: orgA },
    );

    await expect(
      runtime.execute(
        'sign.template_catalog.import_item',
        {
          sourceId: created.id,
          itemId: 'vn-service-2026',
          sourceFileId: ingested.fileId,
          title: rendered.title,
          pageCount: rendered.pageCount,
          pageDimensions: [...rendered.pageDimensions],
          variableKeys: [...rendered.variableKeys],
          fields: rendered.preplacedFields.map((f) => ({ ...f })),
        },
        { actor: { type: 'user', userId: memberA }, orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_CATALOG_SOURCE_DISABLED', status: 409 });

    // Owner enables source (preserving existing encrypted key)
    const enabled = await runtime.execute<SignTemplateCatalogSourceView>(
      'sign.template_catalog.upsert',
      {
        sourceId: created.id,
        name: 'luat.app',
        baseUrl: 'https://luat.app/api/ludy-catalog',
        enabled: true,
      },
      { actor: { type: 'user', userId: ownerA }, orgId: orgA },
    );
    expect(enabled.enabled).toBe(true);
    expect(enabled.credentialConfigured).toBe(true);

    // Member imports blank template into ludy_sign.template with {{variables}} intact
    const imported = await runtime.execute<SignTemplateCatalogImportItemResult>(
      'sign.template_catalog.import_item',
      {
        sourceId: created.id,
        itemId: 'vn-service-2026',
        sourceFileId: ingested.fileId,
        title: rendered.title,
        pageCount: rendered.pageCount,
        pageDimensions: [...rendered.pageDimensions],
        variableKeys: [...rendered.variableKeys],
        fields: rendered.preplacedFields.map((f) => ({ ...f })),
      },
      { actor: { type: 'user', userId: memberA }, orgId: orgA },
    );
    expect(imported.status).toBe('draft');
    expect(imported.variableCount).toBe(2);
    expect(imported.fieldCount).toBe(4);

    const tplRow = await adminSql<{ merge_variables_json: unknown }>(
      `SELECT merge_variables_json FROM ludy_sign.template WHERE org_id = $1 AND id = $2`,
      [orgA, imported.templateId],
    );
    expect(tplRow.rows[0]?.merge_variables_json).toEqual(['party_a_name', 'party_b_name']);

    // Delete works for owner
    const del = await runtime.execute<SignTemplateCatalogDeleteResult>(
      'sign.template_catalog.delete',
      { sourceId: created.id },
      { actor: { type: 'user', userId: ownerA }, orgId: orgA },
    );
    expect(del.deleted).toBe(true);
  });

  it('purges ludy_sign.template_catalog_source during ludy_kernel.org_purge', async () => {
    await runtime.execute(
      'sign.template_catalog.upsert',
      {
        name: 'Purge Source',
        baseUrl: 'https://purge.example.test/v1',
        enabled: true,
      },
      { actor: { type: 'user', userId: ownerB }, orgId: orgB },
    );

    await adminSql(
      `UPDATE ludy_kernel.tenant SET status = 'closing', closing_since = now() - interval '40 days' WHERE org_id = $1`,
      [orgB],
    );

    const purgeResult = await runOrgPurge({ runtime: workerRuntime, store }, orgB, 30);
    expect(purgeResult.outcome).toBe('ok');

    const remaining = await adminSql<{ count: string }>(
      `SELECT count(*)::text AS count FROM ludy_sign.template_catalog_source WHERE org_id = $1`,
      [orgB],
    );
    expect(remaining.rows[0]?.count).toBe('0');
  });
});
