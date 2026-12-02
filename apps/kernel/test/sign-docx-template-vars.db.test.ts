// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 7a-1 PG17 + crove-extract sandbox tests (#5436):
// - Split-run {{var_key}} extraction in docx_to_pdf and retention via sign_template_docx file source
// - Cross-user unattached sign_template_docx isolation (can_read_sign_file)
// - Refusal of template direct links & public hub resolution when merge_variables_json is non-empty
// - Instantiation merge rendering via outbox ('sign.docx_merge.queued') + worker crove-extract('docx_merge_to_pdf')
//   with {{signature}} injection neutralization and mandatory pre-send review (autoSend blocked)
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createExtractApp } from '@ludy/extract';
import { createExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { SignDocxConvertHttpResponse } from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  LocalDiskStore,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { runSignDocxConvertJob, runSignDocxMergeJob, type SignDocxMergeJob } from '../src/sign-docx-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { enterUser } from './context-token.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function buildZip(entries: Array<{ name: string; data: string }>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.from(entry.data, 'utf8');
    const body = deflateRawSync(raw);
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(raw) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.byteLength, 18);
    local.writeUInt32LE(raw.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.byteLength, 20);
    central.writeUInt32LE(raw.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.byteLength + name.byteLength + body.byteLength;
  }
  const cdSize = centrals.reduce((sum, b) => sum + b.byteLength, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, eocd]));
}

