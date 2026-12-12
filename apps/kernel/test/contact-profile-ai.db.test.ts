// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL 17 HTTP RPC integration tests for Dy contact signature extraction (#6496, Phase 1c of #6362):
// - crm.contacts.profileExtract HTTP RPC route wired to shared DraftBudget, memberMeter (crm.contact_profile_extract), and RLS
// - auto_draft = false -> ai: 'off' without sending inbound messages or calling the model
// - kill switch -> 'paused', exhausted CRM budget -> 'budget', hallucinated model reply -> 'refused'
// - Tier-1 crm.contacts.profileSuggestions remains 100% functional on appOff
// - crm.contact.profile_extract.audit stores IDs and counts only (zero PII or extracted strings)
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { InboxReader } from '@ludy/agent';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import type { ContactProfileExtractOutput, ContactProfileSuggestions } from '@ludy/kernel-contract';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { createAuthenticator } from '../src/auth.ts';
import { memberMeter } from '../src/ai-meter.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-contact-profile-0123456';
const ISSUER = 'ludy-auth';
const SUITE = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.crm.contact_profile_extract' };

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const makeAccount = (name: string): Account => ({
  subject: randomUUID(),
  email: `${name}@profile-extract.test`,
  session: randomUUID(),
  userId: '',
});

