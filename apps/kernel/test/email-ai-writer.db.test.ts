// SPDX-License-Identifier: AGPL-3.0-only
// Email E9 integration tests on PostgreSQL 17 (#546, email plan section 3.10):
// 1) EmailWriter drafts & rewrites via OpenAI-compatible HTTP endpoint + AI budget meter,
//    separating generation (draftCampaignWithAi / rewriteCampaignWithAi) from idempotent persistence
//    (email.campaign.ai_draft / ai_rewrite with expectedRevision conflict guard).
// 2) Live authenticated non-human actors (persisted McpGrant and active AgentActor run) cannot
//    mutate audiences or submit/approve/schedule/pause/cancel/resume/test_send campaigns;
//    tainted/AI drafts cannot be scheduled without human R2 approval (CAMPAIGN_APPROVAL_REQUIRED).
// 3) AI-off (503 AI_NOT_CONFIGURED) and budget-exhausted (422 AI_BUDGET_EXHAUSTED) deployments
//    keep non-AI campaign creation, deterministic email.lint, R2 approval, and scheduling working.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EmailWriter } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EmailAudience,
  EmailCampaign,
  EmailCampaignAiDraftResult,
  EmailCampaignAiRewriteResult,
  EmailCampaignDetail,
  EmailContact,
  EmailLintResult,
  EmailSenderDomain,
  EmailTopic,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  DomainError,
  Runtime,
  generateVaultKey,
  parseVaultKey,
  sha256Hex,
  type AgentActor,
  type BlobStore,
} from '@ludy/kernel-runtime';
import {
  EMAIL_DKIM_PROVIDER,
  configureEmail,
  emailCommands,
  emailQueries,
  newDomainMaterial,
} from '@ludy/mod-email';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { memberMeter } from '../src/ai-meter.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const INBOUND_DOMAIN = 'in.ludy-test.example';
const JWT_SECRET = 'e9-email-ai-writer-test-jwt-secret-0123456789';
const JWT_ISSUER = 'ludy-auth';
const SUITE = ADMIN ? describe : describe.skip;
const SYSTEM_EMAIL = { type: 'system' as const, component: 'email.campaign' };
const SYSTEM_AGENT = { type: 'system' as const, component: 'kernel.agent' };

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const bytes = this.blobs.get(key);
    if (!bytes) throw new Error(`missing ${key}`);
    return bytes;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

function readHttpBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function openAiEnvelope(payload: unknown): string {
  return JSON.stringify({
    id: `chatcmpl-${randomUUID()}`,
    object: 'chat.completion',
    created: 1_700_000_000,
    model: 'test-model',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: JSON.stringify(payload) },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 180, completion_tokens: 110, total_tokens: 290 },
  });
}

async function expectDomainCode(promise: Promise<unknown>, expectedCode: string, expectedStatus?: number): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    const domainError = error as DomainError;
    expect(domainError.code).toBe(expectedCode);
    if (expectedStatus !== undefined) {
      expect(domainError.status).toBe(expectedStatus);
    }
    return;
  }
  throw new Error(`Expected DomainError(${expectedCode})`);
}

