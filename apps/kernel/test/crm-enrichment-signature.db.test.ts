// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL 17 HTTP RPC integration tests for crm.enrichment.signatureRefine & preview(includeAiSignature) (#9547):
// - Deterministic extraction in crm/enrichment/preview works 100% with AI off (`appOff`).
// - Opt-in crm/enrichment/signatureRefine & preview({ includeAiSignature: true }) meter once under 'crm.enrichment_signature'
//   and enforce viewer/outsider 403, org isolation, auto_draft = false ('off'), kill switch ('paused'), budget ('budget'),
//   tainted/hallucinated refusal ('refused'), and IDs/counts-only audit rows.
// - Writes apply strictly through crm/enrichment/apply (`Runtime.execute()`), refusing silent overwrite of verified_at.
// Synthetic tax codes and phone numbers below intentionally fail real VN checksums.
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
import type {
  CrmEnrichmentApplyOutput,
  CrmEnrichmentPreviewOutput,
  CrmEnrichmentSignatureOutput,
} from '@ludy/kernel-contract';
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
const SECRET = 'test-only-jwt-secret-for-enrichment-signature-0123';
const ISSUER = 'ludy-auth';
const SUITE = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.crm.enrichment_signature' };

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const makeAccount = (name: string): Account => ({
  subject: randomUUID(),
  email: `${name}-${randomUUID().slice(0, 6)}@enr-sig.test`,
  session: randomUUID(),
  userId: '',
});