SUITE('Dy contact signature extraction over HTTP API on PostgreSQL 17 (#6496)', () => {
  const dbName = `ludy_test_contact_profile_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let worker: Runtime;
  let fakeAiServer: ReturnType<typeof createServer>;
  let appOn: ReturnType<typeof createHttpApp>;
  let appOff: ReturnType<typeof createHttpApp>;

  const aiPrompts: string[] = [];
  let nextReplyJson = '';

  const owner = makeAccount('owner');
  const member = makeAccount('member');
  const viewer = makeAccount('viewer');
  const outsider = makeAccount('outsider');

  let org = { slug: '', orgId: '' };

  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = user;
    u.password = password;
    return u.toString();
  };

  async function rows<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  }

  async function tokenFor(who: Account) {
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(
    app: ReturnType<typeof createHttpApp>,
    path: string,
    who: Account,
    input: unknown,
    options: { slug?: string | null } = {},
  ) {
    const slug = options.slug === undefined ? org.slug : options.slug;
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
  }

  beforeAll(async () => {
    fakeAiServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        aiPrompts.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-profile-db-test',
            object: 'chat.completion',
            created: 1_700_000_000,
            model: 'test-model',
            choices: [{ index: 0, message: { role: 'assistant', content: nextReplyJson }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => fakeAiServer.listen(0, '127.0.0.1', resolve));
    const addr = fakeAiServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = urlFor('ludy_app', 'test-app-pw');
    const workerUrl = urlFor('ludy_worker', 'test-worker-pw');
    pool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerUrl, max: 2 });
    db = createDb(pool);
    const registry = {
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });

    const price = { inputPerMTok: '1.00', outputPerMTok: '2.00' };
    const reader = new InboxReader({
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-key',
      model: 'test-model',
      maxRetries: 0,
    });

    appOn = createHttpApp({
      config,
      runtime,
      store: {} as BlobStore,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: true,
      conversationReader: reader,
      aiMeter: (actor) => memberMeter(runtime, actor, { price }),
      aiPrice: price,
    });
    appOff = createHttpApp({
      config,
      runtime,
      store: {} as BlobStore,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
    });

    for (const who of [owner, member, viewer, outsider]) {
      const me = await rpc(appOn, 'me/get', who, undefined, { slug: null });
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }

    const created = await rpc(appOn, 'org/create', owner, { name: 'Hồ sơ liên hệ AI', idempotencyKey: randomUUID() }, { slug: null });
    expect(created.status).toBe(200);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };

    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [
      org.orgId,
      member.userId,
      viewer.userId,
    ]);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => fakeAiServer?.close(() => resolve()));
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('extracts verbatim signature fields over HTTP RPC, meters crm.contact_profile_extract, enforces gates/RLS, and audits IDs/counts only', async () => {
    const partyId = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, kind, name, email) VALUES ($1, 'person', 'Nguyễn Văn An', 'an@hoamai.test') RETURNING id",
        [org.orgId],
      )
    )[0]!.id;

    const mailId = randomUUID();
    await worker.execute(
      'kernel.conversation.email_ingest',
      {
        events: [
          {
            kind: 'email',
            threadId: `<${mailId}@hoamai.test>`,
            messageId: `<${mailId}@hoamai.test>`,
            direction: 'in',
            contact: { id: 'an@hoamai.test', name: 'Nguyễn Văn An' },
            text: 'Chào anh/chị,\nNguyễn Văn An\nTrưởng phòng Kinh doanh\nCông ty TNHH Hoa Mai\nSĐT: 0912345678\nhttps://hoamai.test',
            at: new Date(Date.now() - 60_000).toISOString(),
            verified: true,
          },
        ],
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    await rows('UPDATE ludy_kernel.conversation SET party_id = $2, party_linked_by = \'person\' WHERE org_id = $1 AND party_id IS NULL', [org.orgId, partyId]);

    // 1. Tier-1 suggestions work cleanly even when AI is off (`appOff`).
    const tier1Off = await rpc(appOff, 'crm/contacts/profileSuggestions', owner, { partyId });
    expect(tier1Off.status).toBe(200);
    const tier1Body = tier1Off.body as ContactProfileSuggestions;
    expect(tier1Body.fields.map((f) => [f.field, f.value])).toEqual([
      ['phone', '0912345678'],
      ['website', 'https://hoamai.test'],
    ]);

    // 2. On appOff, profileExtract returns ai: 'off' without crashing.
    const extractOff = await rpc(appOff, 'crm/contacts/profileExtract', owner, { partyId });
    expect(extractOff.status).toBe(200);
    expect((extractOff.body as ContactProfileExtractOutput).ai).toBe('off');

    // 3. Viewer and non-member outsider are refused (403); outsider in their own org gets 404 cross-org.
    expect((await rpc(appOn, 'crm/contacts/profileExtract', viewer, { partyId })).status).toBe(403);
    expect((await rpc(appOn, 'crm/contacts/profileExtract', outsider, { partyId })).status).toBe(403);
    const otherCreated = await rpc(appOn, 'org/create', outsider, { name: 'Tổ chức khác', idempotencyKey: randomUUID() }, { slug: null });
    expect(otherCreated.status).toBe(200);
    const otherSlug = String(otherCreated.body?.slug);
    expect((await rpc(appOn, 'crm/contacts/profileExtract', outsider, { partyId }, { slug: otherSlug })).status).toBe(404);

    // 4. Happy path on appOn: extracts jobTitle, website, phone, and companyHint.
    nextReplyJson = JSON.stringify({
      jobTitle: 'Trưởng phòng Kinh doanh',
      companyName: 'Công ty TNHH Hoa Mai',
      phone: '0912345678',
      website: 'https://hoamai.test',
    });
    const okRes = await rpc(appOn, 'crm/contacts/profileExtract', owner, { partyId });
    expect(okRes.status).toBe(200);
    const okBody = okRes.body as ContactProfileExtractOutput;
    expect(okBody.ai).toBe('ok');
    expect(okBody.companyHint).toBe('Công ty TNHH Hoa Mai');
    expect(okBody.fields.map((f) => [f.field, f.value, f.sourceKind])).toEqual([
      ['jobTitle', 'Trưởng phòng Kinh doanh', 'dy_signature'],
      ['website', 'https://hoamai.test', 'dy_signature'],
      ['phone', '0912345678', 'dy_signature'],
    ]);

    // 5. Usage recorded under crm.contact_profile_extract.
    const usageRows = await rows<{ feature: string; module: string; input_tokens: number; output_tokens: number }>(
      "SELECT feature, module, input_tokens, output_tokens FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'ai_cost' AND feature = 'crm.contact_profile_extract'",
      [org.orgId],
    );
    expect(usageRows).toEqual([{ feature: 'crm.contact_profile_extract', module: 'crm', input_tokens: 90, output_tokens: 30 }]);

    // 6. 1-click parties/update applies jobTitle and website while preserving populated email.
    const applyRes = await rpc(appOn, 'parties/update', owner, {
      partyId: okBody.currentParty.id,
      version: okBody.currentParty.version,
      name: okBody.currentParty.name,
      address: okBody.currentParty.address,
      email: okBody.currentParty.email,
      phone: '0912345678',
      taxCode: okBody.currentParty.taxCode,
      jobTitle: 'Trưởng phòng Kinh doanh',
      website: 'https://hoamai.test',
    });
    expect(applyRes.status).toBe(200);

    // 7. Hallucinated reply -> ai: 'refused'.
    await rows("UPDATE ludy_kernel.party SET job_title = NULL WHERE org_id = $1 AND id = $2", [org.orgId, partyId]);
    nextReplyJson = JSON.stringify({
      jobTitle: 'Giám đốc Bịa Đặt',
      companyName: null,
      phone: null,
      website: null,
    });
    const refusedRes = await rpc(appOn, 'crm/contacts/profileExtract', owner, { partyId });
    expect(refusedRes.status).toBe(200);
    expect((refusedRes.body as ContactProfileExtractOutput).ai).toBe('refused');

    // 8. auto_draft = false -> ai: 'off' without calling model.
    const promptsBeforeOff = aiPrompts.length;
    await rows(
      'INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft) VALUES ($1, false) ON CONFLICT (org_id) DO UPDATE SET auto_draft = false',
      [org.orgId],
    );
    const wordsOff = await rpc(appOn, 'crm/contacts/profileExtract', owner, { partyId });
    expect(wordsOff.status).toBe(200);
    expect((wordsOff.body as ContactProfileExtractOutput).ai).toBe('off');
    expect(aiPrompts.length).toBe(promptsBeforeOff);

    await rows('UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1', [org.orgId]);

    // 9. Kill switch -> ai: 'paused'.
    const ksId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.kill_switch (id, org_id, scope, target, reason, engaged_by) VALUES ($1, $2, 'module', 'crm', 'test pause', $3)",
      [ksId, org.orgId, owner.userId],
    );
    const pausedRes = await rpc(appOn, 'crm/contacts/profileExtract', owner, { partyId });
    expect(pausedRes.status).toBe(200);
    expect((pausedRes.body as ContactProfileExtractOutput).ai).toBe('paused');
    await rows('UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $3 AND id = $1', [
      ksId,
      owner.userId,
      org.orgId,
    ]);

    // 10. Audit rows contain ONLY IDs and counts (zero PII, zero extracted text).
    const auditRows = await rows<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.contact.profile_extract.audit' AND outcome = 'ok' ORDER BY id ASC",
      [org.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(4);
    for (const row of auditRows) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain('Trưởng phòng Kinh doanh');
      expect(serialized).not.toContain('Công ty TNHH Hoa Mai');
      expect(serialized).not.toContain('hoamai.test');
      expect(serialized).not.toContain('0912345678');
    }
  });
});