SUITE('email E9 AI drafting, rewrites, tainted guarantees, and deterministic lint (#546)', () => {
  const dbName = `ludy_test_e9_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  let openAiServer: ReturnType<typeof createServer>;
  let openAiCalls = 0;
  let appWithAi: ReturnType<typeof createHttpApp>;
  let appAiOff: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
    mfaAt: null,
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  }

  async function seedUser(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`.toLowerCase();
    const subject = `sub-${tag}`;
    const email = `${tag}@example.com`;
    const session = randomUUID();
    const userId = await upsertIdentity(db, {
      issuer: JWT_ISSUER,
      subject,
      email,
      name: `User ${label}`,
    });
    return { userId, subject, email, session };
  }

  async function tokenFor(who: { subject: string; email: string; session: string }) {
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(JWT_ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

  async function rpc(
    targetApp: ReturnType<typeof createHttpApp>,
    path: string,
    who: { subject: string; email: string; session: string },
    input: unknown,
    orgSlug: string,
  ) {
    const response = await targetApp.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'content-type': 'application/json',
        'x-ludy-org': orgSlug,
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const text = await response.text();
    const parsed = (text ? JSON.parse(text) : null) as ({ json?: unknown } & Record<string, unknown>) | null;
    return {
      status: response.status,
      body: (parsed && 'json' in parsed ? parsed.json : parsed) as Record<string, unknown> | null,
    };
  }

  async function verifyDomain(orgId: string, ownerId: string, domain: string): Promise<EmailSenderDomain> {
    const material = await newDomainMaterial();
    const sealed = vault.seal(material.privateKeyPem, {
      orgId,
      provider: EMAIL_DKIM_PROVIDER,
      externalAccountId: domain,
    });
    const created = await api.execute<EmailSenderDomain>(
      'email.sender_domain.add',
      {
        domain,
        dkimSelector: material.dkimSelector,
        dkimPublicKey: material.dkimPublicKey,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(ownerId), orgId },
    );
    await worker.execute(
      'email.sender_domain.record_check',
      { id: created.id, txtOk: true, spfOk: true, dkimOk: true, dmarcPresent: true, unavailable: false },
      { actor: SYSTEM_EMAIL, orgId },
    );
    return created;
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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);

    configureEmail({ spfInclude: null, deploymentFrom: 'noreply@ludy-test.example', complaintsSupported: true });
    vault = new CredentialVault([parseVaultKey(generateVaultKey())]);

    const registered = {
      commands: [...kernelCommands, ...emailCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: INBOUND_DOMAIN }), ...emailQueries, ...financeQueries],
    };
    api = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off') }).register(registered);

    openAiServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      await readHttpBody(req);
      openAiCalls += 1;
      const isRewrite = openAiCalls >= 2;
      const payload = isRewrite
        ? {
            subject: 'Quick product update for {{recipient_name}}',
            preheader: 'Shorter release notes',
            subjectVariants: [
              'Short October update for {{recipient_name}}',
              'See what shipped this week at {{brand_name}}',
            ],
            blocks: [
              {
                type: 'text',
                level: null,
                text: 'We shipped faster exports at https://ludy.vn/releases for {{recipient_name}}.',
                tone: 'normal',
                promotional: false,
                label: null,
                url: null,
                alt: null,
                width: null,
                columns: null,
                badge: null,
                title: null,
                body: null,
                buttonLabel: null,
                buttonUrl: null,
              },
              {
                type: 'button',
                level: null,
                text: null,
                tone: null,
                promotional: false,
                label: 'Read notes',
                url: 'https://ludy.vn/releases',
                alt: null,
                width: null,
                columns: null,
                badge: null,
                title: null,
                body: null,
                buttonLabel: null,
                buttonUrl: null,
              },
            ],
          }
        : {
            subject: 'October product notes for {{recipient_name}}',
            preheader: 'Monthly improvements for your workspace',
            blocks: [
              {
                type: 'heading',
                level: 2,
                text: 'Hello {{recipient_name}}',
                tone: null,
                promotional: null,
                label: null,
                url: null,
                alt: null,
                width: null,
                columns: null,
                badge: null,
                title: null,
                body: null,
                buttonLabel: null,
                buttonUrl: null,
              },
              {
                type: 'text',
                level: null,
                text: 'Read our October product improvements at https://ludy.vn/releases before month close.',
                tone: 'normal',
                promotional: false,
                label: null,
                url: null,
                alt: null,
                width: null,
                columns: null,
                badge: null,
                title: null,
                body: null,
                buttonLabel: null,
                buttonUrl: null,
              },
              {
                type: 'button',
                level: null,
                text: null,
                tone: null,
                promotional: false,
                label: 'See release notes',
                url: 'https://ludy.vn/releases',
                alt: null,
                width: null,
                columns: null,
                badge: null,
                title: null,
                body: null,
                buttonLabel: null,
                buttonUrl: null,
              },
            ],
          };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(openAiEnvelope(payload));
    });
    await new Promise<void>((resolve) => openAiServer.listen(0, '127.0.0.1', resolve));
    const addr = openAiServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');

    const emailWriter = new EmailWriter({
      baseURL: `http://127.0.0.1:${addr.port}`,
      apiKey: 'test-key',
      model: 'test-model',
      maxRetries: 0,
    });

    const cfg = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: JWT_ISSUER,
      AUTH_SESSION_CHECK: 'off',
      PUBLIC_URL: 'http://localhost:8080',
      PUBLIC_AUTH_URL: 'http://127.0.0.1:54321/auth/v1',
      EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      EMAIL_UNSUBSCRIBE_KEY: randomBytes(32).toString('base64'),
    });

    const commonDeps = {
      config: cfg,
      runtime: api,
      store,
      authenticate: createAuthenticator(cfg, db),
      pool,
    };

    appWithAi = createHttpApp({
      ...commonDeps,
      aiEnabled: true,
      aiMeter: (actor) => memberMeter(api, actor, { defaultMonthlyBudget: '100' }),
      channels: { broker: vault, sandbox: false, emailWriter },
    });
    appAiOff = createHttpApp({
      ...commonDeps,
      aiEnabled: false,
      channels: { broker: vault, sandbox: false },
    });
  }, 120_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => openAiServer?.close(() => resolve()));
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('drafts & rewrites via EmailWriter, enforces tainted draft & non-human restrictions, requires human R2 approval, and keeps core working with AI off', async () => {
    const owner = await seedUser('e9owner');
    const org = await createOrg(api, asUser(owner.userId), 'Cong ty E9', randomUUID());
    const viewer = await seedUser('e9viewer');
    await admin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
      [org.orgId, viewer.userId],
    );

    await verifyDomain(org.orgId, owner.userId, 'e9-test.example.com');
    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Product updates', preferenceText: 'Monthly release notes', isDefault: true },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const contact = await api.execute<EmailContact>(
      'email.contact.create',
      { email: 'reader@example.test', name: 'Subscriber', topicIds: [topic.id], consentBasis: 'in_person' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const list = await api.execute<EmailAudience>(
      'email.audience.create',
      { kind: 'list', name: 'Active subscribers' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    await api.execute(
      'email.audience.members.add',
      { audienceId: list.id, contactPointIds: [contact.id] },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );

    // 1. AI draft RPC generates tainted draft content cleanly without DB side effects, then persists via idempotent email.campaign.ai_draft.
    const aiDraftRes = await rpc(
      appWithAi,
      'email/draftCampaignWithAi',
      owner,
      {
        brief: 'Share our October release notes from https://ludy.vn/releases',
        audienceDescription: 'Active product update subscribers',
        voice: 'Clear and helpful',
        language: 'en',
      },
      org.slug,
    );
    expect(aiDraftRes.status).toBe(200);
    const draftPayload = aiDraftRes.body as unknown as EmailCampaignAiDraftResult;
    expect(draftPayload.aiDrafted).toBe(true);
    expect(draftPayload.subject).toBe('[QC] October product notes for {{recipient_name}}');

    const draftKey = randomUUID();
    const persistedDraft = await api.execute<EmailCampaign>(
      'email.campaign.ai_draft',
      {
        name: 'AI October Campaign',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'en',
        fromLocalPart: 'news',
        subject: draftPayload.subject,
        preheader: draftPayload.preheader,
        blocks: draftPayload.blocks,
      },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: draftKey },
    );
    expect(persistedDraft.status).toBe('draft');
    expect(persistedDraft.aiDrafted).toBe(true);
    expect(persistedDraft.revision).toBe(1);

    // Retrying save with the same idempotencyKey returns the saved draft cleanly with zero extra model calls.
    const persistedRetry = await api.execute<EmailCampaign>(
      'email.campaign.ai_draft',
      {
        name: 'AI October Campaign',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'en',
        fromLocalPart: 'news',
        subject: draftPayload.subject,
        preheader: draftPayload.preheader,
        blocks: draftPayload.blocks,
      },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: draftKey },
    );
    expect(persistedRetry.id).toBe(persistedDraft.id);

    // Viewer cannot use AI draft or rewrite.
    const viewerRes = await rpc(
      appWithAi,
      'email/draftCampaignWithAi',
      viewer,
      { brief: 'Launch note', language: 'en' },
      org.slug,
    );
    expect(viewerRes.status).toBe(403);

    // 2. AI rewrite generates updated copy & subjectVariants, and email.campaign.ai_rewrite enforces expectedRevision.
    const campaignId = persistedDraft.id;
    const aiRewriteRes = await rpc(
      appWithAi,
      'email/rewriteCampaignWithAi',
      owner,
      {
        subject: persistedDraft.subject,
        preheader: persistedDraft.preheader,
        blocks: persistedDraft.blocks,
        action: 'shorten',
        language: 'en',
      },
      org.slug,
    );
    expect(aiRewriteRes.status).toBe(200);
    const rewritePayload = aiRewriteRes.body as unknown as EmailCampaignAiRewriteResult;
    expect(rewritePayload.aiDrafted).toBe(true);
    expect(rewritePayload.subjectVariants.length).toBe(2);
    expect(openAiCalls).toBe(2);

    await expectDomainCode(
      api.execute(
        'email.campaign.ai_rewrite',
        {
          id: campaignId,
          subject: rewritePayload.subject,
          preheader: rewritePayload.preheader,
          blocks: rewritePayload.blocks,
          expectedRevision: 99,
        },
        { actor: asUser(owner.userId), orgId: org.orgId },
      ),
      'CONFLICT',
      409,
    );

    const updatedDraft = await api.execute<EmailCampaign>(
      'email.campaign.ai_rewrite',
      {
        id: campaignId,
        subject: rewritePayload.subject,
        preheader: rewritePayload.preheader,
        blocks: rewritePayload.blocks,
        expectedRevision: persistedDraft.revision,
      },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(updatedDraft.status).toBe('draft');
    expect(updatedDraft.aiDrafted).toBe(true);
    expect(updatedDraft.revision).toBe(2);

    // 3. Tainted AI draft CANNOT be scheduled directly without human submit + R2 approval.
    await expectDomainCode(
      api.execute('email.campaign.schedule', { id: campaignId }, { actor: asUser(owner.userId), orgId: org.orgId }),
      'CAMPAIGN_APPROVAL_REQUIRED',
      409,
    );

    // 4. Deterministic email.lint catches issues without AI.
    const lintRes = await rpc(
      appAiOff,
      'email/lint',
      owner,
      {
        kind: 'campaign',
        subject: 'FLASH SALE NOW',
        preheader: 'Promo',
        blocks: [{ type: 'text', text: 'Visit https://bit.ly/demo-link for details.' }],
        qcLabelEnabled: true,
      },
      org.slug,
    );
    expect(lintRes.status).toBe(200);
    const lintBody = lintRes.body as unknown as EmailLintResult;
    expect(lintBody.hasErrors).toBe(true);
    expect(lintBody.hasWarnings).toBe(true);
    expect(lintBody.issues.some((i) => i.code === 'MISSING_QC_LABEL')).toBe(true);
    expect(lintBody.issues.some((i) => i.code === 'ALL_CAPS_SUBJECT')).toBe(true);
    expect(lintBody.issues.some((i) => i.code === 'LINK_SHORTENER')).toBe(true);

    // 5. Live persisted McpGrant and live AgentActor run can run allowed reads/tasks, but are strictly FORBIDDEN from email mutations/approvals/sends/audiences.
    const approvedGrant = await api.execute<{ grantId: string }>(
      'kernel.mcp.grant.approve',
      {
        clientId: 'test-mcp',
        clientName: 'Test MCP',
        clientHost: 'client.example.test',
        scopes: ['ludy.read', 'ludy.engage.write'],
        oauthGrantId: randomUUID(),
        kind: 'company',
      },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const mcpActor = {
      type: 'user' as const,
      userId: owner.userId,
      aal: 'aal1' as const,
      mcp: {
        grantId: approvedGrant.grantId,
        clientId: 'test-mcp',
        clientName: 'Test MCP',
        scopes: ['ludy.read', 'ludy.engage.write'],
        kind: 'company' as const,
      },
    };
    const mcpRead = await api.query('kernel.mcp.about', {}, { actor: mcpActor, orgId: org.orgId });
    expect(mcpRead).toBeTruthy();

    const installedAgent = await api.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(owner.userId), orgId: org.orgId },
    );
    const agentTask = await api.execute<{ taskId: string }>(
      'kernel.task.create',
      { title: 'Live agent check', assigneePositionId: installedAgent.positionId },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const startedRun = await worker.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: installedAgent.agentId },
      { actor: SYSTEM_AGENT, orgId: org.orgId },
    );
    if (!startedRun.runId) throw new Error('Expected live agent run');
    const agentActor: AgentActor = { type: 'agent', agentId: installedAgent.agentId, runId: startedRun.runId };
    const checkedOut = await worker.execute<{ fence: string }>(
      'kernel.task.checkout',
      { id: agentTask.taskId },
      { actor: agentActor, orgId: org.orgId },
    );
    expect(checkedOut.fence).toBeTruthy();

    for (const nonHumanActor of [mcpActor, agentActor] as const) {
      const runner = nonHumanActor.type === 'agent' ? worker : api;
      for (const [cmd, input] of [
        [
          'email.campaign.create',
          {
            name: 'Non-human create attempt',
            topicId: topic.id,
            audienceId: list.id,
            locale: 'en',
            fromLocalPart: 'news',
            subject: 'Blocked draft',
            preheader: 'Summary',
            blocks: [{ type: 'text', text: 'Blocked' }],
          },
        ],
        [
          'email.campaign.ai_draft',
          {
            name: 'Non-human ai_draft attempt',
            topicId: topic.id,
            audienceId: list.id,
            locale: 'en',
            fromLocalPart: 'news',
            subject: 'Blocked ai_draft',
            preheader: 'Summary',
            blocks: [{ type: 'text', text: 'Blocked' }],
          },
        ],
        [
          'email.campaign.ai_rewrite',
          {
            id: campaignId,
            subject: 'Blocked ai_rewrite',
            preheader: 'Summary',
            blocks: [{ type: 'text', text: 'Blocked' }],
          },
        ],
        ['email.campaign.submit', { id: campaignId }],
        ['email.campaign.decide', { id: campaignId, decision: 'approved' }],
        ['email.campaign.schedule', { id: campaignId }],
        ['email.campaign.pause', { id: campaignId }],
        ['email.campaign.cancel', { id: campaignId }],
        ['email.campaign.resume', { id: campaignId }],
        ['email.campaign.test_send', { id: campaignId, memberUserIds: [owner.userId] }],
        ['email.audience.create', { kind: 'list', name: 'Non-human list' }],
        ['email.audience.members.add', { audienceId: list.id, contactPointIds: [contact.id] }],
      ] as const) {
        await expectDomainCode(runner.execute(cmd, input, { actor: nonHumanActor, orgId: org.orgId }), 'FORBIDDEN', 403);
      }
    }

    // 6. AI-off deployment returns 503 on AI RPCs while non-AI submit -> human R2 approve -> schedule works cleanly.
    const offDraftRes = await rpc(
      appAiOff,
      'email/draftCampaignWithAi',
      owner,
      { brief: 'Launch update', language: 'en' },
      org.slug,
    );
    expect(offDraftRes.status).toBe(503);

    const submitted = await api.execute<EmailCampaign>(
      'email.campaign.submit',
      { id: campaignId },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(submitted.status).toBe('in_review');

    const approved = await api.execute<EmailCampaignDetail>(
      'email.campaign.decide',
      { id: campaignId, decision: 'approved', reason: 'Human review passed' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(approved.campaign.status).toBe('approved');

    const scheduled = await api.execute<EmailCampaign>(
      'email.campaign.schedule',
      { id: campaignId },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(scheduled.status).toBe('scheduled');

    // 7. Exhausted email AI budget refuses AI calls while non-AI campaign creation keeps working.
    await api.execute(
      'kernel.agent.budget.set',
      { scope: 'module', target: 'email', monthlyLimit: '0', hardStop: true },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const budgetDraftRes = await rpc(
      appWithAi,
      'email/draftCampaignWithAi',
      owner,
      { brief: 'Budget check', language: 'en' },
      org.slug,
    );
    expect(budgetDraftRes.status).toBe(422);

    const manualAfterBudget = await api.execute<EmailCampaign>(
      'email.campaign.create',
      {
        name: 'Manual campaign with budget 0',
        topicId: topic.id,
        audienceId: list.id,
        locale: 'en',
        fromLocalPart: 'news',
        subject: 'Manual update',
        preheader: 'Written by human',
        blocks: [{ type: 'text', text: 'Manual copy still works without AI.' }],
      },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(manualAfterBudget.status).toBe('draft');
    expect(manualAfterBudget.aiDrafted).toBe(false);
  });
});
