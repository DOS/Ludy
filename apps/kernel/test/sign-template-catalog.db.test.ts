// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 37A-2 External Template Catalog (#11284):
//   - Tenant RLS isolation (cross-org blocked, owner/admin write-only, member/viewer read-only)
//   - Encrypted bearer API key persistence via CredentialBroker (never returned by list/upsert, cleared on baseUrl change)
//   - sign.template_catalog.import_item creating ludy_sign.template + document + roles + fields
//   - ludy_kernel.org_purge purging ludy_sign.template_catalog_source cleanly
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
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
  signAiCommands,
  signAiQueries,
  signCommands,
  signQueries,
} from '@ludy/mod-sign';
import { createAuthenticator } from '../src/auth.ts';
import { AVAILABLE_MODULES, loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { orgPurgeCommand, runOrgPurge } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { sealSignTemplateCatalogApiKey } from '../src/sign-template-catalog.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-sign-catalog-11284-0123456789';
const ISSUER = 'crove-auth';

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

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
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
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();
  const broker = new CredentialVault([parseVaultKey(generateVaultKey())]);

  const ownerA: Account = { subject: randomUUID(), email: 'owner-a@cat.test', session: randomUUID(), userId: '' };
  const memberA: Account = { subject: randomUUID(), email: 'member-a@cat.test', session: randomUUID(), userId: '' };
  const viewerA: Account = { subject: randomUUID(), email: 'viewer-a@cat.test', session: randomUUID(), userId: '' };
  const ownerB: Account = { subject: randomUUID(), email: 'owner-b@cat.test', session: randomUUID(), userId: '' };
  let orgA = { slug: '', orgId: '' };
  let orgB = { slug: '', orgId: '' };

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

  async function tokenFor(who: Account): Promise<string> {
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal2',
      is_anonymous: false,
      amr: [{ method: 'totp', timestamp: Math.floor(Date.now() / 1000) }],
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setSubject(who.subject)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc<T>(
    path: string,
    who: Account,
    json: unknown,
    orgSlug: string | null,
  ): Promise<{ status: number; body: T }> {
    const jwt = await tokenFor(who);
    const headers: Record<string, string> = {
      authorization: `Bearer ${jwt}`,
      'content-type': 'application/json',
    };
    if (orgSlug) headers['x-ludy-org'] = orgSlug;
    const res = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ json: json ?? {} }),
    });
    const parsed = (await res.json()) as { json?: T };
    return { status: res.status, body: (parsed.json ?? parsed) as T };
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
      apps: {
        shipped: AVAILABLE_MODULES,
        deployment: AVAILABLE_MODULES,
        entitlements: async () => AVAILABLE_MODULES,
      },
    });

    runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
    })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: [...signCommands, ...signAiCommands], queries: [...signQueries, ...signAiQueries] });

    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: [...signCommands, ...signAiCommands], queries: [...signQueries, ...signAiQueries] });

    const config = loadConfig({
      DATABASE_URL: login('ludy_app', 'cat-app-pw'),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const authenticate = createAuthenticator(config, db);

    app = createHttpApp({
      config,
      pool,
      runtime,
      store,
      authenticate,
      aiEnabled: false,
      channels: {
        broker,
        sandbox: true,
        wakeResolve: async (host: string) => {
          if (host === 'private.example.test') return [{ address: '10.0.0.1', family: 4 }];
          return [{ address: '93.184.216.34', family: 4 }];
        },
      },
    });

    for (const who of [ownerA, memberA, viewerA, ownerB]) {
      const me = await rpc<{ userId: string }>('me/get', who, undefined, null);
      expect(me.status).toBe(200);
      who.userId = me.body.userId;
    }

    const createdA = await rpc<{ slug: string; orgId: string }>(
      'org/create',
      ownerA,
      { name: 'Catalog Org A', idempotencyKey: randomUUID() },
      null,
    );
    expect(createdA.status).toBe(200);
    orgA = createdA.body;

    await adminSql(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'),
              ($1::uuid, $3::uuid, 'viewer')`,
      [orgA.orgId, memberA.userId, viewerA.userId],
    );

    const createdB = await rpc<{ slug: string; orgId: string }>(
      'org/create',
      ownerB,
      { name: 'Catalog Org B', idempotencyKey: randomUUID() },
      null,
    );
    expect(createdB.status).toBe(200);
    orgB = createdB.body;
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces owner/admin write RBAC, SSRF check, tenant isolation, encrypted credentials, and blank template import', async () => {
    const ownerActor = { type: 'user' as const, userId: ownerA.userId, sessionId: ownerA.session, aal: 'aal2' as const };
    const memberActor = { type: 'user' as const, userId: memberA.userId, sessionId: memberA.session, aal: 'aal2' as const };
    const ownerBActor = { type: 'user' as const, userId: ownerB.userId, sessionId: ownerB.session, aal: 'aal2' as const };

    // Member cannot create a catalog source (403)
    const memberAttempt = await rpc(
      'sign/templateCatalog/upsert',
      memberA,
      { name: 'Member Attempt', baseUrl: 'https://luat.app/api/ludy-catalog', enabled: true },
      orgA.slug,
    );
    expect(memberAttempt.status).toBe(403);

    // Private IP URL rejected at RPC edge
    const privateAttempt = await rpc(
      'sign/templateCatalog/upsert',
      ownerA,
      { name: 'Private SSRF', baseUrl: 'https://private.example.test/api', enabled: true },
      orgA.slug,
    );
    expect(privateAttempt.status).toBe(422);

    // Owner creates disabled-by-default source with encrypted API key
    const baseUrl = 'https://luat.app/api/ludy-catalog';
    const sealed = sealSignTemplateCatalogApiKey(broker, orgA.orgId, baseUrl, 'test-catalog-key-bbbb9999');
    const created = await runtime.execute<SignTemplateCatalogSourceView>(
      'sign.template_catalog.upsert',
      {
        name: 'luat.app',
        baseUrl: `${baseUrl}/`,
        enabled: false,
        credentialKeyId: sealed.keyId,
        credentialEnvelopeBase64: sealed.envelopeBase64,
        credentialHint: sealed.hint,
      },
      { actor: ownerActor, orgId: orgA.orgId },
    );
    expect(created.baseUrl).toBe(baseUrl);
    expect(created.enabled).toBe(false);
    expect(created.credentialConfigured).toBe(true);
    expect(created.credentialHint).toBe('cat_****9999');
    expect(JSON.stringify(created)).not.toContain('test-catalog-key-bbbb9999');

    // Member in orgA can list; owner in orgB sees zero rows (RLS isolation)
    const listA = await runtime.query<SignTemplateCatalogListResult>(
      'sign.template_catalog.list',
      {},
      { actor: memberActor, orgId: orgA.orgId },
    );
    expect(listA.items).toHaveLength(1);
    expect(listA.items[0]?.id).toBe(created.id);

    const listB = await runtime.query<SignTemplateCatalogListResult>(
      'sign.template_catalog.list',
      {},
      { actor: ownerBActor, orgId: orgB.orgId },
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
    const storageKey = fileKey(orgA.orgId, rendered.sha256);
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
      { actor: memberActor, orgId: orgA.orgId },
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
        { actor: memberActor, orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_CATALOG_SOURCE_DISABLED', status: 409 });

    // Viewer cannot call import_item RPC (blocked before outbound fetch)
    const viewerImport = await rpc(
      'sign/templateCatalog/import_item',
      viewerA,
      { sourceId: created.id, itemId: 'vn-service-2026' },
      orgA.slug,
    );
    expect(viewerImport.status).toBe(403);

    // Owner enables source (preserving existing encrypted key when baseUrl is unchanged)
    const enabled = await runtime.execute<SignTemplateCatalogSourceView>(
      'sign.template_catalog.upsert',
      {
        sourceId: created.id,
        name: 'luat.app',
        baseUrl,
        enabled: true,
      },
      { actor: ownerActor, orgId: orgA.orgId },
    );
    expect(enabled.enabled).toBe(true);
    expect(enabled.credentialConfigured).toBe(true);

    // Changing baseUrl without a new key automatically clears the previous provider's credential
    const moved = await runtime.execute<SignTemplateCatalogSourceView>(
      'sign.template_catalog.upsert',
      {
        sourceId: created.id,
        name: 'luat.app v2',
        baseUrl: 'https://v2.luat.app/api/ludy-catalog',
        enabled: true,
      },
      { actor: ownerActor, orgId: orgA.orgId },
    );
    expect(moved.credentialConfigured).toBe(false);
    expect(moved.credentialHint).toBeNull();

    // Member imports blank template into ludy_sign.template with preplaced fields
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
      { actor: memberActor, orgId: orgA.orgId },
    );
    expect(imported.status).toBe('draft');
    expect(imported.variableCount).toBe(2);
    expect(imported.fieldCount).toBe(4);

    const fieldCountRow = await adminSql<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_sign.template_field WHERE org_id = $1::uuid AND template_id = $2::uuid`,
      [orgA.orgId, imported.templateId],
    );
    expect(fieldCountRow.rows[0]?.cnt).toBe(4);

    const outboxRow = await adminSql<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_kernel.outbox_event
       WHERE org_id = $1::uuid AND type = 'sign.template.inspect_queued' AND payload ->> 'templateId' = $2`,
      [orgA.orgId, imported.templateId],
    );
    expect(outboxRow.rows[0]?.cnt).toBe(1);

    // Delete works for owner
    const del = await runtime.execute<SignTemplateCatalogDeleteResult>(
      'sign.template_catalog.delete',
      { sourceId: created.id },
      { actor: ownerActor, orgId: orgA.orgId },
    );
    expect(del.deleted).toBe(true);
  });

  it('purges ludy_sign.template_catalog_source during ludy_kernel.org_purge', async () => {
    const ownerBActor = { type: 'user' as const, userId: ownerB.userId, sessionId: ownerB.session, aal: 'aal2' as const };
    await runtime.execute(
      'sign.template_catalog.upsert',
      {
        name: 'Purge Source',
        baseUrl: 'https://purge.example.test/v1',
        enabled: true,
      },
      { actor: ownerBActor, orgId: orgB.orgId },
    );

    const dayMs = 24 * 60 * 60 * 1000;
    const purgeSetup = new pg.Client({ connectionString: adminUrl });
    await purgeSetup.connect();
    try {
      await purgeSetup.query('BEGIN');
      await purgeSetup.query('SET LOCAL session_replication_role = replica');
      await purgeSetup.query(
        `UPDATE ludy_kernel.tenant SET apps_off = '{}', status = 'offboarding' WHERE org_id = $1::uuid`,
        [orgB.orgId],
      );
      await purgeSetup.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [
          orgB.orgId,
          new Date(Date.now() - 40 * dayMs),
          ownerB.userId,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await purgeSetup.query('COMMIT');
    } finally {
      await purgeSetup.end();
    }

    const purgeLogs: string[] = [];
    const purgeCode = await runOrgPurge(
      { runtime: workerRuntime, minDays: 30, log: (l) => purgeLogs.push(l), error: (l) => purgeLogs.push(l) },
      [orgB.orgId, '--reason', 'Owner offboarded sign catalog test org'],
    );
    expect(purgeCode, purgeLogs.join('\n')).toBe(0);

    const remaining = await adminSql<{ count: number }>(
      `SELECT count(*)::int AS count FROM ludy_sign.template_catalog_source WHERE org_id = $1::uuid`,
      [orgB.orgId],
    );
    expect(remaining.rows[0]?.count).toBe(0);
  });
});