function buildDocx(bodyXml: string): Uint8Array {
  return buildZip([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    },
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`,
    },
  ]);
}

suite('eSign Slice 7a-1: native .docx template merge variables and isolation (#5436)', () => {
  const dbName = `ludy_test_sign_docx_vars_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  let blobDir: string;
  let store: LocalDiskStore;

  const extractApp = createExtractApp();
  const realExtractClient = createExtractClient({
    url: 'http://crove-extract.local',
    fetch: (async (input, init) => Promise.resolve(extractApp.request(input instanceof Request ? input : new Request(input, init)))) as typeof fetch,
  });

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const person = (roleName: 'owner' | 'member' | 'member2') =>
      upsertIdentity(createDb(pool), {
        issuer: 'sign-docx-vars',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@signdocxvars.test`,
        name: roleName,
      });
    const owner = await person('owner');
    const member = await person('member');
    const member2 = await person('member2');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `SignDocxVars ${tag}`);
    await withAdmin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`, [
        orgId,
        member,
        member2,
      ]),
    );
    return { orgId, slug, owner, member, member2 };
  }

  function makeHttp(o: Awaited<ReturnType<typeof setupOrg>>) {
    const nowS = Math.floor(Date.now() / 1000);
    const users = new Map<string, AuthUser>(
      [o.owner, o.member, o.member2].map(
        (id) => [id, { userId: id, email: '', name: null, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: nowS }] as const,
      ),
    );
    const app = createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-sign-docx-vars-0123',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store,
      authenticate: async (header) => {
        const token = String(header ?? '').replace('Bearer ', '');
        const user = users.get(token);
        if (!user) throw new DomainError('UNAUTHENTICATED', 401, 'unauthenticated');
        return user;
      },
      pool,
      aiEnabled: false,
      signDocxWaitMs: 0,
    });

    const postDocx = async (token: string, bytes: Uint8Array, filename: string) => {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(bytes)], { type: DOCX_MIME }), filename);
      const res = await app.request('/api/sign/convert-docx', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'x-ludy-org': o.slug },
        body: form,
      });
      return { status: res.status, body: (await res.json()) as SignDocxConvertHttpResponse & Record<string, unknown> };
    };

    const pollDocx = async (token: string, jobId: string) => {
      const res = await app.request(`/api/sign/convert-docx/${jobId}`, {
        headers: { authorization: `Bearer ${token}`, 'x-ludy-org': o.slug },
      });
      return { status: res.status, body: (await res.json()) as SignDocxConvertHttpResponse & Record<string, unknown> };
    };

    return { postDocx, pollDocx };
  }

  beforeAll(async () => {
    blobDir = mkdtempSync(join(tmpdir(), 'ludy-sign-docx-vars-blobs-'));
    store = new LocalDiskStore(blobDir);
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();
    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appConn = new URL(adminUrl);
    appConn.username = 'ludy_app';
    appConn.password = 'test-app-pw';
    appUrl = appConn.toString();
    const workerConn = new URL(adminUrl);
    workerConn.username = 'ludy_worker';
    workerConn.password = 'test-worker-pw';

    pool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerConn.toString(), max: 2 });
    const registry = {
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...signQueries],
    };
    rt = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register(registry);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    rmSync(blobDir, { recursive: true, force: true });
    if (ADMIN) {
      const rootDb = new pg.Client({ connectionString: ADMIN });
      await rootDb.connect();
      await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootDb.end();
    }
  });

  it('persists source .docx variables, isolates unattached files, blocks direct links & public hub, and merges safely', async () => {
    const o = await setupOrg();
    const http = makeHttp(o);
    const docxBytes = buildDocx(
      [
        '<w:p><w:r><w:t>Hợp đồng cho </w:t></w:r><w:r><w:t>{{comp</w:t></w:r><w:r><w:t>any_name}}</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>MST: {{tax_code}}</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>Đại diện ký: {{signature, r1}}</w:t></w:r></w:p>',
      ].join(''),
    );

    const up = await http.postDocx(o.member, docxBytes, 'hop-dong-bien.docx');
    expect(up.status).toBe(202);
    if (up.body.status !== 'pending') throw new Error('expected pending');

    const queued = await withAdmin((c) =>
      c.query<{ payload: { jobId: string; storageKey: string; sha256: string; sizeBytes: number } }>(
        `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'sign.docx_convert_queued' AND payload ->> 'jobId' = $2`,
        [o.orgId, up.body.jobId],
      ),
    );
    await runSignDocxConvertJob(
      { runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'docx_convert', ...queued.rows[0]!.payload },
    );

    const polled = await http.pollDocx(o.member, up.body.jobId);
    expect(polled.status).toBe(200);
    if (polled.body.status !== 'completed') throw new Error('expected completed');
    expect(polled.body.detectedVariables).toEqual(['company_name', 'tax_code']);
    expect(polled.body.sourceDocxFileId).toBeTruthy();

    // Unattached sign_template_docx file is invisible to other workspace members until attached to a template.
    await expect(
      rt.query('kernel.file.get', { id: polled.body.sourceDocxFileId }, { actor: asUser(o.member2), orgId: o.orgId }),
    ).rejects.toMatchObject({ status: 404 });

    const created = await rt.execute<{ templateId: string; inspectStatus: string }>(
      'sign.template.create',
      {
        title: 'Mẫu hợp đồng Word có biến',
        sourceFileId: polled.body.fileId,
        sourceDocxFileId: polled.body.sourceDocxFileId!,
        sourceDocxSha256: polled.body.sourceDocxSha256,
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    // Once attached to a template, workspace members can inspect the template and read its variables.
    const detail = await rt.query<{ template: { sourceDocxFileId: string | null; mergeVariables: string[]; inspectStatus: string } }>(
      'sign.template.get',
      { templateId: created.templateId },
      { actor: asUser(o.member2), orgId: o.orgId },
    );
    expect(detail.template.sourceDocxFileId).toBe(polled.body.sourceDocxFileId);
    expect(detail.template.mergeVariables).toEqual(['company_name', 'tax_code']);

    // Mark template inspected & configure 1 non-CC role + signature field, then activate.
    await workerRt.execute(
      'sign.template.inspect_complete',
      {
        templateId: created.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595.28, heightPt: 841.89, rotation: 0 }],
        detectedTags: [],
      },
      { actor: { type: 'system', component: 'sign.worker' }, orgId: o.orgId },
    );
    const rolesRes = await rt.execute<{ roles: Array<{ id: string; roleKey: string }> }>(
      'sign.template.roles_set',
      {
        templateId: created.templateId,
        roles: [{ roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khách hàng', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: false }],
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await rt.execute(
      'sign.template.fields_set',
      {
        templateId: created.templateId,
        fields: [{ templateRoleId: rolesRes.roles[0]!.id, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true }],
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await rt.execute('sign.template.update', { templateId: created.templateId, status: 'active' }, { actor: asUser(o.member), orgId: o.orgId });

    // Direct links and Public Hub ARE allowed on single-role .docx templates with sourceDocxFileId (#6092).
    const allowedDirect = await rt.execute<{ enabled: boolean; listedOnPublicHub: boolean }>(
      'sign.template.direct_link_set',
      { templateId: created.templateId, enabled: true, listedOnPublicHub: true },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(allowedDirect.enabled).toBe(true);
    expect(allowedDirect.listedOnPublicHub).toBe(true);
    await rt.execute(
      'sign.template.direct_link_set',
      { templateId: created.templateId, enabled: false, listedOnPublicHub: false },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    // Direct links and Public Hub remain refused when merge_variables_json is non-empty WITHOUT source_docx_file_id (TS + SQL).
    const pdfFileRow = await withAdmin((c) =>
      c.query<{ storage_key: string; generation: string; sha256: string }>(
        `SELECT storage_key, generation, sha256 FROM ludy_kernel.file WHERE org_id = $1 AND id = $2`,
        [o.orgId, polled.body.fileId],
      ),
    );
    const noDocxTpl = await withAdmin((c) =>
      c.query<{ id: string }>(
        `INSERT INTO ludy_sign.template (org_id, title, routing_mode, source_file_id, source_storage_key, source_generation, source_sha256, merge_variables_json, inspect_status, page_count, status, created_by)
         VALUES ($1, 'PDF-only merge var block', 'sequential', $2, $3, $4, $5, '["company_name"]'::jsonb, 'passed', 1, 'active', $6)
         RETURNING id`,
        [
          o.orgId,
          polled.body.fileId,
          pdfFileRow.rows[0]!.storage_key,
          pdfFileRow.rows[0]!.generation,
          pdfFileRow.rows[0]!.sha256,
          o.member,
        ],
      ),
    );
    const noDocxTplId = noDocxTpl.rows[0]!.id;
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_sign.template_role (org_id, template_id, role_key, signer_role, role_label, routing_order)
         VALUES ($1, $2, 'r1', 'signer', 'Khách hàng', 1)`,
        [o.orgId, noDocxTplId],
      ),
    );
    await expect(
      rt.execute('sign.template.direct_link_set', { templateId: noDocxTplId, enabled: true, listedOnPublicHub: true }, { actor: asUser(o.member), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'SIGN_DIRECT_LINK_MERGE_VARS_UNSUPPORTED', status: 422 });

    const tenantClient = await pool.connect();
    try {
      await tenantClient.query('BEGIN');
      await enterUser(tenantClient, o.member, o.orgId);
      await tenantClient.query('SET LOCAL ROLE ludy_tenant');
      await expect(
        tenantClient.query(
          `SELECT ludy_sign.template_direct_link_set_v3($1::uuid, true, false, $2, NULL, NULL, true, true)`,
          [noDocxTplId, 'a'.repeat(64)],
        ),
      ).rejects.toThrow(/SIGN_DIRECT_LINK_MERGE_VARS_UNSUPPORTED/);
    } finally {
      await tenantClient.query('ROLLBACK').catch(() => {});
      tenantClient.release();
    }

    // Direct resolve & public hub return null / not_found even if an orphaned direct_link row existed on a template without source_docx_file_id.
    const tokenSha = 'b'.repeat(64);
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_sign.template_direct_link (org_id, template_id, token_sha256, enabled, listed_on_public_hub, created_by)
         VALUES ($1, $2, $3, true, true, $4)`,
        [o.orgId, noDocxTplId, tokenSha, o.member],
      ),
    );
    const hubRes = await withAdmin((c) =>
      c.query<{ res: unknown }>(`SELECT ludy_sign.public_hub_list($1) AS res`, [o.slug]),
    );
    expect(hubRes.rows[0]?.res).toBeNull();
    const resolveRes = await withAdmin((c) =>
      c.query<{ res: unknown }>(`SELECT ludy_sign.public_direct_resolve($1, NULL) AS res`, [tokenSha]),
    );
    expect(resolveRes.rows[0]?.res).toBeNull();

    // autoSend is blocked on merge templates so humans review the merged PDF first.
    await expect(
      rt.execute(
        'sign.template.instantiate',
        {
          templateId: created.templateId,
          autoSend: true,
          recipients: [{ roleKey: 'r1', name: 'Nguyễn Văn A' }],
          mergeValues: { company_name: 'Công ty ABC', tax_code: '0101234567' },
        },
        { actor: asUser(o.member), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MERGE_REVIEW_REQUIRED', status: 409 });

    // Reserved signing tag keys and unknown keys fail validation synchronously in instantiate.
    await expect(
      rt.execute(
        'sign.template.instantiate',
        {
          templateId: created.templateId,
          autoSend: false,
          recipients: [{ roleKey: 'r1', name: 'Nguyễn Văn A' }],
          mergeValues: { signature: 'bad', company_name: 'Công ty ABC' },
        },
        { actor: asUser(o.member), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 422 });

    await expect(
      rt.execute(
        'sign.template.instantiate',
        {
          templateId: created.templateId,
          autoSend: false,
          recipients: [{ roleKey: 'r1', name: 'Nguyễn Văn A' }],
          mergeValues: { unknown_key: 'bad' },
        },
        { actor: asUser(o.member), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_INVALID_MERGE_VARIABLE', status: 422 });

    // Instantiating draft queues sign.docx_merge.queued; worker renders PDF and neutralizes injected {{signature, r2}}.
    const inst = await rt.execute<{ envelopeId: string; status: string }>(
      'sign.template.instantiate',
      {
        templateId: created.templateId,
        autoSend: false,
        recipients: [{ roleKey: 'r1', name: 'Nguyễn Văn A' }],
        mergeValues: {
          company_name: 'Công ty {{signature, r2}} ABC',
          tax_code: '0101234567',
        },
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(inst.status).toBe('draft');

    // Plain inspect_complete and work_recovery_candidates must not preempt pending docx_merge.
    const recRows = await workerPool.query<{ work_kind: string; envelope_id: string }>(
      `SELECT work_kind, envelope_id
       FROM ludy_sign.work_recovery_candidates(now() + interval '1 hour', 50, $1::uuid)`,
      [o.orgId],
    );
    expect(recRows.rows.some((r) => r.envelope_id === inst.envelopeId)).toBe(false);

    const earlyInspect = await workerRt.execute<{ inspectStatus: string }>(
      'sign.envelope.inspect_complete',
      {
        envelopeId: inst.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595.28, heightPt: 841.89, rotation: 0 }],
        detectedTags: [],
      },
      { actor: { type: 'system', component: 'sign.worker' }, orgId: o.orgId },
    );
    expect(earlyInspect.inspectStatus).toBe('pending');

    const mergeOutbox = await withAdmin((c) =>
      c.query<{ payload: Omit<SignDocxMergeJob, 'orgId' | 'targetKind'> }>(
        `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'sign.docx_merge.queued' AND payload ->> 'envelopeId' = $2`,
        [o.orgId, inst.envelopeId],
      ),
    );
    expect(mergeOutbox.rows).toHaveLength(1);

    // Pending recovery query finds the pending docx_merge envelope (used on sign re-enable after skipped_app_off).
    const pendingRecoveries = await workerRt.query<Array<Omit<SignDocxMergeJob, 'orgId' | 'targetKind'>>>(
      'sign.docx_merge.pending',
      {},
      { actor: { type: 'system', component: 'sign.docx_merge' }, orgId: o.orgId },
    );
    expect(pendingRecoveries.map((r) => r.envelopeId)).toContain(inst.envelopeId);

    const mergeDone = await runSignDocxMergeJob(
      { runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'docx_merge', ...mergeOutbox.rows[0]!.payload },
    );
    expect(mergeDone.status).toBe('completed');

    const afterRecoveries = await workerRt.query<Array<Omit<SignDocxMergeJob, 'orgId' | 'targetKind'>>>(
      'sign.docx_merge.pending',
      {},
      { actor: { type: 'system', component: 'sign.docx_merge' }, orgId: o.orgId },
    );
    expect(afterRecoveries.map((r) => r.envelopeId)).not.toContain(inst.envelopeId);

    const envRow = await withAdmin((c) =>
      c.query<{
        inspect_status: string;
        source_sha256: string;
        detected_tags_json: Array<{ fieldType: string; roleKey: string }>;
        pending_merge_values_json: unknown;
      }>(
        `SELECT inspect_status, source_sha256, detected_tags_json, pending_merge_values_json
         FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2`,
        [o.orgId, inst.envelopeId],
      ),
    );
    expect(envRow.rows[0]?.inspect_status).toBe('passed');
    expect(envRow.rows[0]?.source_sha256).toBe(mergeDone.pdfSha256);
    expect(envRow.rows[0]?.detected_tags_json.map((t) => [t.fieldType, t.roleKey])).toEqual([['signature', 'r1']]);
    expect(envRow.rows[0]?.pending_merge_values_json).toBeNull();
  }, 60_000);
});
