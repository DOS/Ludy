// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariant suite for HR document vault upload isolation (#14515 Option B):
// - Real HTTP upload path (createHttpApp POST /api/files + staged /api/files/uploads + /complete)
// - Dedicated purpose 'hr_self_document' maps to source 'hr_evidence' for active linked employees only
// - 'hr_evidence' stays strictly owner/admin-only (403 for linked active member)
// - Unlinked member, ended/inactive employee member, viewer, and extension token get 403 before storing bytes
// - Org with hr app disabled gets 404 on hr_self_document
// - Staged upload pairing rejects any mismatch involving hr_self_document / hr_evidence (400 INVALID_PURPOSE)
// - Zero kernel.file.ingested outbox events emitted and absent from kernel.files.recent for all roles
// - Owning employee and in-scope HR manager read 200 (pre-attach self-submit + post-attach kernel.file.get)
// - Non-HR peer employee and viewer get 404
// - Downgraded ex-admin member gets 404 on another employee's attached and detached (previous_file_ids) files
// - Duplicate byte conflict returns 409 FILE_SOURCE_CONFLICT for member uploading another user's hr_evidence bytes
// - Full PDPL erasure tombstones current and replaced hr_self_document vault files (404 for owner, admin, member, system)
// - Direct pg_proc & security boundary verification for ludy_hr.is_file_attached_to_other_employee(uuid)
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { localDateInTimeZone, ORG_HEADER, type HrEmployeeErased, type HrWritten } from '@ludy/kernel-contract';
import {
  BlobNotFoundError,
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import type { AuthUser } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { enterUser } from './fixtures/context-token.ts';
import {
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const AUTH_SECRET = randomBytes(32).toString('base64url');

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeMemoryBlobStore(): {
  store: BlobStore;
  blobs: Map<string, Uint8Array>;
  staged: Map<string, Uint8Array>;
} {
  const blobs = new Map<string, Uint8Array>();
  const staged = new Map<string, Uint8Array>();
  const store: BlobStore = {
    put: async (key, bytes) => {
      const copy = new Uint8Array(bytes);
      blobs.set(key, copy);
      return `content:${sha256Hex(copy)}`;
    },
    get: async (key) => {
      const hit = blobs.get(key);
      if (!hit) throw new BlobNotFoundError(key);
      return hit;
    },
    delete: async (key) => {
      blobs.delete(key);
      staged.delete(key);
    },
    direct: {
      presignUpload: async (stagingKey, maxBytes) => ({
        url: `https://staging.invalid/${stagingKey}`,
        fields: { key: stagingKey },
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        maxBytes,
      }),
      presignDownload: async () => null,
      readStaged: async (stagingKey) => {
        const hit = staged.get(stagingKey);
        if (!hit) throw new BlobNotFoundError(stagingKey);
        return { bytes: hit, sha256: sha256Hex(hit) };
      },
    },
  };
  return { store, blobs, staged };
}

suite('HR document vault real upload isolation and ex-admin helper invariants (#14515 Option B)', () => {
  const dbName = `ludy_inv_hr_vault_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  let ids: DbIdentifiers;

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
  const SYSTEM = { type: 'system' as const, component: 'hr-vault-inv-test' };

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr-vault-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hrvault.test`,
        name,
      });
    const owner = await person('owner', 'Vault Owner');
    const admin = await person('admin', 'Vault HR Admin');
    const staffA = await person('staffa', 'Alice Vault');
    const staffB = await person('staffb', 'Bob Vault');
    const unlinked = await person('unlinked', 'Unlinked Member');
    const endedMember = await person('ended', 'Ended Employee');
    const viewer = await person('viewer', 'Vault Viewer');

    const { orgId, slug } = await createOrg(rt, asUser(owner), `Org Inv HR Vault ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'viewer')`,
      [orgId, admin, staffA, staffB, unlinked, endedMember, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, slug, owner, admin, staffA, staffB, unlinked, endedMember, viewer, exec, query };
  }

  function makeApp(store: BlobStore, userMap: Map<string, AuthUser>) {
    return createHttpApp({
      config: loadConfig({
        DATABASE_URL: 'postgres://localhost/x',
        AUTH_JWT_SECRET: AUTH_SECRET,
        AUTH_ISSUER: 'crove-auth',
        WEB_DIST: '/nonexistent',
      }),
      runtime: rt,
      store,
      authenticate: async (header) => {
        const token = header?.replace(/^Bearer\s+/i, '') ?? '';
        const hit = userMap.get(token);
        if (!hit) throw new Error(`Unknown test token: ${token}`);
        return hit;
      },
      pool: appPool,
      aiEnabled: false,
    });
  }

  const authUserOf = (userId: string, email: string): AuthUser => ({
    userId,
    email,
    name: email,
    aal: 'aal1',
    sessionId: randomUUID(),
    mfaAt: null,
  });

  async function asSealedUser<T>(orgId: string, userId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, userId, orgId);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  beforeAll(async () => {
    const rootPool = createRawPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'test-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 });

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
      entitlements: async () => ['full'],
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });

    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createRawPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('pins SECURITY DEFINER, STABLE, search_path, and solely ludy_tenant direct EXECUTE on ludy_hr.is_file_attached_to_other_employee(uuid)', async () => {
    const fnSig = 'ludy_hr.is_file_attached_to_other_employee(uuid)';
    const { rows: [proc] } = await adminPool.query<{
      prosecdef: boolean;
      provolatile: string;
      proconfig: string[] | null;
      result_type: string;
      pub_exec: boolean;
      auth_reader_exec: boolean;
      prober_exec: boolean;
      reporter_exec: boolean;
      tenant_exec: boolean;
      app_exec: boolean;
      worker_exec: boolean;
    }>(
      `SELECT p.prosecdef,
              p.provolatile,
              p.proconfig,
              pg_catalog.pg_get_function_result(p.oid) AS result_type,
              pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
              pg_catalog.has_function_privilege($2, p.oid, 'EXECUTE') AS auth_reader_exec,
              pg_catalog.has_function_privilege($3, p.oid, 'EXECUTE') AS prober_exec,
              pg_catalog.has_function_privilege($4, p.oid, 'EXECUTE') AS reporter_exec,
              pg_catalog.has_function_privilege($5, p.oid, 'EXECUTE') AS tenant_exec,
              pg_catalog.has_function_privilege($6, p.oid, 'EXECUTE') AS app_exec,
              pg_catalog.has_function_privilege($7, p.oid, 'EXECUTE') AS worker_exec
         FROM pg_catalog.pg_proc p
        WHERE p.oid = pg_catalog.to_regprocedure($1::text)::oid`,
      [
        fnSig,
        ids.role('auth_reader'),
        ids.role('prober'),
        ids.role('reporter'),
        ids.role('tenant'),
        ids.role('app'),
        ids.role('worker'),
      ],
    );

    expect(proc).toEqual({
      prosecdef: true,
      provolatile: 's',
      proconfig: ['search_path=pg_catalog, pg_temp'],
      result_type: 'boolean',
      pub_exec: false,
      auth_reader_exec: false,
      prober_exec: false,
      reporter_exec: false,
      tenant_exec: true,
      app_exec: true, // inherited via ludy_tenant
      worker_exec: true, // inherited via ludy_tenant
    });

    const directAcl = await adminPool.query<{ grantee: string; grantable: boolean }>(
      `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee, a.is_grantable AS grantable
         FROM pg_catalog.pg_proc p
         CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
         LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE p.oid = pg_catalog.to_regprocedure($1::text)::oid
          AND a.privilege_type = 'EXECUTE'
          AND a.grantee <> p.proowner
        ORDER BY 1`,
      [fnSig],
    );
    expect(directAcl.rows.map((r) => [r.grantee, r.grantable])).toEqual([[ids.role('tenant'), false]]);
  });

  it('isolates real HTTP hr_self_document uploads from Finance AI, recent files, other members, and erases them on PDPL erase', async () => {
    const o = await setupOrg();
    const today = localDateInTimeZone(new Date(), 'UTC');
    const empA = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Alice Vault',
        jobTitle: 'Accountant',
        employment: { effectiveFrom: '2025-01-10', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
      },
      asMfa(o.owner),
    );
    const empB = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Bob Vault',
        jobTitle: 'Operator',
        employment: { effectiveFrom: '2025-01-10', contractType: 'indefinite', region: 'I', baseWage: '12000000' },
      },
      asMfa(o.owner),
    );
    const empEnded = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Ended Employee',
        jobTitle: 'Former Operator',
        employment: { effectiveFrom: '2024-01-10', contractType: 'indefinite', region: 'I', baseWage: '11000000' },
      },
      asMfa(o.owner),
    );
    const empAId = empA.employeeId as string;
    const empBId = empB.employeeId as string;
    const empEndedId = empEnded.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: o.staffA }, asMfa(o.owner));
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: o.staffB }, asMfa(o.owner));
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empEndedId, userId: o.endedMember }, asMfa(o.owner));
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empEndedId, endedOn: today });

    const { store, blobs, staged } = makeMemoryBlobStore();
    const tokens = new Map<string, AuthUser>([
      ['tok-owner', authUserOf(o.owner, 'owner@hrvault.test')],
      ['tok-admin', authUserOf(o.admin, 'admin@hrvault.test')],
      ['tok-staffa', authUserOf(o.staffA, 'staffa@hrvault.test')],
      ['tok-staffa-ext', {
        ...authUserOf(o.staffA, 'staffa@hrvault.test'),
        extension: {
          tokenId: randomUUID(),
          orgId: o.orgId,
          userId: o.staffA,
          scopes: ['meetings'],
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          client: 'extension',
        },
      }],
      ['tok-staffb', authUserOf(o.staffB, 'staffb@hrvault.test')],
      ['tok-unlinked', authUserOf(o.unlinked, 'unlinked@hrvault.test')],
      ['tok-ended', authUserOf(o.endedMember, 'ended@hrvault.test')],
      ['tok-viewer', authUserOf(o.viewer, 'viewer@hrvault.test')],
    ]);
    const app = makeApp(store, tokens);

    const postDirect = (token: string, purpose: string, bytes: Uint8Array<ArrayBuffer>, filename: string) => {
      const form = new FormData();
      form.append('purpose', purpose);
      form.append('file', new File([bytes], filename, { type: 'application/octet-stream' }));
      return app.request('/api/files', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, [ORG_HEADER]: o.slug },
        body: form,
      });
    };

    // 1. hr_evidence stays strictly owner/admin-only via HTTP even for linked active member.
    const cccd1 = new Uint8Array([...new TextEncoder().encode('%PDF-1.4 cccd-1-'), ...randomBytes(16)]);
    const cccd2 = new Uint8Array([...new TextEncoder().encode('%PDF-1.4 cccd-2-'), ...randomBytes(16)]);
    expect((await postDirect('tok-staffa', 'hr_evidence', cccd1, 'cccd-1.pdf')).status).toBe(403);

    // 2. Unlinked member, ended employee member, viewer, and extension token are rejected BEFORE writing bytes to storage.
    const blobsBeforeDenied = blobs.size;
    expect((await postDirect('tok-unlinked', 'hr_self_document', cccd1, 'unlinked.pdf')).status).toBe(403);
    expect((await postDirect('tok-ended', 'hr_self_document', cccd1, 'ended.pdf')).status).toBe(403);
    expect((await postDirect('tok-viewer', 'hr_self_document', cccd1, 'viewer.pdf')).status).toBe(403);
    expect((await postDirect('tok-staffa-ext', 'hr_self_document', cccd1, 'ext.pdf')).status).toBe(403);
    expect(blobs.size).toBe(blobsBeforeDenied);

    // 3. Real HTTP direct upload for linked active member succeeds and stores as source = 'hr_evidence'.
    const up1Res = await postDirect('tok-staffa', 'hr_self_document', cccd1, 'cccd-1.pdf');
    expect(up1Res.status).toBe(200);
    const up1 = ((await up1Res.json()) as { files: Array<{ fileId: string; duplicate: boolean }> }).files[0]!;
    expect(up1.duplicate).toBe(false);

    // Staged upload path (begin -> stage bytes -> complete) also succeeds for hr_self_document.
    const beginRes = await app.request('/api/files/uploads', {
      method: 'POST',
      headers: { authorization: 'Bearer tok-staffa', [ORG_HEADER]: o.slug, 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'hr_self_document' }),
    });
    expect(beginRes.status).toBe(200);
    const grant = (await beginRes.json()) as { uploadId: string; fields: Record<string, string> };
    staged.set(grant.fields.key!, cccd2);
    const completeRes = await app.request(`/api/files/uploads/${grant.uploadId}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-staffa', [ORG_HEADER]: o.slug, 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'cccd-2.pdf', purpose: 'hr_self_document' }),
    });
    expect(completeRes.status).toBe(200);
    const up2 = (await completeRes.json()) as { fileId: string; duplicate: boolean };
    expect(up2.duplicate).toBe(false);

    // Role check blocks member completing hr_self_document grant as hr_evidence (403);
    // admin exercises the staged pairing mismatch check (400 INVALID_PURPOSE).
    const badBegin = await app.request('/api/files/uploads', {
      method: 'POST',
      headers: { authorization: 'Bearer tok-staffa', [ORG_HEADER]: o.slug, 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'hr_self_document' }),
    });
    const badGrant = (await badBegin.json()) as { uploadId: string; fields: Record<string, string> };
    staged.set(badGrant.fields.key!, cccd2);
    const badComplete = await app.request(`/api/files/uploads/${badGrant.uploadId}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-staffa', [ORG_HEADER]: o.slug, 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'cccd-2.pdf', purpose: 'hr_evidence' }),
    });
    expect(badComplete.status).toBe(403);

    const adminBegin = await app.request('/api/files/uploads', {
      method: 'POST',
      headers: { authorization: 'Bearer tok-admin', [ORG_HEADER]: o.slug, 'content-type': 'application/json' },
      body: JSON.stringify({ purpose: 'hr_evidence' }),
    });
    const adminGrant = (await adminBegin.json()) as { uploadId: string; fields: Record<string, string> };
    staged.set(adminGrant.fields.key!, cccd2);
    const adminMismatch = await app.request(`/api/files/uploads/${adminGrant.uploadId}/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-admin', [ORG_HEADER]: o.slug, 'content-type': 'application/json' },
      body: JSON.stringify({ filename: 'cccd-2.pdf', purpose: 'hr_self_document' }),
    });
    expect(adminMismatch.status).toBe(400);
    expect(await adminMismatch.json()).toMatchObject({ code: 'INVALID_PURPOSE' });

    // 4. Verify stored source = 'hr_evidence', zero kernel.file.ingested events, and absent from kernel.files.recent.
    for (const fileId of [up1.fileId, up2.fileId]) {
      const { rows: [fRow] } = await adminPool.query<{ source: string; upload_entity_id: string | null }>(
        `SELECT source, upload_entity_id FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
        [o.orgId, fileId],
      );
      expect(fRow?.source).toBe('hr_evidence');
      expect(fRow?.upload_entity_id).toBeTruthy();

      const { rows: [ev] } = await adminPool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = 'kernel.file.ingested' AND payload->>'fileId' = $2`,
        [o.orgId, fileId],
      );
      expect(Number(ev?.n ?? 0)).toBe(0);
    }

    for (const u of [o.owner, o.admin, o.staffA, o.staffB, o.viewer]) {
      const recent = await o.query<Array<{ id: string }>>(u, 'kernel.files.recent', {});
      expect(recent.some((r) => r.id === up1.fileId || r.id === up2.fileId)).toBe(false);
    }

    // 5. Attach up1 then replace with up2 via hr.self.employee_document.submit.
    const selfDoc = await o.exec<{ documentId: string }>(o.staffA, 'hr.self.employee_document.submit', {
      documentKind: 'cccd_id',
      title: 'CCCD Front',
      issuedOn: today,
      fileId: up1.fileId,
    });
    await o.exec(o.staffA, 'hr.self.employee_document.submit', {
      documentId: selfDoc.documentId,
      documentKind: 'cccd_id',
      title: 'CCCD Front v2',
      issuedOn: today,
      fileId: up2.fileId,
    });

    // Owning employee (staffA), owner, and admin read 200; staffB, unlinked, and viewer get 404.
    for (const allowed of [o.owner, o.admin, o.staffA]) {
      await expect(o.query(allowed, 'kernel.file.get', { id: up2.fileId })).resolves.toMatchObject({
        id: up2.fileId,
        source: 'hr_evidence',
      });
    }
    for (const denied of [o.staffB, o.unlinked, o.viewer]) {
      await expect(o.query(denied, 'kernel.file.get', { id: up2.fileId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
      });
    }

    // 6. Member re-uploading exact same bytes as an admin-uploaded hr_evidence file gets 409 FILE_SOURCE_CONFLICT.
    const adminBytes = new Uint8Array([...new TextEncoder().encode('%PDF-1.4 admin-only-'), ...randomBytes(16)]);
    const adminUpRes = await postDirect('tok-admin', 'hr_evidence', adminBytes, 'admin-only.pdf');
    expect(adminUpRes.status).toBe(200);
    const conflictRes = await postDirect('tok-staffa', 'hr_self_document', adminBytes, 'probe.pdf');
    expect(conflictRes.status).toBe(409);

    // 7. PDPL erasure tombstones BOTH current (up2) and replaced (up1) vault files.
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empAId, endedOn: today });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET ended_on = '2010-01-01' WHERE org_id = $1 AND id = $2`,
      [o.orgId, empAId],
    );
    await o.exec<HrEmployeeErased>(o.owner, 'hr.payroll.employee.erase', { employeeId: empAId }, asMfa(o.owner));

    for (const erasedId of [up1.fileId, up2.fileId]) {
      const { rows: [tomb] } = await adminPool.query<{ erased_at: Date | null }>(
        `SELECT erased_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
        [o.orgId, erasedId],
      );
      expect(tomb?.erased_at).toBeInstanceOf(Date);
      for (const u of [o.owner, o.admin, o.staffA, o.staffB, o.viewer]) {
        await expect(o.query(u, 'kernel.file.get', { id: erasedId })).rejects.toMatchObject({
          code: 'NOT_FOUND',
          status: 404,
        });
      }
      await expect(
        workerRt.query('kernel.file.get', { id: erasedId }, { actor: SYSTEM, orgId: o.orgId }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    }
  });

  it('blocks downgraded ex-admin member from reading another employee attached or detached hr_evidence file and enforces app gate / NULL fail-closed', async () => {
    const o = await setupOrg();
    const today = localDateInTimeZone(new Date(), 'UTC');
    const empA = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Ex Admin Staff',
        jobTitle: 'Specialist',
        employment: { effectiveFrom: '2025-01-10', contractType: 'indefinite', region: 'I', baseWage: '14000000' },
      },
      asMfa(o.owner),
    );
    const empB = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Target Staff B',
        jobTitle: 'Specialist',
        employment: { effectiveFrom: '2025-01-10', contractType: 'indefinite', region: 'I', baseWage: '14000000' },
      },
      asMfa(o.owner),
    );
    const empAId = empA.employeeId as string;
    const empBId = empB.employeeId as string;
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: o.admin }, asMfa(o.owner));
    await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: o.staffB }, asMfa(o.owner));

    const { rows: [defaultLe] } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
      [o.orgId],
    );
    const makeEv = async (label: string) => {
      const bytes = new TextEncoder().encode(`%PDF-1.4 ${label}-${randomUUID()}`);
      const sha256 = sha256Hex(bytes);
      return rt.execute<{ fileId: string }>(
        'kernel.file.ingest',
        {
          filename: `${label}.pdf`,
          contentType: 'application/pdf',
          sizeBytes: bytes.byteLength,
          sha256,
          storageKey: `org/${o.orgId}/${sha256}`,
          generation: `content:${sha256}`,
          source: 'hr_evidence',
          legalEntityId: defaultLe!.id,
        },
        { actor: asUser(o.admin), orgId: o.orgId },
      );
    };

    const attachedToB = await makeEv('ex-admin-attached-b');
    const detachedFromB = await makeEv('ex-admin-detached-b');
    const ownDoc = await makeEv('ex-admin-own-doc');

    await o.exec(o.admin, 'hr.employee_document.upsert', {
      employeeId: empBId,
      documentKind: 'cccd_id',
      title: 'Target B Active ID',
      issuedOn: today,
      fileId: attachedToB.fileId,
    });
    const tempDocB = await o.exec<{ documentId: string }>(o.admin, 'hr.employee_document.upsert', {
      employeeId: empBId,
      documentKind: 'health_check',
      title: 'Target B Detached Health',
      issuedOn: today,
      fileId: detachedFromB.fileId,
    });
    await o.exec(o.admin, 'hr.employee_document.upsert', {
      documentId: tempDocB.documentId,
      employeeId: empBId,
      documentKind: 'health_check',
      title: 'Target B Detached Health',
      issuedOn: today,
      fileId: null,
    });

    // Downgrade admin -> member while still linked to active empA in the SAME legal entity.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`,
      [o.orgId, o.admin],
    );

    // Ex-admin gets 404 on BOTH attached and detached (previous_file_ids) files of empB.
    await expect(o.query(o.admin, 'kernel.file.get', { id: attachedToB.fileId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    await expect(o.query(o.admin, 'kernel.file.get', { id: detachedFromB.fileId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    // Ex-admin may still read their own unattached upload in their own entity.
    await expect(o.query(o.admin, 'kernel.file.get', { id: ownDoc.fileId })).resolves.toMatchObject({
      id: ownDoc.fileId,
    });

    // Direct SQL checks on helper: NULL fails closed (true), unsealed, mcp_*, member_vy & other-user probes fail 42501.
    const nullRes = await asSealedUser(o.orgId, o.admin, (c) =>
      c.query<{ attached: boolean }>('SELECT ludy_hr.is_file_attached_to_other_employee(NULL::uuid) AS attached'),
    );
    expect(nullRes.rows[0]?.attached).toBe(true);
    await expect(
      appPool.query('SELECT ludy_hr.is_file_attached_to_other_employee($1::uuid)', [ownDoc.fileId]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asSealedUser(o.orgId, o.staffB, (c) =>
        c.query('SELECT ludy_hr.is_file_attached_to_other_employee($1::uuid)', [ownDoc.fileId]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    for (const kind of ['mcp_company', 'mcp_member', 'member_vy'] as const) {
      const c = await adminPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(
          `SELECT ludy_kernel.ctx_write(pg_catalog.jsonb_build_object(
            'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid,
            'role', 'member', 'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb, 'kind', $3::text
          ))`,
          [o.orgId, o.admin, kind],
        );
        await c.query(`SET LOCAL ROLE "${ids.role('tenant')}"`);
        await expect(
          c.query('SELECT ludy_hr.is_file_attached_to_other_employee($1::uuid)', [ownDoc.fileId]),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    }

    // Turning off the 'hr' app makes hr_self_document return 404 and denies member read on employee_document.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'hr') WHERE org_id = $1`,
      [o.orgId],
    );
    await expect(o.exec(o.staffB, 'kernel.file.upload.begin', { purpose: 'hr_self_document' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
    await expect(o.query(o.staffB, 'kernel.file.get', { id: attachedToB.fileId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    });
  });
});