SUITE('crm.enrichment signature & document extractor over HTTP API on PostgreSQL 17 (#9547)', () => {
  const dbName = `ludy_test_crm_sig_http_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let nextReplyJson = '{"items":[]}';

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
            id: 'chatcmpl-enr-sig-db-test',
            object: 'chat.completion',
            created: 1_700_000_000,
            model: 'test-model',
            choices: [{ index: 0, message: { role: 'assistant', content: nextReplyJson }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 110, completion_tokens: 40, total_tokens: 150 },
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

    const created = await rpc(appOn, 'org/create', owner, { name: 'Org Enrichment Sig', idempotencyKey: randomUUID() }, { slug: null });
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

  it('works deterministically with AI off, meters signatureRefine under crm.enrichment_signature, and enforces RBAC, kill-switch, and audit boundaries', async () => {
    const partyId = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, kind, name) VALUES ($1, 'person', 'Nguyễn Văn An') RETURNING id",
        [org.orgId],
      )
    )[0]!.id;

    // Inbound email with deterministic phone + website and an unlabeled custom title for AI refinement.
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
            text: [
              'Chào anh/chị,',
              'Trân trọng,',
              'Nguyễn Văn An',
              'Chuyên trách Phát triển Đối tác Miền Nam',
              'Hotline: 0912345678',
              'https://hoamai.test',
            ].join('\n'),
            at: new Date(Date.now() - 60_000).toISOString(),
            verified: true,
          },
        ],
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    await rows(
      "UPDATE ludy_kernel.conversation SET party_id = $2, party_linked_by = 'person' WHERE org_id = $1 AND party_id IS NULL",
      [org.orgId, partyId],
    );

    // 1. Deterministic crm/enrichment/preview works completely when AI is off (`appOff`).
    const detOff = await rpc(appOff, 'crm/enrichment/preview', owner, {
      kind: 'person',
      limit: 25,
      includeTaxLookup: false,
      includeAiSignature: false,
      partyId,
    });
    expect(detOff.status).toBe(200);
    const detBody = detOff.body as CrmEnrichmentPreviewOutput;
    expect(detBody.items.some((i) => i.partyId === partyId && i.field === 'email' && i.proposedValue === 'an@hoamai.test')).toBe(true);
    expect(detBody.items.some((i) => i.partyId === partyId && i.field === 'phone' && i.proposedValue === '0912345678')).toBe(true);
    expect(detBody.aiSignatureState).toBeNull();

    // 2. When appOff runs preview({ includeAiSignature: true }) or signatureRefine, returns aiSignatureState/ai: 'off' without crashing.
    const aiOffPrev = await rpc(appOff, 'crm/enrichment/preview', owner, {
      kind: 'person',
      limit: 25,
      includeAiSignature: true,
      partyId,
    });
    expect(aiOffPrev.status).toBe(200);
    expect((aiOffPrev.body as CrmEnrichmentPreviewOutput).aiSignatureState).toBe('off');

    const sigOff = await rpc(appOff, 'crm/enrichment/signatureRefine', owner, { kind: 'person', limit: 5, partyId });
    expect(sigOff.status).toBe(200);
    expect((sigOff.body as CrmEnrichmentSignatureOutput).ai).toBe('off');

    // 3. Viewer & non-member outsider are refused (403); outsider in their own org sees zero items for foreign partyId.
    expect((await rpc(appOn, 'crm/enrichment/signatureRefine', viewer, { kind: 'person', limit: 5, partyId })).status).toBe(403);
    expect((await rpc(appOn, 'crm/enrichment/signatureRefine', outsider, { kind: 'person', limit: 5, partyId })).status).toBe(403);
    const otherCreated = await rpc(appOn, 'org/create', outsider, { name: 'Other Org', idempotencyKey: randomUUID() }, { slug: null });
    expect(otherCreated.status).toBe(200);
    const otherSlug = String(otherCreated.body?.slug);
    const crossTenant = await rpc(
      appOn,
      'crm/enrichment/signatureRefine',
      outsider,
      { kind: 'person', limit: 5, partyId },
      { slug: otherSlug },
    );
    expect(crossTenant.status).toBe(200);
    expect((crossTenant.body as CrmEnrichmentSignatureOutput).items).toEqual([]);

    // 4. Happy path on appOn: preview({ includeAiSignature: true }) merges AI-disambiguated job_title cleanly & meters once.
    nextReplyJson = JSON.stringify({
      items: [
        {
          partyId,
          email: null,
          phone: null,
          companyName: null,
          jobTitle: 'Chuyên trách Phát triển Đối tác Miền Nam',
          taxCode: null,
          address: null,
          website: null,
        },
      ],
    });
    const mergedPrev = await rpc(appOn, 'crm/enrichment/preview', owner, {
      kind: 'person',
      limit: 25,
      includeAiSignature: true,
      partyId,
    });
    expect(mergedPrev.status).toBe(200);
    const mergedBody = mergedPrev.body as CrmEnrichmentPreviewOutput;
    expect(mergedBody.aiSignatureState).toBe('ok');
    expect(mergedBody.aiSignatureApplied).toBe(true);
    const jobItem = mergedBody.items.find((i) => i.partyId === partyId && i.field === 'job_title');
    expect(jobItem).toMatchObject({
      source: 'email_signature',
      proposedValue: 'Chuyên trách Phát triển Đối tác Miền Nam',
      refinedByAi: true,
      tainted: true,
    });

    // Usage metered under feature 'crm.enrichment_signature' and module 'crm'.
    const usageRows = await rows<{ feature: string; module: string; input_tokens: number; output_tokens: number }>(
      "SELECT feature, module, input_tokens, output_tokens FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'ai_cost' AND feature = 'crm.enrichment_signature'",
      [org.orgId],
    );
    expect(usageRows).toEqual([{ feature: 'crm.enrichment_signature', module: 'crm', input_tokens: 110, output_tokens: 40 }]);

    // 5. Tainted/hallucinated model output -> ai: 'refused'.
    nextReplyJson = JSON.stringify({
      items: [
        {
          partyId,
          email: null,
          phone: null,
          companyName: null,
          jobTitle: 'Chức danh bịa đặt không có trong thư',
          taxCode: null,
          address: null,
          website: null,
        },
      ],
    });
    const refusedRes = await rpc(appOn, 'crm/enrichment/signatureRefine', owner, { kind: 'person', limit: 5, partyId });
    expect(refusedRes.status).toBe(200);
    expect((refusedRes.body as CrmEnrichmentSignatureOutput).ai).toBe('refused');
    expect((refusedRes.body as CrmEnrichmentSignatureOutput).items).toEqual([]);

    // 6. auto_draft = false -> ai: 'off' without calling the model.
    const promptsBeforeOff = aiPrompts.length;
    await rows(
      'INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft) VALUES ($1, false) ON CONFLICT (org_id) DO UPDATE SET auto_draft = false',
      [org.orgId],
    );
    const wordsOff = await rpc(appOn, 'crm/enrichment/signatureRefine', owner, { kind: 'person', limit: 5, partyId });
    expect(wordsOff.status).toBe(200);
    expect((wordsOff.body as CrmEnrichmentSignatureOutput).ai).toBe('off');
    expect(aiPrompts.length).toBe(promptsBeforeOff);
    await rows('UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1', [org.orgId]);

    // 7. Module kill switch -> ai: 'paused'.
    const ksId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.kill_switch (id, org_id, scope, target, reason, engaged_by) VALUES ($1, $2, 'module', 'crm', 'test pause', $3)",
      [ksId, org.orgId, owner.userId],
    );
    const pausedRes = await rpc(appOn, 'crm/enrichment/signatureRefine', owner, { kind: 'person', limit: 5, partyId });
    expect(pausedRes.status).toBe(200);
    expect((pausedRes.body as CrmEnrichmentSignatureOutput).ai).toBe('paused');
    await rows('UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $3 AND id = $1', [
      ksId,
      owner.userId,
      org.orgId,
    ]);

    // 8. Exhausted AI budget -> ai: 'budget'.
    await rows(
      "INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by) VALUES ($1, 'module', 'crm', 0.00001, 80, true, $2)",
      [org.orgId, owner.userId],
    );
    const budgetRes = await rpc(appOn, 'crm/enrichment/signatureRefine', owner, { kind: 'person', limit: 5, partyId });
    expect(budgetRes.status).toBe(200);
    expect((budgetRes.body as CrmEnrichmentSignatureOutput).ai).toBe('budget');
    await rows("DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1 AND scope = 'module' AND target = 'crm'", [org.orgId]);

    // 9. Approved write strictly via crm/enrichment/apply (`Runtime.execute()`), respecting version locks.
    const applyRes = await rpc(appOn, 'crm/enrichment/apply', member, {
      idempotencyKey: randomUUID(),
      items: [
        {
          partyId,
          expectedVersion: jobItem!.partyVersion,
          field: 'job_title',
          value: jobItem!.proposedValue,
          source: jobItem!.source,
        },
      ],
    });
    expect(applyRes.status).toBe(200);
    expect((applyRes.body as CrmEnrichmentApplyOutput).appliedCount).toBe(1);

    // 10. Audit rows contain ONLY IDs and counts (zero raw PII or extracted text).
    const auditRows = await rows<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.enrichment.signature_audit' AND outcome = 'ok'",
      [org.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(4);
    for (const row of auditRows) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain('Chuyên trách Phát triển Đối tác Miền Nam');
      expect(serialized).not.toContain('0912345678');
      expect(serialized).not.toContain('an@hoamai.test');
    }

    // 11. preview(includeAiSignature: true, limit: 1) refines ONLY the selected batch party (open deal priority) without appending outside parties,
    // and redacts suppressed emails (including HTML quote-attributed fragments and uppercase &#X40 hex refs) BEFORE sending the prompt to the LLM provider.
    await rows(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('suppressed-in-sig@uu-tien.test'), 'all', 'hard_bounce'), ($1, ludy_kernel.mail_address_hash('attr-suppressed@uu-tien.test'), 'all', 'hard_bounce'), ($1, ludy_kernel.mail_address_hash('hex-suppressed@privacy.test'), 'all', 'hard_bounce')",
      [org.orgId],
    );
    const dealPartyId = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, kind, name, updated_at) VALUES ($1, 'person', 'Khach Uu Tien Deal', now() - interval '1 hour') RETURNING id",
        [org.orgId],
      )
    )[0]!.id;
    const newerOtherPartyId = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, kind, name, updated_at) VALUES ($1, 'person', 'Khach Moi Khong Deal', now()) RETURNING id",
        [org.orgId],
      )
    )[0]!.id;
    await worker.execute(
      'kernel.conversation.email_ingest',
      {
        events: [
          {
            kind: 'email',
            threadId: `<${randomUUID()}@uu-tien.test>`,
            messageId: `<${randomUUID()}@uu-tien.test>`,
            direction: 'in',
            contact: { id: 'priority@uu-tien.test', name: 'Khach Uu Tien Deal' },
            text: '<p>Tran trong,<br>Phu trach Chuyen doi So<br>Email: suppressed-in-sig@uu-tien.test<br>Attr: attr-suppressed<span title=">">@</span><b data-q=\'>\'>uu-tien</b>.test<br>Hex: hex-suppressed&#X40privacy.test<br>Hotline: 0900000006</p>',
            at: new Date(Date.now() - 120_000).toISOString(),
            verified: true,
          },
        ],
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    await rows(
      "UPDATE ludy_kernel.conversation SET party_id = $2, party_linked_by = 'person' WHERE org_id = $1 AND party_id IS NULL",
      [org.orgId, dealPartyId],
    );
    await worker.execute(
      'kernel.conversation.email_ingest',
      {
        events: [
          {
            kind: 'email',
            threadId: `<${randomUUID()}@khac-moi.test>`,
            messageId: `<${randomUUID()}@khac-moi.test>`,
            direction: 'in',
            contact: { id: 'newer@khac-moi.test', name: 'Khach Moi Khong Deal' },
            text: 'Tran trong,\nChuyen vien Ngoai batch\nHotline: 0900000008',
            at: new Date(Date.now() - 30_000).toISOString(),
            verified: true,
          },
        ],
      },
      { actor: SYSTEM, orgId: org.orgId },
    );
    await rows(
      "UPDATE ludy_kernel.conversation SET party_id = $2, party_linked_by = 'person' WHERE org_id = $1 AND party_id IS NULL",
      [org.orgId, newerOtherPartyId],
    );
    const dealRes = await rpc(appOn, 'crm/deals/create', owner, {
      partyId: dealPartyId,
      title: 'Deal Uu Tien',
      amount: '1000000',
      expectedClose: null,
    });
    expect(dealRes.status).toBe(200);
    nextReplyJson = JSON.stringify({
      items: [
        {
          partyId: dealPartyId,
          email: null,
          phone: null,
          companyName: null,
          jobTitle: 'Phu trach Chuyen doi So',
          taxCode: null,
          address: null,
          website: null,
        },
      ],
    });
    const scopedLimit1 = await rpc(appOn, 'crm/enrichment/preview', owner, {
      kind: 'person',
      limit: 1,
      includeAiSignature: true,
    });
    expect(scopedLimit1.status).toBe(200);
    const scopedBody = scopedLimit1.body as CrmEnrichmentPreviewOutput;
    expect(scopedBody.partiesScanned).toBe(1);
    expect(scopedBody.items.every((i) => i.partyId === dealPartyId)).toBe(true);
    expect(scopedBody.items.some((i) => i.partyId === dealPartyId && i.field === 'job_title' && i.refinedByAi === true)).toBe(true);
    expect(scopedBody.items.some((i) => i.partyId === newerOtherPartyId)).toBe(false);
    expect(aiPrompts.at(-1)).not.toContain('suppressed-in-sig@uu-tien.test');
    expect(aiPrompts.at(-1)).not.toContain('attr-suppressed@uu-tien.test');
    expect(aiPrompts.at(-1)).not.toContain('attr-suppressed');
    expect(aiPrompts.at(-1)).not.toContain('hex-suppressed@privacy.test');
    expect(aiPrompts.at(-1)).not.toContain('hex-suppressed');
    expect(aiPrompts.at(-1)).not.toContain('privacy.test');
    expect(aiPrompts.at(-1)).not.toContain('title=');
    expect(aiPrompts.at(-1)).toContain('[redacted-email]');
  });
});
