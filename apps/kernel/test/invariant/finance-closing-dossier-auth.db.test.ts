// SPDX-License-Identifier: AGPL-3.0-only
// Authorization, tenancy, and completion-integrity invariants for Closing Dossier PDF (#13539, #13596):
// - Non-owners (admin, member, viewer) get 403 FORBIDDEN on finance.closing_dossier.{source, request, status}.
// - A co-owner gets 403 FORBIDDEN on requester-only finance.closing_dossier.status.
// - Cross-org callers get 404 on finance.closing_dossier.status and 403 LEGAL_ENTITY_NOT_ALLOWED on entity-scoped calls.
// - finance.closing_dossier.{source_system, complete} are strictly system-only (every user role gets 403 FORBIDDEN).
// - Forged storageKey !== tmpKey(orgId, sha256) is rejected with 422 INVALID_STORAGE_KEY.
// - Single-use jobId conflict (409 CONFLICT, case-insensitive) and orphan complete refusal (404).
// - Write-once terminal completion: a late failure cannot overwrite a ready status.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { fileKey, Runtime, tmpKey } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, type ClosingDossierJobStatus } from '@ludy/mod-finance';
import {
  createDbPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'finance.closing_dossier' };
const suite = ADMIN ? describe : describe.skip;

suite('finance.closing_dossier authorization & integrity invariants (#13539, #13596)', () => {
  const dbName = `ludy_inv_closing_dossier_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@closing-dossier-inv.test`,
      name: null,
    });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    pool = createDbPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    const register = (targetPool: pg.Pool) =>
      new Runtime(createDb(targetPool), { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
    rt = register(pool);
    workerRt = register(workerPool);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('enforces owner-only, requester-only, system-only, cross-org RLS, storageKey, jobId, and orphan complete invariants', async () => {
    const ownerA = await person('owner-a');
    const coOwnerA = await person('coowner-a');
    const adminA = await person('admin-a');
    const memberA = await person('member-a');
    const viewerA = await person('viewer-a');
    const ownerB = await person('owner-b');

    const orgA = await createOrg(rt, asUser(ownerA), `DossierInvA ${randomUUID().slice(0, 6)}`);
    const orgB = await createOrg(rt, asUser(ownerB), `DossierInvB ${randomUUID().slice(0, 6)}`);

    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'owner'), ($1, $3, 'admin'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
        [orgA.orgId, coOwnerA, adminA, memberA, viewerA],
      ),
    );

    const entityA = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
            [orgA.orgId],
          )
        ).rows[0]?.id as string,
    );

    const period = '2026-03';
    await rt.execute('finance.period.lock', { month: period, legalEntityId: entityA }, { actor: asUser(ownerA), orgId: orgA.orgId });

    // 1. Non-owner roles (admin, member, viewer) refused 403 on source and request.
    for (const nonOwner of [adminA, memberA, viewerA]) {
      await expect(
        rt.query('finance.closing_dossier.source', { period, legalEntityId: entityA }, { actor: asUser(nonOwner), orgId: orgA.orgId }),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

      await expect(
        rt.execute(
          'finance.closing_dossier.request',
          { jobId: randomUUID(), period, legalEntityId: entityA },
          { actor: asUser(nonOwner), orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    }

    // System actor cannot create a closing dossier request.
    await expect(
      workerRt.execute(
        'finance.closing_dossier.request',
        { jobId: randomUUID(), period, legalEntityId: entityA },
        { actor: SYSTEM, orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    // 2. source_system and complete are strictly system-only (every human role gets 403).
    const sha = 'a'.repeat(64);
    const payloadSha = 'b'.repeat(64);
    const generation = `content:${sha}`;
    const validKeyA = tmpKey(orgA.orgId, sha);

    for (const user of [ownerA, adminA, memberA, viewerA]) {
      await expect(
        rt.query('finance.closing_dossier.source_system', { period, legalEntityId: entityA }, { actor: asUser(user), orgId: orgA.orgId }),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

      await expect(
        rt.execute(
          'finance.closing_dossier.complete',
          {
            jobId: randomUUID(),
            ok: true,
            storageKey: validKeyA,
            generation,
            sha256: sha,
            pageCount: 1,
            bytes: 1024,
            payloadSha256: payloadSha,
            errorCode: null,
          },
          { actor: asUser(user), orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    }

    // 3. Cross-org source and source_system fail closed with 403 LEGAL_ENTITY_NOT_ALLOWED.
    await expect(
      rt.query('finance.closing_dossier.source', { period, legalEntityId: entityA }, { actor: asUser(ownerB), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ status: 403, code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    await expect(
      workerRt.query('finance.closing_dossier.source_system', { period, legalEntityId: entityA }, { actor: SYSTEM, orgId: orgB.orgId }),
    ).rejects.toMatchObject({ status: 403, code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // Positive controls for source & source_system on ownerA / SYSTEM in orgA.
    const srcOwner = await rt.query('finance.closing_dossier.source', { period, legalEntityId: entityA }, { actor: asUser(ownerA), orgId: orgA.orgId });
    expect(srcOwner).toBeDefined();
    const srcSystem = await workerRt.query(
      'finance.closing_dossier.source_system',
      { period, legalEntityId: entityA },
      { actor: SYSTEM, orgId: orgA.orgId },
    );
    expect(srcSystem).toBeDefined();

    // 4. Orphan complete (no matching request) refused with 404.
    const orphanJobId = randomUUID();
    await expect(
      workerRt.execute(
        'finance.closing_dossier.complete',
        {
          jobId: orphanJobId,
          ok: false,
          storageKey: null,
          generation: null,
          sha256: null,
          pageCount: null,
          bytes: null,
          payloadSha256: null,
          errorCode: 'CLOSING_DOSSIER_PDF_FAILED',
        },
        { actor: SYSTEM, orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'CLOSING_DOSSIER_PDF_FAILED' });

    // 5. Valid request from ownerA + single-use jobId conflict (case-insensitive).
    const jobId = randomUUID();
    const created = await rt.execute<{ jobId: string; period: string; legalEntityId: string }>(
      'finance.closing_dossier.request',
      { jobId, period, legalEntityId: entityA },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(created.jobId).toBe(jobId.toLowerCase());

    await expect(
      rt.execute(
        'finance.closing_dossier.request',
        { jobId: jobId.toUpperCase(), period, legalEntityId: entityA },
        { actor: asUser(ownerA), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' });

    // 6. Status access control: non-owners 403, co-owner 403 (requester-only), cross-org 404.
    for (const nonOwner of [adminA, memberA, viewerA]) {
      await expect(
        rt.query('finance.closing_dossier.status', { jobId }, { actor: asUser(nonOwner), orgId: orgA.orgId }),
      ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    }
    await expect(
      rt.query('finance.closing_dossier.status', { jobId }, { actor: asUser(coOwnerA), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(
      rt.query('finance.closing_dossier.status', { jobId }, { actor: asUser(ownerB), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ status: 404, code: 'CLOSING_DOSSIER_PDF_FAILED' });

    // 7. Forged storageKey !== tmpKey(orgId, sha256) rejected with 422 INVALID_STORAGE_KEY.
    const forgedKeys = [tmpKey(orgB.orgId, sha), fileKey(orgA.orgId, sha), `tmp/${orgA.orgId}/${'c'.repeat(64)}`];
    for (const badKey of forgedKeys) {
      await expect(
        workerRt.execute(
          'finance.closing_dossier.complete',
          {
            jobId: created.jobId,
            ok: true,
            storageKey: badKey,
            generation,
            sha256: sha,
            pageCount: 1,
            bytes: 1024,
            payloadSha256: payloadSha,
            errorCode: null,
          },
          { actor: SYSTEM, orgId: orgA.orgId },
        ),
      ).rejects.toMatchObject({ status: 422, code: 'INVALID_STORAGE_KEY' });
    }

    // Cross-org system complete cannot settle orgA's request (404 under orgB RLS).
    await expect(
      workerRt.execute(
        'finance.closing_dossier.complete',
        {
          jobId: created.jobId,
          ok: true,
          storageKey: tmpKey(orgB.orgId, sha),
          generation,
          sha256: sha,
          pageCount: 1,
          bytes: 1024,
          payloadSha256: payloadSha,
          errorCode: null,
        },
        { actor: SYSTEM, orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'CLOSING_DOSSIER_PDF_FAILED' });

    // 8. Valid completion succeeds, requester reads ready, and late failure cannot overwrite ready.
    await workerRt.execute(
      'finance.closing_dossier.complete',
      {
        jobId: created.jobId,
        ok: true,
        storageKey: validKeyA,
        generation,
        sha256: sha,
        pageCount: 2,
        bytes: 2048,
        payloadSha256: payloadSha,
        errorCode: null,
      },
      { actor: SYSTEM, orgId: orgA.orgId },
    );

    const ready = await rt.query<ClosingDossierJobStatus>(
      'finance.closing_dossier.status',
      { jobId },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(ready).toMatchObject({
      status: 'ready',
      jobId: created.jobId,
      period,
      storageKey: validKeyA,
      sha256: sha,
      pageCount: 2,
      bytes: 2048,
    });

    await workerRt.execute(
      'finance.closing_dossier.complete',
      {
        jobId: created.jobId,
        ok: false,
        storageKey: null,
        generation: null,
        sha256: null,
        pageCount: null,
        bytes: null,
        payloadSha256: null,
        errorCode: 'CLOSING_DOSSIER_PDF_FAILED',
      },
      { actor: SYSTEM, orgId: orgA.orgId },
    );

    const stillReady = await rt.query<ClosingDossierJobStatus>(
      'finance.closing_dossier.status',
      { jobId },
      { actor: asUser(ownerA), orgId: orgA.orgId },
    );
    expect(stillReady.status).toBe('ready');

    // 9. Independently verify access: OWNERS on status: a requester who is later demoted to admin
    // must no longer read their own closing dossier job status.
    const coOwnerJobId = randomUUID();
    await rt.execute(
      'finance.closing_dossier.request',
      { jobId: coOwnerJobId, period, legalEntityId: entityA },
      { actor: asUser(coOwnerA), orgId: orgA.orgId },
    );
    const coOwnerPending = await rt.query<ClosingDossierJobStatus>(
      'finance.closing_dossier.status',
      { jobId: coOwnerJobId },
      { actor: asUser(coOwnerA), orgId: orgA.orgId },
    );
    expect(coOwnerPending.status).toBe('pending');

    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.tenant_member SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [
        orgA.orgId,
        coOwnerA,
      ]),
    );
    await expect(
      rt.query('finance.closing_dossier.status', { jobId: coOwnerJobId }, { actor: asUser(coOwnerA), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });
});
