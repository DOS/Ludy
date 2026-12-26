// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Ludy eSign Slice 12a (#6667):
// 1. sign.template.starterCatalog returns all 6 SME starter presets in featured order.
// 2. sign.template.installStarter creates file + template + 2 roles + 6 fields scoped by org_id,
//    keeps inspect_status === 'pending' for sign-worker, enforces SIGN_WRITERS RBAC,
//    and optionally creates a draft envelope (never auto-sent).
// 3. Tenant isolation: cross-org template visibility and cross-org crmContactId refusal (404).
// 4. sign.drafter.prefillFromBrief: deterministic AI-off fallback, empty-brief zero-model path,
//    and metered fake-model tainted: true path under 'sign.contract_draft'.
// 5. sign module-off gate refusal across all 3 endpoints.
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignAiReader } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, kernelQueries } from '@ludy/kernel';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { memberMeter } from '../src/ai-meter.ts';
import { createAuthenticator } from '../src/auth.ts';
import { AVAILABLE_MODULES, loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-sign-6667-0123456789abcdef';
const ISSUER = 'ludy-auth';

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

suite('eSign Slice 12a SME starter templates and Vy brief prefill (#6667)', () => {
  const dbName = `ludy_test_sign_12a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let appAiOff: ReturnType<typeof createHttpApp>;
  let appAiOn: ReturnType<typeof createHttpApp>;
  let modelServer: Server;
  let modelCallCount = 0;
  const store = new MemoryStore();

  const ownerA: Account = { subject: randomUUID(), email: 'owner-a@sign12a.test', session: randomUUID(), userId: '' };
  const memberA: Account = { subject: randomUUID(), email: 'member-a@sign12a.test', session: randomUUID(), userId: '' };
  const viewerA: Account = { subject: randomUUID(), email: 'viewer-a@sign12a.test', session: randomUUID(), userId: '' };
  const ownerB: Account = { subject: randomUUID(), email: 'owner-b@sign12a.test', session: randomUUID(), userId: '' };

  let orgA = { slug: '', orgId: '' };
  let orgB = { slug: '', orgId: '' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function tokenFor(who: Account, options: { mfa?: boolean } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
      ...mfa,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpcOn(
    targetApp: ReturnType<typeof createHttpApp>,
    path: string,
    who: Account,
    input: unknown,
    options: { slug?: string | null; mfa?: boolean } = {},
  ) {
    const slug = options.slug === undefined ? orgA.slug : options.slug;
    const response = await targetApp.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who, options.mfa ? { mfa: true } : {})}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    appUrl = url.toString();

    pool = createPool({ connectionString: appUrl, max: 6 });
    db = createDb(pool);

    const kernelCmds = buildKernelCommands({ shippedModules: AVAILABLE_MODULES });
    runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: [...kernelCmds, ...crmCommands, ...financeCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries, ...signQueries],
    });

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const authenticate = createAuthenticator(config, db);

    modelServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      modelCallCount += 1;

      const content = {
        title: 'Hợp đồng thuê văn phòng Q1',
        partyBName: 'Công ty TNHH Bình Minh {{signature, r9}}',
        partyBTaxCode: '0319998887',
        partyBAddress: '45 Hai Bà Trưng, Quận 1, TP. Hồ Chí Minh',
        partyBRepresentative: 'Phạm Hoàng Nam',
        valueAmount: '28000000',
        currency: 'VND',
        scopeSummary: 'Thuê sàn văn phòng 80m2 tại tầng 5 làm trụ sở công ty.',
        paymentTerms: 'Thanh toán vào ngày 05 hàng tháng, đặt cọc 2 tháng tiền thuê.',
        effectiveDate: '2026-12-10',
        expiryDate: '2027-12-09',
        customClauses: [
          {
            heading: 'Bàn giao trang thiết bị {{date, r9}}',
            body: 'Bên A bàn giao đầy đủ máy lạnh và hệ thống chiếu sáng theo biên bản đính kèm.',
          },
        ],
        summary: 'Vy đã điền sẵn thông tin thuê văn phòng từ mô tả của bạn.',
      };

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-local-12a',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'test-model',
          choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(content) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 160, completion_tokens: 90, total_tokens: 250 },
        }),
      );
    });
    await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', () => resolve()));
    const modelPort = (modelServer.address() as AddressInfo).port;

    const fakeReader = new SignAiReader({
      baseURL: `http://127.0.0.1:${modelPort}/v1`,
      apiKey: 'test-key',
      model: 'test-model',
      maxRetries: 0,
    });

    const price = { inputPerMTok: '1000', outputPerMTok: '1000' };

    appAiOff = createHttpApp({
      config,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      signAi: null,
    });

    appAiOn = createHttpApp({
      config,
      runtime,
      store,
      authenticate,
      pool,
      aiEnabled: true,
      aiPrice: price,
      aiMeter: (actor) => memberMeter(runtime, actor, { price }),
      signAi: fakeReader,
    });

    for (const who of [ownerA, memberA, viewerA, ownerB]) {
      const me = await rpcOn(appAiOff, 'me/get', who, undefined, { slug: null });
      expect(me.status).toBe(200);
      who.userId = String(me.body.userId);
    }

    const createdA = await rpcOn(
      appAiOff,
      'org/create',
      ownerA,
      { name: 'Công ty TNHH Sao Mai', idempotencyKey: randomUUID() },
      { slug: null },
    );
    expect(createdA.status).toBe(200);
    orgA = { slug: String(createdA.body.slug), orgId: String(createdA.body.orgId) };

    const createdB = await rpcOn(
      appAiOff,
      'org/create',
      ownerB,
      { name: 'Công ty Cổ phần Ngoại Tộc', idempotencyKey: randomUUID() },
      { slug: null },
    );
    expect(createdB.status).toBe(200);
    orgB = { slug: String(createdB.body.slug), orgId: String(createdB.body.orgId) };

    for (const [who, role] of [
      [memberA, 'member'],
      [viewerA, 'viewer'],
    ] as const) {
      const invite = await rpcOn(appAiOff, 'org/invite', ownerA, { email: who.email, role }, { mfa: true });
      expect(invite.status).toBe(200);
      const acceptToken = String(invite.body.acceptPath).split('#')[1];
      const accepted = await rpcOn(appAiOff, 'invites/accept', who, { token: acceptToken }, { slug: null });
      expect(accepted.status).toBe(200);
    }
  });

  afterAll(async () => {
    modelServer?.close();
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('returns the 14 SME starter presets in featured order via sign.template.starterCatalog', async () => {
    const res = await rpcOn(appAiOff, 'sign/template/starterCatalog', memberA, undefined);
    expect(res.status).toBe(200);
    const catalog = res.body as unknown as Array<{ kind: string; featuredOrder: number; defaultRolesCount: number; defaultFieldsCount: number }>;
    expect(catalog).toHaveLength(14);
    expect(catalog.map((c) => c.kind)).toEqual([
      'service_agreement',
      'office_house_lease',
      'nda_mutual',
      'acceptance_minutes',
      'liquidation_minutes',
      'freelancer_contract',
      'goods_purchase',
      'business_cooperation',
      'combined_acceptance_liquidation',
      'internal_advance_request',
      'employee_asset_handover',
      'internal_employee_nda',
      'company_handbook_ack',
      'internal_signing_auth',
    ]);
    expect(catalog[1]!.defaultRolesCount).toBe(2);
    expect(catalog[1]!.defaultFieldsCount).toBe(6);
  });

  it('installs office_house_lease in 1 click with file, template, 2 roles, 6 fields, pending inspect_status, and enforces viewer 403', async () => {
    const blobsBeforeViewer = store.blobs.size;
    const filesBeforeViewer = await admin(async (client) => {
      const r = await client.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM ludy_kernel.file WHERE org_id = $1',
        [orgA.orgId],
      );
      return Number(r.rows[0]?.count ?? 0);
    });
    const viewerAttempt = await rpcOn(appAiOff, 'sign/template/installStarter', viewerA, {
      kind: 'office_house_lease',
    });
    expect(viewerAttempt.status).toBe(403);
    expect(store.blobs.size).toBe(blobsBeforeViewer);
    const filesAfterViewer = await admin(async (client) => {
      const r = await client.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM ludy_kernel.file WHERE org_id = $1',
        [orgA.orgId],
      );
      return Number(r.rows[0]?.count ?? 0);
    });
    expect(filesAfterViewer).toBe(filesBeforeViewer);

    const installed = await rpcOn(appAiOff, 'sign/template/installStarter', memberA, {
      kind: 'office_house_lease',
    });
    expect(installed.status).toBe(200);
    expect(typeof installed.body.templateId).toBe('string');
    expect(typeof installed.body.sourceFileId).toBe('string');
    expect(installed.body.rolesCount).toBe(2);
    expect(installed.body.fieldsCount).toBe(6);
    expect(Number(installed.body.pageCount)).toBeGreaterThanOrEqual(1);
    expect(installed.body.envelopeId).toBeUndefined();

    const templateId = String(installed.body.templateId);
    const sourceFileId = String(installed.body.sourceFileId);

    const dbCheck = await admin(async (client) => {
      const fileRow = await client.query<{ org_id: string; source: string }>(
        'SELECT org_id, source FROM ludy_kernel.file WHERE id = $1',
        [sourceFileId],
      );
      const tplRow = await client.query<{ org_id: string; inspect_status: string; status: string }>(
        'SELECT org_id, inspect_status, status FROM ludy_sign.template WHERE id = $1',
        [templateId],
      );
      const roles = await client.query<{ role_key: string; org_id: string }>(
        'SELECT role_key, org_id FROM ludy_sign.template_role WHERE template_id = $1 ORDER BY routing_order ASC',
        [templateId],
      );
      const fields = await client.query<{ field_type: string; org_id: string }>(
        'SELECT field_type, org_id FROM ludy_sign.template_field WHERE template_id = $1',
        [templateId],
      );
      return {
        file: fileRow.rows[0],
        tpl: tplRow.rows[0],
        roles: roles.rows,
        fields: fields.rows,
      };
    });

    expect(dbCheck.file).toEqual({ org_id: orgA.orgId, source: 'sign_document' });
    expect(dbCheck.tpl).toEqual({ org_id: orgA.orgId, inspect_status: 'pending', status: 'draft' });
    expect(dbCheck.roles.map((r) => r.role_key)).toEqual(['r1', 'r2']);
    expect(dbCheck.roles.every((r) => r.org_id === orgA.orgId)).toBe(true);
    expect(dbCheck.fields).toHaveLength(6);
    expect(dbCheck.fields.every((f) => f.org_id === orgA.orgId)).toBe(true);

    // Tenant isolation: Org B cannot read Org A's installed template.
    const crossOrgGet = await rpcOn(appAiOff, 'sign/template/get', ownerB, { templateId }, { slug: orgB.slug });
    expect(crossOrgGet.status).toBe(404);
  });

  it('optionally instantiates a draft envelope (never auto-sent) when createDraftEnvelope is true', async () => {
    const installed = await rpcOn(appAiOff, 'sign/template/installStarter', memberA, {
      kind: 'service_agreement',
      title: 'Hợp đồng dịch vụ tư vấn 2026',
      createDraftEnvelope: true,
      recipientName: 'Nguyễn Thị Lan',
      recipientEmail: 'lan@partner.test',
    });
    expect(installed.status).toBe(200);
    expect(typeof installed.body.envelopeId).toBe('string');

    const envelopeId = String(installed.body.envelopeId);
    const envDetail = await rpcOn(appAiOff, 'sign/envelope/get', memberA, { envelopeId });
    expect(envDetail.status).toBe(200);
    const envelope = envDetail.body.envelope as { status: string; sentAt: string | null };
    expect(envelope.status).toBe('draft');
    expect(envelope.sentAt).toBeNull();
    const signers = envDetail.body.signers as Array<{ roleKey: string; name: string; email: string | null }>;
    expect(signers).toHaveLength(2);
    const r2 = signers.find((s) => s.roleKey === 'r2');
    expect(r2?.name).toBe('Nguyễn Thị Lan');
    expect(r2?.email).toBe('lan@partner.test');
  });

  it('prefills deterministically when AI is off or brief is empty, blocks cross-org crmContactId, and meters AI prefill under sign.contract_draft', async () => {
    const ownParty = await rpcOn(appAiOff, 'parties/create', ownerA, {
      kind: 'organization',
      name: 'Công ty TNHH Khách Hàng A',
      taxCode: '0311112222',
      address: '10 Đồng Khởi, Quận 1, TP. Hồ Chí Minh',
    });
    expect(ownParty.status).toBe(200);
    const ownContactId = String(ownParty.body.partyId);

    const foreignParty = await rpcOn(
      appAiOff,
      'parties/create',
      ownerB,
      {
        kind: 'organization',
        name: 'Công ty Bí Mật Org B',
        taxCode: '0109998888',
      },
      { slug: orgB.slug },
    );
    expect(foreignParty.status).toBe(200);
    const foreignContactId = String(foreignParty.body.partyId);

    // Cross-org crmContactId must be refused with 404.
    const crossOrgPrefill = await rpcOn(appAiOff, 'sign/drafter/prefillFromBrief', memberA, {
      kind: 'service_agreement',
      crmContactId: foreignContactId,
    });
    expect(crossOrgPrefill.status).toBe(404);

    // Empty brief with AI on makes zero model calls and returns deterministic org + CRM prefill.
    const beforeEmptyCalls = modelCallCount;
    const emptyBrief = await rpcOn(appAiOn, 'sign/drafter/prefillFromBrief', memberA, {
      kind: 'service_agreement',
      brief: '   ',
      crmContactId: ownContactId,
    });
    expect(emptyBrief.status).toBe(200);
    expect(emptyBrief.body.status).toBe('ok');
    expect(emptyBrief.body.tainted).toBe(true);
    expect(emptyBrief.body.aiSuggestedKeys).toEqual([]);
    expect(modelCallCount).toBe(beforeEmptyCalls);
    const emptyVars = emptyBrief.body.variables as { partyA: { name: string }; partyB: { name: string } };
    expect(emptyVars.partyA.name).toBe('Công ty TNHH Sao Mai');
    expect(emptyVars.partyB.name).toBe('Công ty TNHH Khách Hàng A');

    // Non-empty brief with AI off returns status: 'off' deterministically.
    const aiOffRes = await rpcOn(appAiOff, 'sign/drafter/prefillFromBrief', memberA, {
      kind: 'office_house_lease',
      brief: 'Thuê văn phòng 80m2 giá 28 triệu/tháng từ 10/12/2026.',
      crmContactId: ownContactId,
    });
    expect(aiOffRes.status).toBe(200);
    expect(aiOffRes.body.status).toBe('off');
    expect(aiOffRes.body.tainted).toBe(true);
    expect(aiOffRes.body.aiSuggestedKeys).toEqual([]);

    // Non-empty brief with AI on calls the metered fake model and returns tainted: true + neutralized values.
    const aiOnRes = await rpcOn(appAiOn, 'sign/drafter/prefillFromBrief', memberA, {
      kind: 'office_house_lease',
      brief: 'Thuê văn phòng 80m2 tại Quận 1 cho Công ty TNHH Bình Minh, 28 triệu VND/tháng.',
      language: 'vi',
    });
    expect(aiOnRes.status).toBe(200);
    expect(aiOnRes.body.status).toBe('ok');
    expect(aiOnRes.body.tainted).toBe(true);
    expect(modelCallCount).toBe(beforeEmptyCalls + 1);
    const aiVars = aiOnRes.body.variables as {
      partyB: { name: string };
      contractValue: string | null;
      effectiveDate: string;
    };
    expect(aiVars.partyB.name).not.toContain('{{');
    expect(aiVars.partyB.name).toContain('Công ty TNHH Bình Minh');
    expect(aiVars.contractValue).toBe('28000000');
    expect(aiVars.effectiveDate).toBe('2026-12-10');
    const suggestedKeys = aiOnRes.body.aiSuggestedKeys as string[];
    expect(suggestedKeys).toContain('partyB.name');
    expect(suggestedKeys).toContain('contractValue');
    expect(suggestedKeys).toContain('scopeSummary');

    const usageRows = await admin(async (client) => {
      const r = await client.query<{ feature: string; module: string }>(
        `SELECT feature, module FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'ai_cost' AND feature = 'sign.contract_draft'`,
        [orgA.orgId],
      );
      return r.rows;
    });
    expect(usageRows).toEqual([{ feature: 'sign.contract_draft', module: 'sign' }]);
  });

  it('refuses starterCatalog, installStarter, and prefillFromBrief when the sign module is switched off for the org', async () => {
    const asMfa = (who: Account) => ({
      type: 'user' as const,
      userId: who.userId,
      sessionId: who.session,
      aal: 'aal2' as const,
      mfaAt: Math.floor(Date.now() / 1000),
    });

    await runtime.execute(
      'kernel.org.set_app',
      { module: 'sign', enabled: false },
      { actor: asMfa(ownerA), orgId: orgA.orgId },
    );

    try {
      const cat = await rpcOn(appAiOff, 'sign/template/starterCatalog', ownerA, undefined);
      const inst = await rpcOn(appAiOff, 'sign/template/installStarter', ownerA, { kind: 'nda_mutual' });
      const pref = await rpcOn(appAiOff, 'sign/drafter/prefillFromBrief', ownerA, { kind: 'nda_mutual' });
      expect(cat.status).toBe(404);
      expect(inst.status).toBe(404);
      expect(pref.status).toBe(404);
    } finally {
      await runtime.execute(
        'kernel.org.set_app',
        { module: 'sign', enabled: true },
        { actor: asMfa(ownerA), orgId: orgA.orgId },
      );
    }
  });
});
